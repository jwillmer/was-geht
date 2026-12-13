import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { cachedFetch, urlHash, USER_AGENT } from "../../lib/http.ts";
import { haversineM, normalizeName } from "../../lib/geo.ts";
import { cloudUsable, generate } from "../../lib/ollama.ts";
import { finishRun, startRun } from "../run.ts";
import { readRobots, robotsAllows } from "./harvest-events.ts";
import {
  identifyingWords, MAX_IMAGES_PER_OUTING, MIN_IMAGES_PER_OUTING, titleNamesPlace, searchName } from "./photos.ts";

/**
 * Photographs from the open web, for the places Wikimedia Commons has never heard of.
 *
 * The Commons stage took photo coverage from 315 to 350 of 926 and then stopped, because
 * the well is dry: a picture on Commons needs somebody to have thought a place notable
 * enough to photograph and upload, which is the same condition that produces a Wikipedia
 * article, which is what endorsement is scored from. So coverage is 97% at endorsement 10
 * and about 4% at endorsement 0 — and "Entdecken" deliberately shows the least endorsed
 * places first. The family swipes through runs of pictureless cards, which is precisely the
 * half of the deck this app exists to surface.
 *
 * RIGHTS. Everything this stage stores is copyrighted by somebody, and we hold no licence for
 * it, so every row carries `rights = 'unverified'`, the page it came from, and NULL in
 * `licence`, `attribution` and `author`. THE APP SHOWS THESE ROWS TO NOBODY (`freeImagesOnly`
 * in `src/api/server.ts`), they are in no export, and `photos:purge-unverified` removes them.
 * The stage is not part of any scheduled run.
 *
 * THE ACCURACY GATE IS THE HARD PART, and it matters more than the rights question. A
 * search for "Waldspielplatz" returns a photograph of *a* playground, and a family that
 * drives forty minutes to a picture that was never of this place has been misinformed by
 * us. That is worse than the generated card the app already draws, which claims nothing.
 * So a result is accepted only when the search engine's own words for it — the page title,
 * plus the page's URL path — contain EVERY word of the outing's name, in the spirit of the
 * rule the Commons stage learned the hard way (see `titleNamesPlace`) and a shade stricter,
 * AND the page title names the municipality as well. Two independent things have to line up
 * before a picture is allowed to represent a place, and the honest outcome for everything
 * else is no picture.
 *
 * The consequence is a rejection rate around nine in ten, which is the number being right.
 *
 * THERE IS A SECOND CHANNEL, AND IT IS GATED HARDER THAN THE FIRST. The rule above judges a
 * picture by the words the SEARCH ENGINE put next to it, and it therefore only ever reaches
 * files Bing indexed as images. A page's own `og:image` — the photograph the site chose to
 * represent itself with — is usually the better picture of the two and is invisible to that
 * rule. Opening the same twelve result pages and taking it was measured over 260 outings and
 * 201 hand-labelled candidates: ungated it puts a wrong-place photograph on 35% of outings,
 * which is far past what this project tolerates, and it was killed once for exactly that.
 *
 * What revived it is that the failure is gatable, in two steps that are not interchangeable:
 *
 *   TIER 0 FIRST, AND IT IS NOT OPTIONAL. A page that publishes its own coordinate — in
 *   JSON-LD, in `geo.position`, in `ICBM` — and puts it more than `GEO_LIMIT_M` from our
 *   outing is refused before anything else is asked. It is free, it is the half of the gate
 *   that cannot hallucinate, and 5 km is where the knee is: the first threshold that removes
 *   both wrong picks in the labelled set without costing a correct one.
 *
 *   THEN THE MODEL, AND ONLY IN THE CLOUD. A local judge is right just as often and takes
 *   fourteen seconds a call, which turns a 42-minute run into a three-hour one; the cloud
 *   half of tier 2 answers the same question in about one. So the call is `cloudOnly`, and
 *   when there is no cloud judge THE CHANNEL DECLINES AND WRITES NOTHING — it never runs
 *   ungated and never quietly moves to the local server. `ogNoJudge` counts that, because a
 *   channel that did not run and a channel that found nothing look identical in a photo
 *   count and must not look identical in a report.
 *
 * Together: 0 wrong of 102 picks across 65 outings, keeping 102 of the 109 correct
 * photographs the ungated channel would have found. Neither half is enough alone — the
 * coordinate check by itself leaves 30% wrong per outing, because only a quarter of pages
 * publish a coordinate at all. See `docs/findings.md`.
 */

const SEARCH = "https://www.bing.com/images/search";

/**
 * A search engine is not a register, and this one owes us nothing. Four seconds between
 * queries, a hard cap on how many results are even looked at, and the run aborts rather
 * than pushes if the answers stop making sense.
 */
const POLITE_GAP_MS = 4_000;
/**
 * How far down one response to read. TWELVE, AND THIRTY WAS TRIED AND MEASURED AND REJECTED.
 *
 * The case for thirty is good and it is half right. Bing renders about thirty-five hits into
 * the single page `imageSearch` already fetches, so reading further costs the search engine
 * nothing, asks it for nothing, and the name and municipality gates are applied to result
 * thirty exactly as to result one. On requests, the argument is simply correct.
 *
 * On accuracy it is wrong, and the reason is that the gates cannot rank. Over a 250-outing
 * run, thirty admitted 14 pictures that twelve could not reach, and four of them were wrong:
 * two OpenStreetMap route screenshots from `pacer.cc`, one AllTrails static map, and a
 * restaurant. That is a dud rate near one in three, against roughly one in ten for this stage
 * as it stands. The ranks are not interchangeable — by result fifteen the search has run out
 * of THIS place and is answering with other things that share its words, and a gate that asks
 * only "do the words line up" cannot see the difference. Depth does not loosen the rule; it
 * changes the population the rule is applied to, which has the same effect on a card.
 *
 * The number to revisit if this is tried again is not this one. It is the gate: something that
 * refuses a rendered map and something that can tell Münsingen in Baden-Württemberg from
 * Münsingen in Bern. With those, thirty would be worth measuring again.
 */
const RESULTS_CONSIDERED = 12;
const BLOCKED_STREAK_LIMIT = 5;

/**
 * At most two pictures from one website, and the second only if it is demonstrably a
 * different file. See `acceptable` for why this replaced a flat one-per-host rule.
 */
const MAX_PER_HOST = 2;

/** Big enough to fill a phone card. Below this it is a thumbnail or an icon. */
const MIN_WIDTH = 640;
const MIN_HEIGHT = 360;

/**
 * Ask for a rendition worth measuring, BEFORE measuring it.
 *
 * A CMS that sizes its pictures from the query string puts a social-preview width in `og:image`,
 * and that width is a request, not the file. `schwaebischealb.de` publishes
 * `mein.toubiz.de/api/v1/media/<uuid>/view?w=500` — 500x375, four pixels of width short of the
 * one-in-four chance it had of passing MIN_WIDTH. The same URL at `w=1200` is 1200x900.
 *
 * That is how a portal holding a place page for 99 of our published cards produced exactly zero
 * pictures: `usableOgImage` measured the thumbnail the page offered a chat client and concluded
 * the site had nothing. findings.md already records this shape twice — Commons refusing original
 * file URLs while serving `/thumb/`, and `NOT_A_VIEW` matching `karte` inside Neckartenzlingen.
 * A gate that reports a source as empty is a claim about the gate until it is checked.
 *
 * Only hosts measured to honour the parameter belong here. The width is not signed: the `hash`
 * in the toubiz URL covers the media id, not the size.
 */
const RENDITION_WIDTH = 1200;
const SIZES_BY_QUERY: Record<string, string> = { "mein.toubiz.de": "w" };

export function preferredRendition(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const param = SIZES_BY_QUERY[u.hostname];
  if (param === undefined) return url;
  const asked = Number(u.searchParams.get(param));
  if (!Number.isFinite(asked) || asked >= RENDITION_WIDTH) return url;
  u.searchParams.set(param, String(RENDITION_WIDTH));
  return u.toString();
}

/**
 * Hosts a picture may never come from.
 *
 * The stock agencies are watermarked, paywalled and the one category where using an image
 * would be plainly wrong rather than merely unlicensed. The social networks hotlink-block
 * and login-wall, so the card would show nothing. The aggregators repost other people's
 * photographs under titles that describe the board rather than the place, which defeats the
 * name gate by feeding it words nobody chose for this picture. A video thumbnail is not a
 * photograph of anywhere: it is a title card with a face on it, chosen to be clicked.
 */
const BLOCKED_HOSTS = [
  "alamy", "shutterstock", "istockphoto", "gettyimages", "dreamstime", "123rf",
  "depositphotos", "adobe.com", "fotolia", "imago-images", "picture-alliance",
  "mauritius-images", "agefotostock", "lookphotos", "stock.adobe",
  "pinterest", "pinimg", "facebook", "fbcdn", "instagram", "cdninstagram",
  "twitter", "twimg", "tiktok", "youtube.com", "youtu.be", "ytimg.com", "vimeo",
  // Search-engine renderings of somebody else's file: a dead end, not a source.
  "bing.net", "bing.com", "gstatic.com", "googleusercontent.com", "yandex",
  // Settled as off-limits for this whole project, and listed here because the og:image
  // channel OPENS result pages. `reutlingen.de` closes robots.txt with a catch-all
  // `Disallow: /` and `leo-bw.de` names our agent by name, which a `User-agent: *` reader
  // cannot see — so neither may be reached, and an excluded host is an answer rather than
  // a candidate to route around. See `docs/findings.md`.
  "reutlingen.de", "leo-bw.de", "tempus-termine.com", "frontdesksuite.com",
  "www.stuttgart.de", "feuerwehr.stuttgart.de",
];

/**
 * Files that belong to the website rather than to the place.
 *
 * The name gate judges the PAGE, and a page about the Heidengraben duly offered up
 * `templates/img/Facebook-Linkvorlage.jpg` — the site's Open Graph card, 1200×630, served
 * with every article it has. It passes the size gate by construction and it is on exactly
 * the right page, which is what makes it dangerous: it is a picture of the municipality's
 * logo that would have appeared as a picture of an iron-age earthwork.
 *
 * `brand/` joins the template directories for the same reason, and only as a whole path
 * segment: `brandenburg/` is a place, `brand/` is the folder a site keeps its own identity in.
 */
const BOILERPLATE_PATH = /(^|\/)(templates?|themes?|layout|brand)\//i;
const BOILERPLATE_FILE =
  /(logo|og[-_]?image|share[-_]?image|linkvorlage|sharepic|social[-_]?(media|card)|platzhalter|placeholder|sprite|favicon)/i;
/**
 * A file whose WHOLE name is the site's brand. `visit-bw.com` serves
 * `/image/brand/brand.jpg` as the og:image of every destination page it has: 1200x630, a
 * real photograph by content-type, and a picture of the tourist board rather than of
 * anywhere. Anchored on purpose — "brand" is an ordinary German word and `Brandhaus.jpg`
 * and `Brandsee-01.jpg` are photographs of somewhere.
 */
const BOILERPLATE_WHOLE_FILE = /^brand\.[a-z0-9]{2,5}$/i;

/** A "header" image on a page about the place usually IS the place, so those are left alone. */
export const isBoilerplate = (imageUrl: string): boolean => {
  let path: string;
  try {
    path = decodeURIComponent(new URL(imageUrl).pathname);
  } catch {
    return true;
  }
  const file = path.split("/").pop() ?? "";
  return (
    BOILERPLATE_PATH.test(path) ||
    BOILERPLATE_FILE.test(file) ||
    BOILERPLATE_WHOLE_FILE.test(file)
  );
};

export type WebPhotoStats = {
  considered: number;
  stored: number;
  skippedNoName: number;
  skippedNoMunicipality: number;
  noCandidate: number;
  rejectedName: number;
  rejectedHost: number;
  rejectedBoilerplate: number;
  rejectedSize: number;
  rejectedUnreachable: number;
  failed: number;

  // The og:image channel. Separate counters on purpose: it runs on the pages the first
  // channel already searched, so folding it into the numbers above would make a breakdown
  // of outings into a breakdown of neither.
  /** Result pages read: fetched, or replayed from the evidence cache. */
  ogPagesOpened: number;
  /** Photographs stored from a page's own `og:image`. A subset of `stored`. */
  ogStored: number;
  /** Pages refused by the tier-0 coordinate check, before a model was asked anything. */
  ogRefusedGeo: number;
  /** og:image measured below MIN_WIDTH/MIN_HEIGHT. Was a silent `continue` until 2026-09-02. */
  ogRefusedSize: number;
  /** og:image would not load at all, or did not answer as an image. Also silent until then. */
  ogRefusedUnreachable: number;
  /** Pages robots.txt does not permit us to open. */
  ogRefusedRobots: number;
  /** Pages the judge did not call the same place. */
  ogRefusedModel: number;
  /**
   * OUTINGS the channel declined because no cloud judge was there — no key, a key the model
   * is not free on, or a call that did not come back. Counted in outings, not pages: the
   * whole outing is abandoned rather than half-gated.
   */
  ogNoJudge: number;
};

const REFUSAL_COUNTER = {
  name: "rejectedName",
  host: "rejectedHost",
  boilerplate: "rejectedBoilerplate",
  size: "rejectedSize",
  unreachable: "rejectedUnreachable",
} as const satisfies Record<Refusal, keyof WebPhotoStats>;

type Result = { title: string; pageUrl: string; imageUrl: string; width: number; height: number };

type Target = {
  id: number;
  name: string;
  municipality: string | null;
  endorsement: number;
  district: string | null;
  /** Where we think the place is. The og:image channel's tier-0 check measures against it. */
  lat: number;
  lon: number;
  /**
   * The OSM kinds behind this outing, comma-joined, as one more thing the judge can weigh
   * a page against. A cave page and a playground page share a village and nothing else.
   */
  kinds: string | null;
  /** How many pictures the card already holds, of any provenance. */
  images: number;
};

export async function harvestWebPhotos(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<WebPhotoStats> {
  const stats: WebPhotoStats = {
    considered: 0,
    stored: 0,
    skippedNoName: 0,
    skippedNoMunicipality: 0,
    noCandidate: 0,
    rejectedName: 0,
    rejectedHost: 0,
    rejectedBoilerplate: 0,
    rejectedSize: 0,
    rejectedUnreachable: 0,
    failed: 0,
    ogPagesOpened: 0,
    ogStored: 0,
    ogRefusedGeo: 0,
    ogRefusedSize: 0,
    ogRefusedUnreachable: 0,
    ogRefusedRobots: 0,
    ogRefusedModel: 0,
    ogNoJudge: 0,
  };
  const runId = startRun(db, "photos-web");
  const maxDrive = opts.maxDriveMinutes ?? 60;

  try {
    // Outings short of a full card's worth of pictures, least endorsed first — the order the
    // family is shown them in, so a run that is cut short has still spent itself on the cards
    // they will actually see.
    //
    // This used to say "no photograph of any kind", on the reasoning that this tier sits
    // below wikimedia in the ladder and a worse picture would never be displayed. That was
    // true of a card showing one photograph and is not true of a gallery: the second and
    // third slots on a place with one Commons picture are empty, and an unverified stand-in
    // is exactly what the household decided to fill empty slots with.
    //
    // The count here is of ALL images, unlike the Commons stage which counts only free ones.
    // The asymmetry is the point: a properly licensed picture must never be blocked by a
    // stand-in, and a stand-in must never push the total past what a card shows.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.municipality, o.district, o.endorsement, o.lat, o.lon,
                (SELECT count(*) FROM image i WHERE i.outing_id = o.id) AS images,
                (SELECT group_concat(DISTINCT p.kind)
                   FROM outing_poi op JOIN poi p ON p.id = op.poi_id
                  WHERE op.outing_id = o.id AND p.kind IS NOT NULL) AS kinds
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            -- The FLOOR decides who still needs work; the ceiling is only how far a stage
            -- may fill. Using MAX here made the predicate a near-tautology: with at most 8
            -- pictures ever stored, under-8 selected 1150 of 1150 published outings where
            -- the floor selects the 873 that are actually short.
            AND (SELECT count(*) FROM image i WHERE i.outing_id = o.id)
                  < ${MIN_IMAGES_PER_OUTING}
          ORDER BY o.endorsement ASC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Target[];

    stats.considered = rows.length;
    let blockedStreak = 0;

    for (const o of rows) {
      // Refused before a request is made, not after: an outing called "Spielplatz" has no
      // word that could ever identify it, and asking a search engine about it would only
      // produce a picture of somebody else's playground.
      if (!hasDistinctiveName(searchName(o.name, o.municipality))) {
        stats.skippedNoName++;
        continue;
      }
      if (!o.municipality) {
        stats.skippedNoMunicipality++;
        continue;
      }

      let results: Result[];
      let cached: boolean;
      try {
        ({ results, cached } = await imageSearch(
          db,
          // Base name, not the display name. The `(Gemeinde)` qualifier is ours alone, and
          // the municipality is already the second half of this query — sending it twice
          // narrows a web search to a string no page contains.
          `${searchName(o.name, o.municipality)} ${o.municipality}`,
          opts.force ?? false,
        ));
      } catch {
        stats.failed++;
        blockedStreak++;
        if (blockedStreak >= BLOCKED_STREAK_LIMIT) {
          throw new Error(
            `${BLOCKED_STREAK_LIMIT} searches in a row failed — stopping rather than hammering`,
          );
        }
        continue;
      }
      // The tripwire watches the network, not the cache. A resumed run replays hundreds of
      // stored answers, and if some of those were stored on a bad day — a consent page, a
      // markup change — a cache-only streak would abort a run that has not asked anybody
      // for anything.
      if (!cached) {
        blockedStreak = results.length === 0 ? blockedStreak + 1 : 0;
        if (blockedStreak >= BLOCKED_STREAK_LIMIT) {
          throw new Error(
            `${BLOCKED_STREAK_LIMIT} searches in a row came back empty — the source has stopped ` +
              `answering, so the run stops here`,
          );
        }
      }
      if (results.length === 0) {
        stats.noCandidate++;
        continue;
      }

      const wanted = Math.max(0, MAX_IMAGES_PER_OUTING - o.images);
      // One variety ledger for both channels: the second must not put back the picture the
      // first has just taken off the same page.
      const held = varietyAlreadyHeld(db, o.id);
      const { picks, refusal } = await acceptable(
        db,
        results.slice(0, RESULTS_CONSIDERED),
        o,
        wanted,
        held,
      );

      for (const pick of picks) store(db, o, pick, stats, "  ");

      // The og:image channel, on whatever slots the first one left empty. It opens pages,
      // so it is only worth its requests where there is still a slot to fill.
      const short = wanted - picks.length;
      const og = short > 0 ? await ogImagePicks(db, o, results, short, held, stats) : [];
      for (const pick of og) {
        if (store(db, o, pick, stats, "og")) stats.ogStored++;
      }

      // The refusal counters partition the outings that ended with NOTHING, which is why
      // this is asked after both channels rather than after the first. An outing the name
      // gate refused and the og:image channel then answered is not an outing that failed to
      // get a picture, and counting it as one would make the report add up to more than it
      // considered.
      if (picks.length === 0 && og.length === 0) stats[REFUSAL_COUNTER[refusal]]++;
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Up to `wanted` results that survive every gate — or nothing, and why.
 *
 * Order matters: the name gate is free and rejects most of the list, the host and file-name
 * checks are free, and only the handful that get past all three cost a request to the image
 * itself. A photograph is not stored until it has actually been fetched once, because the
 * app hotlinks it — a URL that 403s from a strange referrer would leave the family looking
 * at the generated card while the database claims a picture.
 *
 * VARIETY IS THE FILE, AND THE HOST IS A CAP ON TOP OF IT. What a gallery has to be spared
 * is the same photograph twice — the municipality's press picture, reposted by the district,
 * the hiking portal and four blogs, or served three times by one site at three sizes. That
 * is a DUPLICATION problem, so it is answered by comparing the files: a picture is refused if
 * its filename stem is one we have already taken, here or on any other site.
 *
 * This used to be one picture per host and nothing else, on the reasoning that different
 * SITES went and took their own picture. That reasoning is sound and it is kept as a cap of
 * two, because a site's third offering is usually its own furniture. But as the WHOLE rule it
 * was aimed slightly wide of the target: it never stopped four different sites reposting one
 * press photograph, which is the case its own comment described, and it did stop the second
 * and third frames of a gallery — `spielplatznet.de` and `spielplatztreff.de` between them
 * hold several photographs of most of the playgrounds in this region, taken by the people who
 * went there, and under one-per-host a card could only ever have the first.
 *
 * WHEN THE FILENAME CANNOT DECIDE, THE ANSWER IS NO. A stem of `view`, `download` or nothing
 * at all — a CMS serving pictures out of a query string — says only that the site has a
 * picture endpoint, so it may be a first pick from that host and never a second. ADR 0002 in
 * its small form: a rule that cannot tell two cases apart declines both.
 *
 * Both counters arrive already holding what the card has been given by earlier runs; see
 * `varietyAlreadyHeld`. The rule is about the gallery a family looks at, not about one run.
 *
 * Nothing about the accuracy gate changes to reach a second or a third. Every candidate has
 * to name the place and the municipality exactly as the first one did; the loop simply keeps
 * going instead of returning. Three chances to attach a picture of somewhere else is worse
 * than one picture, so a place that yields one match yields one.
 *
 * The reason returned is the first one that stopped a result which had already named the
 * place, so the run's report is a breakdown of outings rather than of URLs: twelve results
 * refused for the same reason are one outing without a picture, and counting them twelve
 * times would make the summary add up to more than it considered.
 */
type Refusal = "name" | "host" | "boilerplate" | "size" | "unreachable";

async function acceptable(
  db: Db,
  results: Result[],
  o: Target,
  wanted: number,
  held: Variety,
): Promise<{ picks: Result[]; refusal: Refusal }> {
  let first: Refusal | null = null;
  const note = (r: Refusal): undefined => void (first ??= r);
  const picks: Result[] = [];
  const takenFromHost = held.hosts;
  const stemsTaken = held.stems;

  for (const r of results) {
    if (picks.length >= wanted) break;
    if (!webResultNamesPlace(r.title, r.pageUrl, o.name, o.municipality ?? "")) continue;
    if (isBlockedHost(r.imageUrl) || isBlockedHost(r.pageUrl)) {
      note("host");
      continue;
    }
    if (isBoilerplate(r.imageUrl)) {
      note("boilerplate");
      continue;
    }
    if (r.width < MIN_WIDTH || r.height < MIN_HEIGHT) {
      note("size");
      continue;
    }
    // Variety. Silently skipped rather than counted as a refusal: a second copy of a picture
    // we are already showing is not an outing that failed to get one. Before the fetch, so
    // that a picture we would not keep is never asked for.
    const h = host(r.pageUrl);
    const taken = takenFromHost.get(h) ?? 0;
    if (taken >= MAX_PER_HOST) continue;
    const stem = imageStem(r.imageUrl);
    // An opaque stem is not compared across hosts — two sites both serving `/download` have
    // told us nothing about each other — but it can never be a site's second picture.
    if (stem === "" ? taken > 0 : stemsTaken.has(stem)) continue;

    if (!(await robotsPermit(db, r.imageUrl)) || !(await imageIsFetchable(r.imageUrl))) {
      note("unreachable");
      continue;
    }
    takenFromHost.set(h, taken + 1);
    if (stem !== "") stemsTaken.add(stem);
    picks.push(r);
  }
  return { picks, refusal: first ?? "name" };
}

/**
 * The variety a card has ALREADY spent, so a second run cannot undo the first run's work.
 *
 * The counters start from the database rather than from zero because the unit the rule
 * protects is the card, not the run: `photos:web` is resumable and re-runnable by design, and
 * a card left at two pictures is re-searched every time the stage is run. Without this, the
 * run that tops it up begins with an empty set, and the same photograph under a slightly
 * different name goes in beside itself — which is precisely the defect `photos:dedupe` had to
 * sweep off 291 cards. `photos.ts` seeds its own variety keys from the row for the same
 * reason; this is that rule, in this stage's currency.
 *
 * Every tier counts, not just `web`. A Commons picture is still a picture the card is showing.
 */
export type Variety = { hosts: Map<string, number>; stems: Set<string> };

export function varietyAlreadyHeld(db: Db, outingId: number): Variety {
  const rows = db
    .prepare("SELECT url, source_url FROM image WHERE outing_id = ?")
    .all(outingId) as Array<{ url: string; source_url: string | null }>;
  const hosts = new Map<string, number>();
  const stems = new Set<string>();
  for (const r of rows) {
    if (r.source_url) {
      const h = host(r.source_url);
      hosts.set(h, (hosts.get(h) ?? 0) + 1);
    }
    const stem = imageStem(r.url);
    if (stem !== "") stems.add(stem);
  }
  return { hosts, stems };
}

/** Names a CMS gives its picture endpoint. They describe the plumbing, not the photograph. */
const OPAQUE_STEMS = new Set([
  "view", "image", "images", "img", "photo", "foto", "bild", "picture", "resource",
  "download", "get", "default", "main", "mainimage", "index", "file", "media", "preview",
  "thumb", "thumbnail", "original", "large", "full", "header", "teaser", "content",
]);

/**
 * The part of an image URL that identifies the PICTURE rather than the rendering of it.
 *
 * A content management system hands out one photograph under many names, and each of the
 * strippings below is one of those habits, kept only because a real pair in the corpus needed
 * it. WordPress and TYPO3 append the size (`P1090917.jpg`, `P1090917-768x576.jpg`); TYPO3 also
 * prefixes `csm_` and appends a hash of the crop, which is how `Lochenbad` was offered the
 * same picture twice; the ARD sites put the aspect ratio and a hash after a tilde, which is
 * how `Kamelhof` was; and a CDN in front of a newspaper stamps its own id on the front, which
 * is how `Burgruine Altdorf` was.
 *
 * WHAT IS DELIBERATELY NOT STRIPPED IS A TRAILING SEQUENCE NUMBER. `8549-burg-tailfingen-1`
 * and `-2` are the two photographs somebody took of that ruin, `altefasanerie01` and `06` are
 * two of six, `domaene-golfpark-01` and `-02` two of a set; collapsing those was measured and
 * it removes correct second pictures to remove no duplicate at all. The `\d{4,}` on the id
 * prefix is the same care from the other end, so that a file simply called `03-Rutsche.jpg`
 * keeps its number.
 *
 * When the filename identifies nothing — empty, all digits after the id prefix has gone, or
 * one of the generic endpoint names — the path is read instead; see `pathId`. Only when that
 * finds nothing either is the answer "", which the caller treats as "cannot tell" rather than
 * as a name that happens to be short.
 */
export function imageStem(imageUrl: string): string {
  let segments: string[];
  try {
    segments = decodeURIComponent(new URL(imageUrl).pathname).split("/").filter(Boolean);
  } catch {
    return "";
  }
  const file = segments.pop() ?? "";
  const stem = file
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    // Everything from the tilde is the rendition, not the picture.
    .split("~")[0]!
    .replace(/^csm[-_]/i, "")
    .replace(/^\d{4,}[-_]/, "")
    .replace(/[-_]\d{2,5}x\d{2,5}$/i, "")
    .replace(/[-_@]\d(?:\.\d)?x$/i, "")
    .replace(/[-_](?:thumb|thumbnail|small|medium|large|scaled|resized|original|web)$/i, "")
    // A hash, not a number: at least one letter, or a timestamp would go with it.
    .replace(/[-_](?=[0-9a-f]*[a-f])[0-9a-f]{8,}$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  if (/^\d*$/.test(stem) || OPAQUE_STEMS.has(stem)) return pathId(segments);
  return stem;
}

/**
 * The id of a picture whose FILENAME does not have one.
 *
 * The three best-structured sources in this corpus all put the identity in the path and
 * nothing in the filename: komoot serves
 * `/www/000/1k1/1t/1tb31pfqk8uyx1xohleb8zd8rc26gjq59u-uhi994150/0`, toubiz
 * `/api/v1/media/552396a8-27df-11ef-be0d-00163e2945d0/view`, and oastatic `/img/42293944/.jpg`.
 * Read only from the filename all three are unidentifiable, which under the variety rule means
 * a card can hold exactly one picture from each of them however many different places it has
 * — silently, and for the sources most worth taking two from. So the deepest path segment
 * that looks like an id is read instead.
 *
 * EIGHT CHARACTERS AND A DIGIT is the bar, and it is set where it is to keep a rendition
 * apart from a picture. A width or a year — `/thumb/900/`, `/2021/` — is shorter than that
 * and is not accepted, because two sizes of one photograph must keep the same stem or the
 * card shows it twice. Coming from the other end the mistake is cheap: when this returns an
 * ARTICLE id rather than an image id, two different photographs collapse onto one stem and
 * the card keeps the first, which is a lost second picture rather than a duplicate.
 *
 * Still "" when no segment qualifies, and the caller reads that as "cannot tell" exactly as
 * it did before.
 */
function pathId(segments: string[]): string {
  for (let i = segments.length - 1; i >= 0; i--) {
    const id = segments[i]!.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (id.length >= 8 && /\d/.test(id)) return id;
  }
  return "";
}


/**
 * Does this search result actually name THIS place?
 *
 * Two conditions, both required.
 *
 * The first is the Commons rule, applied to the result's title and the path of the page it
 * sits on. It was bought expensively: a looser version matched any one distinctive word,
 * which in German is reliably the VILLAGE, and it filed a pizzeria under "Burg Plieningen"
 * and a Stuttgart street under "Aussichtsturm Stuttgart-Degerloch". Every word of the name
 * has to be there, head noun included, and at least one of those words has to identify the
 * place rather than its type.
 *
 * The second is the municipality, and it must appear in the TITLE — not merely somewhere in
 * the URL, where a site-wide breadcrumb would satisfy it for free. On the open web this is
 * the condition doing most of the work: "Waldspielplatz" alone is every forest playground in
 * Germany, "Waldspielplatz Grafenberg" is one of them.
 *
 * One difference from the Commons gate, and it is not cosmetic. There a name word may match
 * anywhere inside the filename; here it has to be a WHOLE word. German makes that necessary:
 * an outing called "Graben" matched a page about the Heidengraben — a different earthwork
 * three kilometres away whose name merely ends in the same six letters. A filename is chosen
 * by one person describing one photograph; a web page is a haystack, and substring matching
 * in a haystack of German compounds finds whatever you ask it for.
 *
 * What is still possible after both gates: the wrong Hohenstein, or the second Waldspielplatz
 * in the right village. What is no longer possible is the pizzeria.
 *
 * The one way past the second condition is when the outing's own NAME already carries the
 * municipality — see `nameCarriesMunicipality`. "Pfullinger Sagenweg" is in Pfullingen, so
 * demanding "Pfullingen" as a separate word in the title asks the same question twice.
 */
export function webResultNamesPlace(
  title: string,
  pageUrl: string,
  outingName: string,
  municipality: string,
): boolean {
  if (!municipality.trim()) return false;
  if (!hasDistinctiveName(outingName)) return false;

  const haystack = tokens(`${title} ${urlWords(pageUrl)}`);
  if (!identifyingWords(outingName).every((w) => haystack.has(w))) return false;

  const muniWords = municipalityWords(municipality);
  if (muniWords.length === 0) return false;

  // Either spelling in the title will do: the municipality itself, or — when the outing's own
  // name carries it — the words the NAME uses, "Pfullinger" for Pfullingen. Both are the same
  // claim about where the page is, so this only ever ADDS to what the gate accepted before.
  // Checked against the TITLE either way, for the reason above: a word sitting only in the
  // URL path can be site furniture.
  const inTitle = tokens(title);
  if (muniWords.every((w) => inTitle.has(w))) return true;
  const carried = nameCarriesMunicipality(outingName, municipality);
  return carried !== null && carried.every((w) => inTitle.has(w));
}

/**
 * The municipality reduced to the words that have to be found. Short ones are dropped, except
 * when that would leave nothing: "Ulm" is three letters and still the municipality, and a
 * place there must not be unphotographable forever.
 */
function municipalityWords(municipality: string): string[] {
  const all = normalizeName(municipality).split(" ").filter(Boolean);
  const long = all.filter((w) => w.length >= 4);
  return long.length > 0 ? long : all;
}

/**
 * Does the outing's own name already say which municipality it is in?
 *
 * "Pfullinger Sagenweg" is in Pfullingen. Asking the title for "Pfullingen" as a separate
 * word on top of a name gate that already demands "Pfullinger" is asking the same question
 * twice, and it refused two correct 1024x1024 photographs of that path for a noun the title
 * had no reason to repeat. Returns the words of the NAME that carry the municipality — the
 * ones the title must then contain — or null.
 *
 * EVERY WORD OF THE MUNICIPALITY HAS TO BE CARRIED, AND THAT IS THE WHOLE SAFETY ARGUMENT.
 * A version that accepted the settlement word alone was measured over all 385 outings still
 * without a photograph and it put a castle in Thüringen and a castle in the Odenwald onto
 * `Burg Mühlhausen`, which is in **Mühlhausen im Täle**: the name carries "Mühlhausen", and
 * "im Täle" is the only thing in the row that separates our Mühlhausen from the several
 * others in Germany. Dropping it is not asking the same question twice, it is asking a
 * weaker one. The same all-or-nothing rule is what keeps `Neues Schloss (Geisingen am
 * Neckar)` in Freiberg am Neckar from carrying its municipality on the word **Neckar**, a
 * river two hundred kilometres long: the name never says Freiberg, so the ordinary gate stands.
 *
 * What is left after that is the German adjectival ending and nothing looser — Pfullingen →
 * Pfullinger, Merklingen → Merklinger, Stuttgart → Stuttgarter — plus the word said outright.
 * Prefix and fuzzy matching are what produced the Neckar bug, so a word is a word here too.
 *
 * The ending is only offered to words of five letters or more. "Weil der Stadt" reduces to
 * "weil", and "weil" plus the ending is "Weiler", a common noun for a hamlet that has nothing
 * to do with Weil; a rule that cannot tell those two apart declines both (ADR 0002). Forms
 * that take an umlaut on the way — Weinstadt → Weinstädter — are missed too, and a miss costs
 * an unphotographed outing rather than a photograph of somewhere else.
 *
 * 19 of those 385 outings are named this way and 4 of them change answer, the rest naming
 * the municipality outright already. It is a narrow rule, and the width was the bug.
 */
export function nameCarriesMunicipality(
  outingName: string,
  municipality: string,
): string[] | null {
  const nameWords = normalizeName(outingName).split(" ").filter(Boolean);
  const carried: string[] = [];

  for (const muniWord of municipalityWords(municipality)) {
    const forms = new Set([muniWord]);
    if (muniWord.length >= 5) {
      forms.add(`${muniWord}er`);
      // -ingen towns lose the ending before taking the adjectival one.
      if (muniWord.endsWith("en")) forms.add(`${muniWord.slice(0, -2)}er`);
    }
    const found = nameWords.find((w) => forms.has(w));
    if (found === undefined) return null;
    carried.push(found);
  }
  return carried.length > 0 ? carried : null;
}

const tokens = (text: string): Set<string> =>
  new Set(normalizeName(text).split(" ").filter(Boolean));

/**
 * Is there anything in this name that could identify one place?
 *
 * `titleNamesPlace` asks this of every candidate; asking it of the name against itself
 * answers it once, before a request is made. "Spielplatz" and "Grillstelle" are the whole
 * name of several outings in the corpus, and for those the correct outcome is the generated
 * card rather than a photograph of somebody else's playground.
 */
export function hasDistinctiveName(name: string): boolean {
  return titleNamesPlace(normalizeName(name), name);
}

/** The readable half of a URL: its path, with the separators the site chose turned to space. */
const urlWords = (url: string): string => {
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/[/_.+-]+/g, " ");
  } catch {
    return "";
  }
};

const host = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

const isBlockedHost = (url: string): boolean => {
  const h = host(url).toLowerCase();
  return BLOCKED_HOSTS.some((b) => h.includes(b));
};

/**
 * One page of image results, parsed out of the HTML.
 *
 * Bing renders each hit as an anchor carrying a JSON blob: the page it was found on
 * (`purl`), the file itself (`murl`) and the title (`t`). The dimensions are not in the
 * blob but sit in the same tag's href as `expw`/`exph`. Everything needed to judge a result
 * is therefore in one element, which is why this is parsed with a regex rather than by
 * loading a DOM: there is no traversal to do.
 *
 * Goes through `cachedFetch` like every other remote read in the pipeline, so a re-run costs
 * nothing and the four-second gap is paid once per query in a lifetime.
 */
async function imageSearch(
  db: Db,
  query: string,
  force: boolean,
): Promise<{ results: Result[]; cached: boolean }> {
  const url = `${SEARCH}?q=${encodeURIComponent(query)}&form=HDRSC2`;
  const res = await cachedFetch(db, url, {
    timeoutMs: 30_000,
    headers: { "accept-language": "de-DE,de;q=0.9" },
    ...(force ? { force } : {}),
  });
  // The gap goes after a real request rather than before every call, so that a re-run over
  // six hundred outings — which is what resuming this stage looks like — is answered from
  // the cache at full speed instead of sleeping for forty minutes to be polite to nobody.
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`bing ${res.status}`);

  const out: Result[] = [];
  for (const tag of res.body.match(/<a[^>]*class="iusc"[^>]*>/g) ?? []) {
    const blob = /\sm="([^"]+)"/.exec(tag);
    if (!blob) continue;
    let meta: { t?: string; purl?: string; murl?: string };
    try {
      meta = JSON.parse(unescapeHtml(blob[1]!)) as typeof meta;
    } catch {
      continue;
    }
    // https only: the front end upgrades an http image URL to https before it renders it,
    // which would quietly break a picture that is only served plaintext. Cheaper to refuse
    // it here than to debug a blank card later.
    if (!meta.murl || !meta.purl || !/^https:\/\//i.test(meta.murl)) continue;
    const dims = /exph=(\d+)&amp;expw=(\d+)/.exec(tag);
    out.push({
      title: meta.t ?? "",
      pageUrl: meta.purl,
      imageUrl: meta.murl,
      height: dims ? Number(dims[1]) : 0,
      width: dims ? Number(dims[2]) : 0,
    });
  }
  return { results: out, cached: res.cached };
}

/**
 * Does this file actually load, and is it a photograph?
 *
 * Two thousand bytes are asked for rather than the whole file: enough to see the status and
 * the content type, and it leaves the host with a request the size of a favicon. Anything
 * that redirects to a login page, answers with HTML, or refuses a request without a referrer
 * is rejected here rather than discovered by the family as a blank card.
 */
async function imageIsFetchable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": USER_AGENT, accept: "image/*", range: "bytes=0-2047" },
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
    await res.body?.cancel();
    return res.ok && /^image\/(jpeg|jpg|png|webp)\b/i.test(res.headers.get("content-type") ?? "");
  } catch {
    return false;
  }
}

const unescapeHtml = (s: string): string =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Write one accepted picture, and say so as it goes.
 *
 * `stored` counts ROWS, not picks, because the WHERE NOT EXISTS below can quietly write
 * nothing: this stage is re-run over the same cards, and a pick the card already holds is a
 * no-op. Counting the pick made the report claim photographs that were never added — on a
 * 250-outing resumed run, 87 against the 40 rows it actually wrote. A number that says
 * "stored" has to be a number of things stored, which is also why the caller reads the
 * return value rather than the length of what it handed in.
 */
function store(
  db: Db,
  o: Target,
  pick: Result,
  stats: WebPhotoStats,
  mark: string,
): boolean {
  // Licence, attribution and author stay NULL. We do not know them, and a row that
  // claimed to know them could never be told apart from the 907 that do.
  const written = db
    .prepare(
      `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                          author, source_url, distance_m, is_primary, rights, created_at)
       SELECT ?, 'web', ?, ?, ?, NULL, NULL, NULL, ?, NULL, 0, 'unverified', ?
        WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
    )
    .run(
      o.id,
      pick.imageUrl,
      pick.width,
      pick.height,
      pick.pageUrl,
      nowIso(),
      o.id,
      pick.imageUrl,
    );
  if (Number(written.changes) === 0) return false;
  stats.stored++;
  process.stdout.write(
    `  ${String(o.id).padStart(5)} ${mark} ${o.name.slice(0, 32).padEnd(32)} ` +
      `${host(pick.pageUrl).slice(0, 28).padEnd(28)} ${pick.width}x${pick.height}\n`,
  );
  return true;
}

// ── the og:image channel ────────────────────────────────────────────────────────────

/**
 * How far a page's OWN published coordinate may be from ours before the page is refused.
 *
 * FIVE KILOMETRES, AND IT IS A KNEE RATHER THAN A ROUND NUMBER. Swept over the labelled set
 * at 1, 2, 3, 5, 8, 10 and 25 km: five is the first threshold that removes both wrong picks
 * and the last one that costs no correct picture. The nearest correct page to the line sits
 * at 4.5 km, and it is a round-tour page whose published coordinate is the trailhead rather
 * than the waterfall — which is why the tolerance cannot be much tighter than this.
 *
 * A page that publishes NO coordinate is not refused here. Demanding one was measured and it
 * throws away 87 of 109 correct photographs to remove a rate the judge removes anyway: only
 * about a quarter of these pages publish a coordinate at all.
 */
export const GEO_LIMIT_M = 5_000;

/**
 * The judge, and it lives in the cloud. See `cloudOnly` in `lib/ollama.ts` for why "quietly
 * ran on the local server" is not an acceptable degradation here.
 *
 * Measured on the 61 candidates all three models answered: local `gemma4:12b` kept 31 picks
 * with 0 wrong, this model 30 with 0 wrong, `gpt-oss:120b` 29 with 0 wrong — at a median
 * 14 810 ms, 1 212 ms and 1 899 ms a call. There is no accuracy being traded away. The whole
 * choice is latency, and at roughly 830 calls a full run it is the difference between
 * twenty minutes and three hours.
 */
export const JUDGE_MODEL = "gemma4:31b";

/** These are strangers' websites, not an API: one request at a time per host, with a gap. */
const PAGE_GAP_MS = 1_500;
const PAGE_TIMEOUT_MS = 20_000;

/**
 * A ceiling on one page, so that a video-embedding monster cannot be read into memory
 * whole. Measured, these pages average 354 KB, so this is a guard rather than a policy:
 * truncating a page that the gate then reads was measured too and it is NOT safe — at
 * 256 KB, 32 of 203 pages change the gate's answer, because sites put their JSON-LD at the
 * bottom. Anything over this is dropped rather than half-read.
 */
const PAGE_MAX_BYTES = 4_000_000;

/** As long as the ordinary fetch cache keeps anything: an upstream may change its mind. */
const EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How many DISTINCT result pages this channel opens, out of the twelve results the search
 * channel already reads. Twelve, which is what the measurement ran on — and unlike
 * `RESULTS_CONSIDERED` this one is a cost dial rather than an accuracy one, because every
 * gate applies identically at rank twelve and rank one and none of the 102 kept picks was
 * wrong at any depth.
 *
 * What it buys, per OUTING rescued, from the 65 in the labelled set:
 *
 *     pages read   outings rescued   requests
 *         12            65 (100%)      100%
 *          8            63  (97%)       67%
 *          6            60  (92%)       50%
 *          4            45  (69%)       33%
 *
 * Opening a page is the expensive part of this channel — far more than the judge — so if a
 * full run is too slow, this is the number to turn down, and six is where the curve bends.
 */
const OG_PAGES_CONSIDERED = 12;

/**
 * How many of a page's declared images are worth a header read. The first is the og:image,
 * which is the one this channel is here for; the rest are twitter:image and JSON-LD, which
 * are usually the same file and occasionally a better one.
 */
const OG_IMAGES_PER_PAGE = 3;

/** Enough of a file for the header its dimensions sit in. */
const IMAGE_HEAD_BYTES = 65_536;

/** How much of a page's visible text the judge is shown. The identity is near the top. */
const JUDGE_TEXT_CHARS = 1_800;

/**
 * Up to `wanted` pictures taken from the result pages' own `og:image`, or nothing.
 *
 * The gates run in cost order and the order is the design, not an optimisation: free code
 * first, then a request, then the model last and only for a page that has survived
 * everything else. Read the stage header for what each one is worth.
 */
async function ogImagePicks(
  db: Db,
  o: Target,
  results: Result[],
  wanted: number,
  held: Variety,
  stats: WebPhotoStats,
): Promise<Result[]> {
  // THE FIRST THING ASKED, AND A HARD RULE: no cloud judge, no og:image pictures. Not the
  // local server, not ungated. Asked once per outing rather than once per run, because a key
  // can be refused halfway through and every outing after that must decline too.
  if (!cloudUsable(JUDGE_MODEL)) {
    stats.ogNoJudge++;
    return [];
  }

  // The distinct pages, in the order the search engine ranked them, deduplicated because
  // Bing lists one page once per file it indexed there.
  const seen = new Set<string>();
  const pageUrls: string[] = [];
  for (const r of results.slice(0, RESULTS_CONSIDERED)) {
    if (pageUrls.length >= OG_PAGES_CONSIDERED) break;
    if (seen.has(r.pageUrl) || isBlockedHost(r.pageUrl)) continue;
    seen.add(r.pageUrl);
    pageUrls.push(r.pageUrl);
  }

  // TOGETHER, NOT ONE AFTER ANOTHER, and this is the difference between a stage that runs
  // in an hour and one that runs overnight. Twelve pages read serially is about forty
  // seconds an outing and there are a thousand of them; the twelve are on twelve different
  // websites, so reading them at once asks no host for more than it would have got anyway.
  // `politeHost` still holds the gap per host, which is what keeps that true when two of
  // the twelve happen to share one.
  const evidence = await Promise.all(
    pageUrls.map(async (url) => {
      try {
        if (!(await robotsPermit(db, url))) return "robots" as const;
        return await pageEvidence(db, url);
      } catch {
        // One unparseable URL out of twelve is a page we do not read, never a run that
        // stops: `Promise.all` rejects on the first throw and would take the other eleven
        // and the rest of the stage down with it.
        return null;
      }
    }),
  );

  const picks: Result[] = [];
  for (const [i, pageUrl] of pageUrls.entries()) {
    if (picks.length >= wanted) break;
    const page = evidence[i]!;
    if (page === "robots") {
      stats.ogRefusedRobots++;
      continue;
    }
    if (page === null) continue;
    stats.ogPagesOpened++;

    // The page's own headline has to name the place — a weaker claim than the search
    // engine's title gate, which is the relaxation this channel exists to make — and the
    // page has to be about ONE place. "Die 12 schönsten Ausflugsziele im Kreis Reutlingen"
    // names ours truthfully and its og:image is a photograph of whichever one the editor
    // liked best, which is the single failure a name gate can never see.
    if (!pageTitleNamesPlace(page.title, o.name)) continue;
    if (isListicle(page.title)) continue;

    // TIER 0, BEFORE THE MODEL, NOT OPTIONAL. Code before model, always, and this is the
    // half of the gate that cannot hallucinate.
    const away = nearestGeo(page.geos, { lat: o.lat, lon: o.lon });
    if (away !== null && away > GEO_LIMIT_M) {
      stats.ogRefusedGeo++;
      continue;
    }

    // The picture itself, before the judge: a page whose og:image we would not keep anyway
    // is not worth a model call. Nothing goes into the variety ledger yet, because the judge
    // can still refuse the page.
    const image = await usableOgImage(db, page.images, pageUrl, held, stats);
    if (image === null) continue;

    const verdict = await judgePage(o, page);
    if (verdict === null) {
      // The judge went away mid-outing. Abandon the outing rather than finish it on a
      // weaker gate: the stage is re-runnable and a wrong-place photograph is not.
      stats.ogNoJudge++;
      return picks;
    }
    if (!verdict) {
      stats.ogRefusedModel++;
      continue;
    }

    const h = host(pageUrl);
    held.hosts.set(h, (held.hosts.get(h) ?? 0) + 1);
    if (image.stem !== "") held.stems.add(image.stem);
    picks.push({
      title: page.title,
      pageUrl,
      imageUrl: image.url,
      width: image.width,
      height: image.height,
    });
  }
  return picks;
}

/**
 * The first of a page's declared images that this card may actually keep.
 *
 * Every gate the search channel applies to a file applies here — blocked host, site
 * furniture, the variety ledger, the size floor — with one difference: the dimensions are
 * read out of the file's own header rather than taken from the search engine, because
 * nobody has told us them. That read doubles as the fetchability check `acceptable` makes
 * separately, so a picture is still never stored until it has been loaded once.
 */
async function usableOgImage(
  db: Db,
  images: string[],
  pageUrl: string,
  held: Variety,
  stats: WebPhotoStats,
): Promise<{ url: string; stem: string; width: number; height: number } | null> {
  const taken = held.hosts.get(host(pageUrl)) ?? 0;
  if (taken >= MAX_PER_HOST) return null;

  let looked = 0;
  for (const url of images) {
    if (looked >= OG_IMAGES_PER_PAGE) break;
    if (isBlockedHost(url) || isBoilerplate(url)) continue;
    const stem = imageStem(url);
    // An opaque stem can never be a site's second picture; see `acceptable`.
    if (stem === "" ? taken > 0 : held.stems.has(stem)) continue;
    looked++;
    // Measure what we would actually store, not what the page advertises to chat clients.
    const wanted = preferredRendition(url);
    const size = (await robotsPermit(db, wanted)) ? await imageHeader(wanted) : null;
    if (size === null) {
      stats.ogRefusedUnreachable++;
      continue;
    }
    if (size.width < MIN_WIDTH || size.height < MIN_HEIGHT) {
      stats.ogRefusedSize++;
      continue;
    }
    return { url: wanted, stem, width: size.width, height: size.height };
  }
  return null;
}

/** The file's own idea of how big it is, from the first 64 KB. Null if it will not load. */
async function imageHeader(url: string): Promise<{ width: number; height: number } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "user-agent": USER_AGENT,
        accept: "image/*",
        range: `bytes=0-${IMAGE_HEAD_BYTES - 1}`,
      },
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
    if (!res.ok || !/^image\/(jpeg|jpg|png|webp)\b/i.test(res.headers.get("content-type") ?? "")) {
      await res.body?.cancel();
      return null;
    }
    return imageSize(Buffer.from(await res.arrayBuffer()));
  } catch {
    return null;
  }
}

/**
 * Metres from our coordinate to the nearest one the page publishes, or NULL when it
 * publishes none.
 *
 * Null is not zero and it is not infinity: a page that says nothing about where it is has
 * not failed this check, it has not taken it. Refusing those was measured and it costs 87
 * of 109 correct photographs, because three pages in four publish no coordinate at all.
 */
export function nearestGeo(
  geos: ReadonlyArray<{ lat: number; lon: number }>,
  here: { lat: number; lon: number },
): number | null {
  if (geos.length === 0) return null;
  return Math.min(...geos.map((g) => haversineM(here, g)));
}

/**
 * Does the page's own headline name the place?
 *
 * Every identifying word of the outing's name, as a whole word, in the title the page chose
 * for itself. Deliberately weaker than `webResultNamesPlace`, which also demands the
 * municipality: that is the relaxation this channel is measuring, and what pays for it is
 * the coordinate check and the judge underneath.
 */
export function pageTitleNamesPlace(pageTitle: string, outingName: string): boolean {
  // The same first question `webResultNamesPlace` asks, for the same reason: "Spielplatz"
  // survives `identifyingWords` on length alone and identifies nothing, so a title
  // containing it would name every forest playground in Germany. `harvestWebPhotos`
  // refuses those before it searches; this refuses them again, because a gate that is only
  // safe because of its caller is one refactor from not being safe.
  if (!hasDistinctiveName(outingName)) return false;
  const words = identifyingWords(outingName);
  if (words.length === 0) return false;
  const inTitle = tokens(pageTitle);
  return words.every((w) => inTitle.has(w));
}

/**
 * "Die 12 schönsten Ausflugsziele im Kreis Reutlingen" — a page about twenty places, whose
 * og:image is a photograph of whichever one the editor liked best.
 *
 * It names our place truthfully, it often sits in the right district, and its picture is
 * still of somewhere else. Recognised by the shape of the headline and nothing cleverer,
 * against the normalised title so that umlauts and case do not decide it.
 */
const LISTICLE =
  /\b(top\s*\d+|die\s+\d+|\d+\s*(schoenste|beste|tollste|schoene|besten|tipps|ideen|ausflugsziele|ausfluege))\b|\bausflugsziele\s+(in|im|rund|bei)\b|\bsehenswuerdigkeiten\s+(in|im)\b|\bdie\s+(schoensten|besten|tollsten)\b/;

export const isListicle = (pageTitle: string): boolean => LISTICLE.test(normalizeName(pageTitle));

// ── what a page says about itself ───────────────────────────────────────────────────

export type PageEvidence = {
  /** `og:title`, else `<title>`. */
  title: string;
  description: string;
  /** The page saying where it is, in words: `addressLocality`, `geo.placename`. */
  localities: string[];
  /** ...and in numbers: JSON-LD `geo`, `geo.position`, `ICBM`. */
  geos: Array<{ lat: number; lon: number }>;
  /** `og:image`, `twitter:image`, JSON-LD `image`, in that order of preference. */
  images: string[];
  /** The page with its markup taken off, for the judge to read. */
  text: string;
};

/**
 * Everything this channel needs out of one page of HTML, and nothing that is not on it.
 *
 * Parsed with regular expressions rather than a DOM because there is no traversal to do:
 * every field is either a `<meta>` attribute, a `<script type="application/ld+json">` blob
 * or the `<title>`. Every pattern here is a real regex LITERAL — a `\s` inside a string
 * handed to `new RegExp` is the letter s, which is a trap this repo has been caught by
 * twice (see `docs/findings.md`).
 */
const META_TAG = /<meta\b[^>]*>/gi;
const ATTR_PROPERTY = /\bproperty\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i;
const ATTR_NAME = /\bname\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i;
const ATTR_CONTENT = /\bcontent\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i;
const TITLE_TAG = /<title[^>]*>([\s\S]*?)<\/title>/i;
const JSON_LD =
  /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

const unquote = (value: string): string =>
  value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value;

/**
 * The entities that actually turn up in a title or a URL.
 *
 * The umlauts are not decoration. A site that writes `Nebelh&ouml;hle` in its `og:title`
 * is naming the place perfectly well, and a reader that leaves the entity alone tokenises
 * it as "nebelh" and "ouml" and refuses the page. That failure is silent and it costs
 * photographs of exactly the places whose names carry an umlaut.
 */
const NAMED_ENTITIES: Record<string, string> = {
  auml: "\u00e4", ouml: "\u00f6", uuml: "\u00fc",
  Auml: "\u00c4", Ouml: "\u00d6", Uuml: "\u00dc",
  szlig: "\u00df", eacute: "\u00e9", egrave: "\u00e8", agrave: "\u00e0",
  ndash: "\u2013", mdash: "\u2014", laquo: "\u00ab", raquo: "\u00bb",
  bdquo: "\u201e", ldquo: "\u201c", rdquo: "\u201d", rsquo: "\u2019",
  hellip: "\u2026", shy: "", middot: "\u00b7", euro: "\u20ac",
};

const decodeEntities = (s: string): string =>
  s
    .replace(/&#(\d{1,7});/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-zA-Z]+);/g, (whole, name: string) => NAMED_ENTITIES[name] ?? whole)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x2f;/gi, "/")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

function metaTags(html: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const tag of html.match(META_TAG) ?? []) {
    const key = ATTR_PROPERTY.exec(tag)?.[1] ?? ATTR_NAME.exec(tag)?.[1];
    const content = ATTR_CONTENT.exec(tag)?.[1];
    if (key === undefined || content === undefined) continue;
    const value = decodeEntities(unquote(content)).trim();
    if (value === "") continue;
    const name = unquote(key).trim().toLowerCase();
    const held = out.get(name);
    if (held) held.push(value);
    else out.set(name, [value]);
  }
  return out;
}

/** Every object in a JSON-LD document, however deeply the site nested it. */
function* walkLd(node: unknown): Generator<Record<string, unknown>> {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const v of node) yield* walkLd(v);
    return;
  }
  const obj = node as Record<string, unknown>;
  yield obj;
  for (const v of Object.values(obj)) yield* walkLd(v);
}

export function readPage(html: string, baseUrl: string): PageEvidence {
  const meta = metaTags(html);
  const images: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown): void => {
    if (typeof raw !== "string" || raw === "") return;
    let abs: string;
    try {
      abs = new URL(raw, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(abs) || seen.has(abs)) return;
    seen.add(abs);
    images.push(abs);
  };

  for (const key of ["og:image", "og:image:secure_url", "twitter:image", "twitter:image:src"]) {
    for (const value of meta.get(key) ?? []) push(value);
  }

  const localities: string[] = [];
  const geos: Array<{ lat: number; lon: number }> = [];
  // A JSON-LD `geo` object is yielded twice by the walk - once as its parent's property
  // and once in its own right - and a page that repeats itself must not fill the cap with
  // one coordinate. Six decimals is about a tenth of a metre, so this only ever collapses
  // what is genuinely the same point.
  const seenGeo = new Set<string>();
  const addGeo = (lat: number, lon: number): void => {
    const key = `${lat.toFixed(6)},${lon.toFixed(6)}`;
    if (seenGeo.has(key)) return;
    seenGeo.add(key);
    geos.push({ lat, lon });
  };
  for (const [, blob] of html.matchAll(JSON_LD)) {
    let root: unknown;
    try {
      root = JSON.parse((blob ?? "").trim());
    } catch {
      // Malformed ld+json is ordinary, not exceptional. The rest of the page still counts.
      continue;
    }
    for (const node of walkLd(root)) {
      const img = node["image"];
      if (Array.isArray(img)) {
        for (const i of img) push(typeof i === "string" ? i : (i as { url?: unknown })?.url);
      } else if (img !== null && typeof img === "object") {
        push((img as { url?: unknown }).url);
      } else {
        push(img);
      }

      if (typeof node["addressLocality"] === "string" && !localities.includes(node["addressLocality"])) {
        localities.push(node["addressLocality"]);
      }
      const geo = node["geo"] as { latitude?: unknown; longitude?: unknown } | undefined;
      const lat = Number(node["latitude"] ?? geo?.latitude);
      const lon = Number(node["longitude"] ?? geo?.longitude);
      // Null Island is a missing coordinate that a template filled in with zeroes, and
      // treating it as a real one would refuse every page that has it.
      if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
        addGeo(lat, lon);
      }
    }
  }

  // The plain-meta way of publishing a coordinate, which the smaller sites use.
  for (const raw of [...(meta.get("geo.position") ?? []), ...(meta.get("icbm") ?? [])]) {
    const parts = raw.split(/[;,]/).map((x) => Number(x.trim()));
    const [lat, lon] = parts;
    if (parts.length >= 2 && Number.isFinite(lat) && Number.isFinite(lon)) {
      addGeo(lat as number, lon as number);
    }
  }
  for (const raw of meta.get("geo.placename") ?? []) {
    if (!localities.includes(raw)) localities.push(raw);
  }

  const title = decodeEntities(
    meta.get("og:title")?.[0] ?? TITLE_TAG.exec(html)?.[1] ?? "",
  )
    .replace(/\s+/g, " ")
    .trim();

  return {
    title,
    description: meta.get("og:description")?.[0] ?? meta.get("description")?.[0] ?? "",
    localities: localities.slice(0, 6),
    geos: geos.slice(0, 8),
    images,
    text: visibleText(html).slice(0, JUDGE_TEXT_CHARS),
  };
}

/** The page with its markup, scripts and styles taken off, whitespace collapsed. */
export function visibleText(html: string): string {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
  // Decoded only once the markup is gone, so that an escaped `&lt;script&gt;` cannot come
  // back as markup. Whatever the table does not know is dropped rather than shown to the
  // judge as `&thinsp;`, which is noise in a prompt paid for by the token.
  return decodeEntities(stripped)
    .replace(/&([a-z]+|#\d+);/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Width and height straight out of the file header, so a tracker pixel or an icon cannot
 * pass the size floor by claiming to be a photograph.
 *
 * The search channel gets these numbers from Bing. A page's `og:image` comes with nothing at
 * all, so they are read here, from the same 64 KB that proves the file loads.
 */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 10 && buf.subarray(0, 3).toString("latin1") === "GIF") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (
    buf.length > 30 &&
    buf.subarray(0, 4).toString("latin1") === "RIFF" &&
    buf.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    const fmt = buf.subarray(12, 16).toString("latin1");
    if (fmt === "VP8X") {
      return {
        width: (buf.readUIntLE(24, 3) & 0xffffff) + 1,
        height: (buf.readUIntLE(27, 3) & 0xffffff) + 1,
      };
    }
    if (fmt === "VP8 ") {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (fmt === "VP8L") {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG: walk the segment chain to the start-of-frame marker, which carries the size.
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1] ?? 0;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

// ── fetching a stranger's page ──────────────────────────────────────────────────────

const lastRequestAt = new Map<string, number>();

/**
 * A gap since the last REAL request to this host, taken only by the code about to make one.
 *
 * Keyed on when this process last actually asked the host for something, so a resumed run —
 * which is what re-running this stage looks like — replays its cached evidence at full speed
 * instead of sleeping to be polite to nobody.
 */
async function politeHost(h: string): Promise<void> {
  const since = Date.now() - (lastRequestAt.get(h) ?? 0);
  if (since < PAGE_GAP_MS) await sleep(PAGE_GAP_MS - since);
  lastRequestAt.set(h, Date.now());
}

/**
 * What one result page says about itself — from the evidence cache, or by opening it.
 *
 * WHY THE PAGE BODY IS NOT CACHED, WHEN EVERY OTHER REMOTE READ IN THIS PIPELINE IS.
 * Measured: these pages average 354 KB, and a full run opens about nine per outing over
 * roughly a thousand of them — some 3 GB of HTML on top of a 680 MB database, on a
 * household laptop, across a Docker bind mount. Truncating them was measured as the way out
 * and it is not available: at a 256 KB cap, 32 of 203 pages change the gate's answer,
 * because sites put their JSON-LD at the bottom.
 *
 * So the body is read, judged and dropped, and what is KEPT is the evidence `readPage`
 * found in it, under its own namespaced key in the ordinary fetch cache. Measured at 2.1 KB
 * a page, that keeps the promise the rest of the pipeline makes — a re-run costs only what
 * failed, and 115 seconds of fetching came back as 17 — for about 20 MB rather than three
 * gigabytes. It ages out at thirty days like everything else there and needs no table.
 *
 * A page that will not load, is not HTML, or is absurdly large is cached AS nothing, so
 * that a re-run does not ask a host again for something it has already refused us once.
 */
async function pageEvidence(db: Db, pageUrl: string): Promise<PageEvidence | null> {
  const remembered = readEvidence(db, pageUrl);
  if (remembered !== undefined) return remembered;

  await politeHost(host(pageUrl));
  let page: PageEvidence | null = null;
  try {
    const res = await fetch(pageUrl, {
      headers: {
        "user-agent": USER_AGENT,
        "accept-language": "de-DE,de;q=0.9",
        accept: "text/html,application/xhtml+xml",
      },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      redirect: "follow",
    });
    const type = res.headers.get("content-type") ?? "";
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (!res.ok || !/html/i.test(type) || declared > PAGE_MAX_BYTES) {
      await res.body?.cancel();
    } else {
      const html = await res.text();
      // A chunked response declares no length, so the ceiling is checked again here.
      if (html.length <= PAGE_MAX_BYTES) page = readPage(html, res.url || pageUrl);
    }
  } catch {
    page = null;
  }
  writeEvidence(db, pageUrl, page);
  return page;
}

/**
 * Its own namespace inside `fetch_cache`, so that nothing can mistake this row for the
 * page itself: the key is hashed from `og-extract:<url>` rather than from the URL.
 */
const evidenceKey = (pageUrl: string): string => urlHash(`og-extract:${pageUrl}`);

/** The remembered evidence, NULL for a page remembered as unusable, undefined for unknown. */
function readEvidence(db: Db, pageUrl: string): PageEvidence | null | undefined {
  const row = db
    .prepare("SELECT body, fetched_at FROM fetch_cache WHERE url_hash = ?")
    .get(evidenceKey(pageUrl)) as { body: string | null; fetched_at: string } | undefined;
  if (!row) return undefined;
  if (Date.now() - Date.parse(row.fetched_at) > EVIDENCE_MAX_AGE_MS) return undefined;
  if (row.body === null || row.body === "") return null;
  try {
    return JSON.parse(row.body) as PageEvidence;
  } catch {
    return undefined;
  }
}

function writeEvidence(db: Db, pageUrl: string, page: PageEvidence | null): void {
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(url_hash) DO UPDATE SET
       fetched_at = excluded.fetched_at,
       status     = excluded.status,
       body       = excluded.body`,
  ).run(
    evidenceKey(pageUrl),
    `og-extract:${pageUrl}`,
    nowIso(),
    page === null ? 0 : 200,
    page === null ? null : JSON.stringify(page),
  );
}

const robotsByHost = new Map<string, Promise<string>>();

/**
 * Does this host's robots.txt permit us this page?
 *
 * The search channel never opens a result page, so this stage has not needed the check
 * before; opening them is exactly the new thing this channel does, and robots.txt is binding
 * here (`docs/findings.md`). One fetch per host per run, cached for a week, and
 * `readRobots` decides what an unreadable file means; the gap is taken
 * here too so that a host is not asked for its rules and its page in the same instant.
 * Hosts settled as
 * off-limits never reach this at all — they are in `BLOCKED_HOSTS`, because `leo-bw.de`
 * names our agent rather than `*` and a wildcard reader cannot see that.
 */
async function robotsPermit(db: Db, url: string): Promise<boolean> {
  const target = new URL(url);
  // The PROMISE is memoised, not the answer: twelve pages of one outing start together and
  // several can be on one host; memoising the answer would let each of them fetch its own
  // copy of the rules before the first one had written anything down.
  let pending = robotsByHost.get(target.hostname);
  if (pending === undefined) {
    pending = (async () => {
      await politeHost(target.hostname);
      return readRobots(db, target.origin, 15_000);
    })();
    robotsByHost.set(target.hostname, pending);
  }
  return robotsAllows(await pending, target.pathname + target.search);
}

// ── the judge ───────────────────────────────────────────────────────────────────────

/**
 * The system prompt, and the two sentences in the middle are the whole point of it: a German
 * outing name is very often a common noun, and hundreds of places share it. The model is
 * shown fetched text and asked to JUDGE it. It is never asked to recall anything, which is
 * the line ADR 0002 draws and the line a model crosses badly — asked to NAME regional outing
 * sites, the same class of model returned 18 confident domains of which 14 did not resolve.
 */
const JUDGE_SYSTEM =
  "Du prüfst, ob eine Webseite von genau einem bestimmten Ort handelt. " +
  "Viele deutsche Ortsnamen wie Keltengrab, Waldspielplatz oder Kneippbecken bezeichnen " +
  "hunderte verschiedene Orte. Gleicher Name ist kein Beweis. " +
  'Antworte nur mit JSON. Im Zweifel antwortest du "unklar".';

/**
 * True if the judge says this page is about this place, false if it says anything else, and
 * NULL if there was no judge to ask — which the caller must not confuse with a refusal.
 *
 * The prompt is the one the measurement ran on, word for word, so the gate that ships is the
 * gate whose numbers are in `docs/findings.md`.
 */
async function judgePage(o: Target, page: PageEvidence): Promise<boolean | null> {
  const prompt = [
    "Unser Ort:",
    `Name: ${o.name}`,
    `Gemeinde: ${o.municipality ?? "unbekannt"}`,
    `Landkreis: ${o.district ?? "unbekannt"}`,
    `Art: ${o.kinds ?? "unbekannt"}`,
    "",
    "Die Webseite:",
    pageBlock(page),
    "",
    "Handelt die Webseite von GENAU DIESEM Ort in dieser Gemeinde — nicht von einem",
    "gleichnamigen Ort anderswo, nicht von einem Produkt, nicht von einem Film?",
    "",
    'Antworte als JSON: {"urteil":"gleich"|"anders"|"unklar","grund":"<kurz>"}',
    '"gleich" nur, wenn die Seite selbst diese Gemeinde oder diesen Landkreis nennt oder',
    'sonst eindeutig macht, dass es dieser Ort ist. Sonst "anders" oder "unklar".',
  ].join("\n");

  const raw = await generate(prompt, {
    cloudModel: JUDGE_MODEL,
    cloudOnly: true,
    system: JUDGE_SYSTEM,
    format: "json",
    maxTokens: 200,
  });
  return raw === null ? null : verdictIsSamePlace(raw);
}

/** Title and description first: they carry the identity, and the body is often a menu. */
function pageBlock(page: PageEvidence): string {
  return [
    `Titel: ${page.title}`,
    `Beschreibung: ${page.description || "(keine)"}`,
    page.localities.length ? `Ort laut Seitendaten: ${page.localities.join(", ")}` : null,
    `Seitentext: ${page.text}`,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

/**
 * Only the word "gleich" is a yes. A truncated answer, a fenced blob the unwrapper did not
 * catch, an unexpected key — every one of those is a refusal, because a rule that cannot
 * tell two cases apart declines both (ADR 0002), and here declining costs a photograph while
 * accepting costs a family a wasted afternoon.
 */
export function verdictIsSamePlace(raw: string): boolean {
  try {
    return (JSON.parse(raw) as { urteil?: unknown }).urteil === "gleich";
  } catch {
    return false;
  }
}
