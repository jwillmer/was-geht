import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch, USER_AGENT } from "../../lib/http.ts";
import { normalizeName } from "../../lib/geo.ts";
import { ollamaAvailable } from "../../lib/ollama.ts";
import { addSourceRef } from "../poi-repo.ts";
import { finishRun, startRun } from "../run.ts";
import {
  commonsAttribution,
  commonsFilesFromTitles,
  commonsTitle,
  fileVarietyKey,
  hasDistinctiveWord,
  identifyingWords,
  MAX_IMAGES_PER_OUTING,
  MIN_IMAGES_PER_OUTING,
  titleNamesPlace,
  varietyKeysAlreadyHeld,
} from "./photos.ts";
import { compressExtract, usableExtract, WIKI_ATTRIBUTION, WIKI_LICENCE } from "./summarise.ts";

/**
 * German Wikipedia articles found by POSITION, for places whose OSM node never said there
 * was one.
 *
 * Every route Wikipedia currently reaches us by starts from an identifier somebody already
 * wrote down: a `wikipedia` tag on the OSM object, or a Wikidata item harvested with its
 * sitelink. Both are excellent when they exist and neither exists for the places this
 * project is actually for. So an article can be sitting a few metres from an outing, with a
 * full description and a freely licensed photograph, and nothing in the pipeline will ever
 * look at it.
 *
 * THE CASE THAT PROMPTED THIS. Outing 1939, "Wackersteinhöhle" at 48.4322396, 9.2181883:
 * no summary, no photograph, endorsement 1. German Wikipedia has "Wackerstein (Pfullingen)"
 * at 48.432174, 9.218318 — **eleven metres away** — with an extract and
 * `Naturdenkmal_Wackerstein.jpg` on Commons under a real licence. The OSM node carries
 * neither a `wikipedia` nor a `wikidata` tag, so we had no thread to pull. The MediaWiki API
 * has answered this exact question the whole time; nothing was asking it.
 *
 * PROXIMITY IS NOT IDENTITY, and this is the part that decides whether the stage is worth
 * having. Wikipedia's geosearch will return, for any point in this landscape, the article
 * about the village, the one about the valley, the one about the river and the one about the
 * Landkreis — all correctly geotagged, none of them about the cave. "Wackerstein
 * (Pfullingen)" at 11 m is a genuine match. "Pfullingen" at 300 m is the same municipality
 * and a completely different subject, and writing its article's opening paragraph onto the
 * cave's card would be a fabricated fact with a citation attached, which is worse than none.
 *
 * So there are two independent gates, and the reported rejection counts are the evidence
 * they are working:
 *
 *   1. NAME AGREEMENT, in both directions. `photos.ts` learned this the hard way and its
 *      rule — every word of the outing's name must appear in the candidate's — is the right
 *      instinct and, alone, the wrong shape here. It rejects "Wackerstein (Pfullingen)" for
 *      "Wackersteinhöhle", because German builds compounds: the ARTICLE names the rock and
 *      the OUTING names the cave in the rock, so the article's name is a prefix of ours
 *      rather than the reverse. Matching is therefore allowed either way round, and the
 *      settlement words are removed from both sides first, which is what stops the village
 *      article passing on the strength of the village's own name.
 *
 *   2. WHAT THE ARTICLE SAYS IT IS ABOUT. Read from the extract we are fetching anyway:
 *      an article opening "… ist eine Gemeinde im Landkreis Reutlingen" is about a
 *      municipality no matter how well its name matched, and the same goes for a river, a
 *      mountain range or a district. This catches the residue the name gate cannot, at no
 *      extra request.
 *
 * WHAT IT IS WORTH. Measured before this was written, on a sample of the lowest-endorsement
 * photo-less outings: about a quarter had an article within 400 m, and both of the ones that
 * did carried an image. A quarter, not a half — and better at the endorsed end. That is
 * still the only source of pictures in this project that is both free and properly licensed,
 * which `photos:web` is not.
 *
 * BEING A GOOD CITIZEN. The measurement run above was rate-limited (HTTP 429) at a 0.4 s
 * gap. Wikimedia's services are free and shared and they do not owe us a bulk crawl, so the
 * gap here is deliberately generous, every request identifies the application, and
 * everything goes through `cachedFetch` — which means a re-run costs only what failed and
 * the whole corpus is paid for once per month at most.
 */

const API = "https://de.wikipedia.org/w/api.php";

/**
 * A second and a half between REAL requests, and the reason it is not less.
 *
 * A 0.4 s gap earned an HTTP 429 within a couple of dozen requests. This is not a stage
 * anybody waits for — it runs in the background, it caches, and it re-runs for free — so
 * there is nothing at all to buy by pushing a shared service that has already said no once.
 *
 * The gap is taken AFTER a request and only when one was actually made, which is the shape
 * `photos:tags` already used. Sleeping in front of a cache hit is not politeness towards
 * anybody: nothing leaves the machine, and it cost the family a second per cached answer on
 * every re-run of a stage that is meant to re-run for free.
 */
const POLITE_GAP_MS = 1_500;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wikimedia asks that automated clients identify themselves. `USER_AGENT` already names the
 * application; the stage is appended so that if this ever becomes a nuisance, the request
 * log says which part of the pipeline to come and find.
 */
const WIKI_HEADERS = { "user-agent": `${USER_AGENT} wikipedia-geo` };

/**
 * How far an article may be and still be about this place.
 *
 * 400 m is the radius the exploratory run used and it is already generous: the outing's own
 * coordinate is a point on a cave mouth or a play area, and an article's coordinate is
 * wherever a Wikipedia editor dropped a pin on the same feature. Widening it does not find
 * more matching articles, it finds more villages — the name gate then refuses them, which
 * costs a request each and gains nothing.
 */
const SEARCH_RADIUS_M = 400;

/** More than five geotagged articles inside 400 m means a town centre, not a shortlist. */
const SEARCH_LIMIT = 5;

/**
 * How many articles one request may carry, and therefore how many outings are worked at a
 * time.
 *
 * Twenty is not a taste: `exlimit` refuses to return more than twenty extracts in one
 * response, and the extract is the second gate. The geosearch itself cannot be batched — it
 * asks about one coordinate — so an outing still costs one request there, and the article
 * behind the winning hit now costs a twentieth of one instead of a whole one.
 */
const ARTICLE_BATCH = 20;

/**
 * How many files of one article page we look at.
 *
 * `imlimit` is a cap on the whole REQUEST rather than on each page, which is the one thing
 * that makes this query awkward to batch — see `fetchArticles`. This constant is the per-PAGE
 * cap the stage has always applied, kept exactly where it was so that batching changes the
 * number of requests and not the list of files a card can be built from.
 */
const ARTICLE_IMAGE_LIMIT = 20;

/**
 * What an article says it is about, when what it is about is not a place you go.
 *
 * German Wikipedia opens with the subject's category — "Pfullingen ist eine Stadt im
 * Landkreis Reutlingen" — and that sentence is the second gate, the one that catches what the
 * name gate cannot: an outing called "Hallenbad Rommelshausen" sits inside Rommelshausen, so
 * the village's article passes on its name and is about somewhere the family cannot visit.
 * Rivers and valleys are refused for the same reason as municipalities: the article about the
 * Erms is a fine article and it is about thirty kilometres of water, not about the waterfall
 * they would be standing at.
 *
 * THE HARD PART IS THE SENTENCE THAT MENTIONS A VILLAGE WITHOUT BEING ABOUT ONE. Castles are
 * described by where they stand: "Die Burg Wildenau ist eine abgegangene Niederungsburg im
 * Ortsteil Ruebgarten der Gemeinde Pliezhausen" names two settlements in its first line and is
 * exactly the article we want. So the noun alone cannot decide it, and neither can distance —
 * "Ortsteil" is four words from "ist" in that sentence.
 *
 * What separates them is the PREPOSITION. When the settlement noun is what the subject IS, it
 * follows "ist" through nothing but articles, adjectives and the odd date. When the settlement
 * is merely where the subject STANDS, a preposition always intervenes — im, bei, an, in der
 * Gemarkung. So the gap is allowed to be several words long and is refused the moment it
 * contains one, which is what lets "ist seit dem 20. September 1975 ein Teilort der Gemeinde
 * Kernen" be recognised as a village while the Wildenau sentence is not.
 *
 * Measured against the live corpus this is the difference between refusing two wrong summaries
 * — outing 2980 "Hallenbad Rommelshausen" and 3221 "Minigolfplatz Gamerschwang", both of which
 * ended up describing the village instead — and refusing a hundred correct castle articles.
 */
const SETTLEMENT_OR_REGION =
  /^(gemeinde|stadt|kreisstadt|ortsteil|stadtteil|teilort|stadtbezirk|stadtviertel|dorf|weiler|wohnplatz|gemeindeteil|ortschaft|ortsgemeinde|verbandsgemeinde|landkreis|kreis|regierungsbezirk|region|landschaft|naturraum|gebirge|mittelgebirge|fluss|nebenfluss|bach|strom|talschaft|verwaltungsgemeinschaft)$/;

/** A preposition between "ist" and the noun means the noun is the LOCATION, not the subject. */
const LOCATIVE = new Set([
  "im", "in", "am", "an", "auf", "bei", "beim", "nahe", "ueber", "unter", "zwischen", "vor",
  "hinter", "neben", "oberhalb", "unterhalb", "noerdlich", "suedlich", "oestlich", "westlich",
  "nordwestlich", "nordoestlich", "suedwestlich", "suedoestlich", "gegenueber", "zu", "zur",
  "zum", "von", "vom", "aus", "gemarkung", "naehe",
]);

/** How many words of determiner, adjective and date may stand between "ist" and the noun. */
const SUBJECT_GAP_WORDS = 8;

export function describesASettlement(extractHead: string): boolean {
  // The caller normalises; doing it here too costs nothing and makes the function testable
  // with the raw sentence a person would paste in.
  const words = normalizeName(extractHead).split(" ").filter(Boolean);

  for (let i = 0; i < words.length; i++) {
    if (words[i] !== "ist" && words[i] !== "war" && words[i] !== "sind") continue;
    for (let j = i + 1; j <= Math.min(i + 1 + SUBJECT_GAP_WORDS, words.length - 1); j++) {
      const w = words[j]!;
      if (LOCATIVE.has(w)) break;          // a location follows, not a category
      if (SETTLEMENT_OR_REGION.test(w)) return true;
    }
  }
  return false;
}

export type WikiGeoStats = {
  considered: number;
  /** Nothing geotagged within the radius at all. */
  noArticle: number;
  /** Articles were nearby; none of them named the place. */
  rejectedName: number;
  /** A name matched, but the article turned out to be about the town, the river, the valley. */
  rejectedSubject: number;
  /** The article was accepted as genuinely about this outing. */
  accepted: number;
  summaries: number;
  compressedLocally: number;
  /** Accepted, but the outing already had a summary we must not overwrite. */
  summaryAlreadyThere: number;
  photos: number;
  photoNoImage: number;
  /** A file on the page whose own name says it is of something else. */
  photoRejectedName: number;
  photoNotCommons: number;
  photoRejectedLicence: number;
  photoRejectedAttribution: number;
  failed: number;
};

type GeoHit = { pageid: number; ns: number; title: string; dist: number };

export type Article = {
  pageid: number;
  title: string;
  extract: string | null;
  /** Commons file titles from this page, the lead image first when there is one. */
  files: string[];
  /**
   * Whether `files[0]` really is the lead image.
   *
   * It is not always: an article may have no `pageimage` at all, and one whose lead is
   * hosted on de.wikipedia rather than Commons is refused by `commonsTitle`. In both cases
   * the first entry is simply whatever `prop=images` listed first alphabetically, which
   * carries no editorial meaning whatsoever and must face the name gate like the rest.
   */
  hasLead: boolean;
  disambiguation: boolean;
};

/**
 * Files on an article page that are not photographs of the place.
 *
 * A German Wikipedia article carries more than its pictures: a coat of arms, a locator map,
 * an elevation profile, the Commons and Wikidata link icons in the footer. Every one of them
 * is correctly on a page about this place and none of them is a picture of it, so they are
 * refused by name before a licence is even looked up. SVG goes as a class — a photograph is
 * never a vector — and so does anything the file name marks as cartography or heraldry.
 */
export const NOT_A_PHOTOGRAPH =
  /\.svg$|wappen|coat[ _]of[ _]arms|karte|\bmap\b|locator|position|lageplan|\blogo\b|icon|symbol|flagge|\bflag\b|schema|diagramm|grafik|höhenprofil|hoehenprofil|blason|piktogramm|commons-logo|wiktionary|disambig/i;

/**
 * Which files on an accepted article may go onto the card, in the order they should be tried.
 *
 * The lead image is exempt from the name gate and nothing else is. An editor chose the lead
 * to represent an article we have already established is about this place, and its filename
 * frequently describes the subject differently from the article title — "Naturdenkmal
 * Wackerstein.jpg" on "Wackerstein (Pfullingen)". Every OTHER file on the page has to name
 * the article's subject in its own filename, because an article carries pictures of its
 * neighbours too: the Nebelhöhle page holds "Nebelloch.jpg", a different cave a kilometre
 * away that would otherwise have gone onto the card as though it were this one.
 *
 * The exemption applies only when there IS a lead, which is what `hasLead` is for. An article
 * with no `pageimage`, or whose lead is hosted on de.wikipedia rather than Commons, has
 * nothing in position zero but whatever `prop=images` listed first alphabetically — and
 * exempting that is exempting a coat of arms chosen by the alphabet. This lived here as a
 * bare `i > 0` for one live run; it is a function now so the distinction can be tested.
 */
export function articlePhotoTitles(
  article: Pick<Article, "title" | "files" | "hasLead">,
): { titles: string[]; rejectedByName: number } {
  const bareTitle = article.title.replace(/\s*\([^)]*\)\s*$/, "");
  const titles: string[] = [];
  let rejectedByName = 0;

  for (const [i, fileTitle] of article.files.entries()) {
    if (NOT_A_PHOTOGRAPH.test(fileTitle)) continue;
    const exempt = article.hasLead && i === 0;
    if (!exempt && !titleNamesPlace(fileTitle, bareTitle)) {
      rejectedByName++;
      continue;
    }
    titles.push(fileTitle);
  }

  return { titles, rejectedByName };
}

export async function harvestWikipediaNearby(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number; radiusM?: number } = {},
): Promise<WikiGeoStats> {
  const stats: WikiGeoStats = {
    considered: 0,
    noArticle: 0,
    rejectedName: 0,
    rejectedSubject: 0,
    accepted: 0,
    summaries: 0,
    compressedLocally: 0,
    summaryAlreadyThere: 0,
    photos: 0,
    photoNoImage: 0,
    photoRejectedName: 0,
    photoNotCommons: 0,
    photoRejectedLicence: 0,
    photoRejectedAttribution: 0,
    failed: 0,
  };

  const runId = startRun(db, "wikipedia-geo");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const radius = opts.radiusM ?? SEARCH_RADIUS_M;
  const force = opts.force ?? false;
  const canCompress = await ollamaAvailable();

  try {
    // Outings missing at least one of the two things an article can supply. An outing that
    // has both is not asked about — there is nothing this stage could add and the request
    // would be spent finding that out.
    //
    // Ordered by endorsement DESCENDING, which is the opposite of the Commons stage and
    // deliberate for the opposite reason. `photos` works up from zero because coverage there
    // is already 97% at the top. Here the WHERE clause has already removed everything that
    // has both a summary and a picture — which is most of the endorsed end — so what is left
    // at the top of this ordering is the narrow band of places with SOME independent
    // evidence and still a blank card. That is where an article is most likely to exist, so
    // a run cut short by `--limit` spends its budget where the odds are best.
    const rows = db
      .prepare(
        `SELECT o.id, o.name, o.lat, o.lon, o.municipality, o.district, o.summary,
                o.field_layers,
                (SELECT count(*) FROM image i
                  WHERE i.outing_id = o.id AND i.rights = 'free') AS free_images
           FROM outing o
          WHERE o.status = 'published'
            AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?
            ${opts.force ? "" : `AND (o.summary IS NULL
                                      OR (SELECT count(*) FROM image i
                                           WHERE i.outing_id = o.id
                                             AND i.rights = 'free') < ${MIN_IMAGES_PER_OUTING})`}
          ORDER BY o.endorsement DESC, o.drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(maxDrive) as Array<{
      id: number;
      name: string;
      lat: number;
      lon: number;
      municipality: string | null;
      district: string | null;
      summary: string | null;
      field_layers: string;
      free_images: number;
    }>;

    stats.considered = rows.length;

    // Outings are worked twenty at a time, and the chunk exists for exactly one reason: the
    // geosearch has to be asked per coordinate and cannot be batched, but the ARTICLE behind
    // each winning hit can be, twenty page ids to a request where it used to be one apiece.
    //
    // What an outing does is decided entirely by its own geosearch, its own article and its
    // own rows in `image` — no outing here reads or writes anything another one touches — so
    // grouping them changes when the requests leave and nothing about what they decide. The
    // order outings are visited in, and therefore the order they are written and printed in,
    // is the query's order exactly as before.
    for (let i = 0; i < rows.length; i += ARTICLE_BATCH) {
      // Gate one, for the whole chunk: nothing here needs an article.
      const shortlist: Array<{ o: (typeof rows)[number]; hit: GeoHit }> = [];
      for (const o of rows.slice(i, i + ARTICLE_BATCH)) {
        let hits: GeoHit[];
        try {
          hits = await geosearch(db, o.lat, o.lon, radius, force);
        } catch {
          stats.failed++;
          continue;
        }
        if (hits.length === 0) {
          stats.noArticle++;
          continue;
        }

        // Closest first, so that among several articles that all name the place —
        // "Wackerstein" and "Wackersteinhöhle" would both pass — the nearest wins.
        const named = hits
          .filter((h) => h.ns === 0)
          .filter((h) => articleNamesPlace(h.title, o.name, o))
          .sort((a, b) => a.dist - b.dist);
        if (named.length === 0) {
          stats.rejectedName++;
          continue;
        }
        shortlist.push({ o, hit: named[0]! });
      }

      // Every article the chunk needs, in one request.
      const articles = await fetchArticles(
        db,
        shortlist.map((s) => s.hit.pageid),
        force,
      );

      for (const { o, hit } of shortlist) {
        // Absent from the map is "the request never came back", which is what the per-article
        // fetch threw for and what `failed` has always counted. `null` is Wikipedia answering
        // that there is no readable article there, which is a refusal and stays one.
        const article = articles.get(hit.pageid);
        if (article === undefined) {
          stats.failed++;
          continue;
        }
        // `usableExtract` sits beside the empty check because it means the same thing here:
        // Wikipedia has told us nothing about what this article is about. An article whose
        // lead is only its Wikidata link cannot face gate two below — `describesASettlement`
        // reads "Wikidata: Unterhausen (Q47525111)" as a place, so the VILLAGE's article
        // passes on the strength of the name gate alone, which is exactly the false positive
        // gate two exists to catch. Refused whole, so no photograph comes off it either.
        if (!article || article.disambiguation || !usableExtract(article.extract)) {
          stats.rejectedSubject++;
          continue;
        }
        const extract = article.extract!;

        // Gate two: the article's own first sentence, which is where German Wikipedia says
        // what kind of thing it is describing.
        if (describesASettlement(extract.slice(0, 300))) {
          stats.rejectedSubject++;
          continue;
        }

        stats.accepted++;
        const articleUrl = `https://de.wikipedia.org/wiki/${encodeURIComponent(
          article.title.replace(/ /g, "_"),
        )}`;

        // --- the summary ---
        const humanSummary = hasHumanField(o.field_layers, "summary");
        let summary: string | null = null;
        if (o.summary || humanSummary) {
          stats.summaryAlreadyThere++;
        } else {
          const { text, compressed } = await compressExtract(extract, canCompress);
          summary = text;
          if (compressed) stats.compressedLocally++;
        }

        // --- the photographs ---
        //
        // An article usually carries more than its lead image, and everything on a page that
        // has already passed both name gates is about this place — which makes it the safest
        // second and third picture in the whole project, safer than anything found by
        // coordinate alone. What it is NOT is automatically a photograph: the same page holds
        // the coat of arms, the locator map and the footer icons, so the file names are
        // filtered before anything is fetched, and every survivor goes through exactly the
        // Commons licence-and-author gate the `photos` stage uses.
        const taken = varietyKeysAlreadyHeld(db, o.id);
        const wanted = Math.max(0, MAX_IMAGES_PER_OUTING - o.free_images);
        const photos: Array<{
          url: string;
          width: number;
          height: number;
          licence: string;
          author: string;
          attribution: string;
          sourceUrl: string;
        }> = [];

        if (wanted === 0) {
          // Nothing to do here; the summary above may still have been the point of the visit.
        } else if (article.files.length === 0) {
          stats.photoNoImage++;
        } else {
          const candidates = articlePhotoTitles(article);
          stats.photoRejectedName += candidates.rejectedByName;

          // One request for the whole page's surviving files, where it used to be one per
          // file. The gate is `commonsFilesFromTitles`, which is the same gate the tag and
          // geosearch stages pass through; batching moves nothing but the round trips.
          const lookups = await commonsFilesFromTitles(db, candidates.titles, force);

          for (const fileTitle of candidates.titles) {
            if (photos.length >= wanted) break;

            // A title the batch did not answer for is treated exactly as a failed per-file
            // request was: refused, and counted under `photoNotCommons`. Declining a file we
            // could not check is the cheap direction to be wrong in.
            const lookup = lookups.get(fileTitle) ?? ({ ok: false, reason: "missing" } as const);
            if (!lookup.ok) {
              if (lookup.reason === "licence") stats.photoRejectedLicence++;
              else if (lookup.reason === "author") stats.photoRejectedAttribution++;
              else stats.photoNotCommons++;
              continue;
            }

            const key = fileVarietyKey(fileTitle, lookup.meta.author);
            if (taken.has(key)) continue;
            taken.add(key);

            photos.push({
              url: lookup.meta.url,
              width: lookup.meta.width,
              height: lookup.meta.height,
              licence: lookup.meta.licence!,
              author: lookup.meta.author!,
              attribution: commonsAttribution(lookup.meta),
              sourceUrl: lookup.meta.descriptionUrl,
            });
          }
        }

        const now = nowIso();
        tx(db, () => {
          if (summary !== null) {
            db.prepare(
              `UPDATE outing
                  SET summary = ?,
                      field_layers = json_set(field_layers, '$.summary', 'harvested'),
                      updated_at = ?
                WHERE id = ?`,
            ).run(summary, now, o.id);
          }

          for (const photo of photos) {
            db.prepare(
              `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                                  author, source_url, distance_m, is_primary, rights, created_at)
               SELECT ?, 'wikimedia', ?, ?, ?, ?, ?, ?, ?, ?, 0, 'free', ?
                WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
            ).run(
              o.id,
              photo.url,
              photo.width,
              photo.height,
              photo.licence,
              photo.attribution,
              photo.author,
              photo.sourceUrl,
              Math.round(hit.dist),
              now,
              o.id,
              photo.url,
            );
          }

          // Recorded whether or not either field moved. The article existing and being about
          // this place is itself evidence — it is the +4 in `endorse` — and it stays true even
          // for an outing that already had both a summary and a picture.
          addSourceRef(db, {
            subjectKind: "outing",
            subjectId: o.id,
            sourceKind: "wikipedia",
            externalId: article.title,
            url: articleUrl,
            title: article.title,
            licence: WIKI_LICENCE,
            attribution: WIKI_ATTRIBUTION,
          });
        });

        if (summary !== null) stats.summaries++;
        stats.photos += photos.length;

        process.stdout.write(
          `  ${String(o.id).padStart(5)}  ${o.name.slice(0, 30).padEnd(30)} ` +
            `${String(Math.round(hit.dist)).padStart(4)} m  ${article.title.slice(0, 34)}` +
            `${summary !== null ? "  +text" : ""}` +
            `${photos.length > 0 ? `  +${photos.length} foto` : ""}\n`,
        );
      }
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Does this article title name THIS place?
 *
 * The rule is deliberately two-directional, which is the one thing that separates it from
 * `titleNamesPlace` in photos.ts. That gate asks whether a Commons FILENAME contains every
 * word of the outing's name, and it is right to, because an uploader describing a castle
 * writes the castle's full name. A Wikipedia article title is not a description — it is the
 * subject's own name, chosen to be as short as ambiguity allows — and German compounds mean
 * the short name is very often a PREFIX of ours:
 *
 *   "Wackerstein (Pfullingen)"   vs  "Wackersteinhöhle"    accepted, and correct
 *   "Uracher Wasserfall"          vs  "Uracher Wasserfall"  accepted
 *   "Pfullingen"                  vs  "Wackersteinhöhle"    refused, no shared word
 *   "Pfullingen"                  vs  "Schloss Pfullingen"  refused — see below
 *
 * That last one is why the municipality and district are stripped from both sides before
 * anything is compared. Without it, the article about the village passes on the strength of
 * the village's name appearing in the outing's name, which is exactly the false positive
 * that makes a "nearby article" feature worse than useless. The names come from `geocode`;
 * where it has not run they are null, the strip does nothing, and gate two — the article's
 * own first sentence — is what catches the settlement instead.
 *
 * A parenthesised disambiguator is removed rather than matched: "(Pfullingen)" in an article
 * title is Wikipedia saying WHICH Wackerstein, not part of what the rock is called.
 */
export function articleNamesPlace(
  articleTitle: string,
  outingName: string,
  place: { municipality?: string | null; district?: string | null } = {},
): boolean {
  // A list article is about a category and never about one place, whatever it is called.
  if (/^liste\b/i.test(articleTitle.trim())) return false;

  const bare = articleTitle.replace(/\s*\([^)]*\)\s*$/, "");

  const settlement = new Set(
    [place.municipality, place.district]
      .filter((s): s is string => Boolean(s))
      .flatMap((s) => identifyingWords(s)),
  );
  const drop = (words: string[]): string[] => words.filter((w) => !settlement.has(w));

  const articleWords = drop(identifyingWords(bare));
  const outingWords = drop(identifyingWords(outingName));
  if (articleWords.length === 0 || outingWords.length === 0) return false;

  const articleText = normalizeName(bare);
  const outingText = normalizeName(outingName);

  // Forward: the article names everything we call the place ("Uracher Wasserfall").
  if (outingWords.every((w) => articleText.includes(w)) && hasDistinctiveWord(outingWords)) {
    return true;
  }
  // Backward: we call the place everything the article names it, plus more
  // ("Wackerstein" inside "Wackersteinhöhle").
  if (articleWords.every((w) => outingText.includes(w)) && hasDistinctiveWord(articleWords)) {
    return true;
  }
  return false;
}

/** Whether the family has answered this field by hand, in which case nothing may touch it. */
function hasHumanField(fieldLayers: string, field: string): boolean {
  try {
    return (JSON.parse(fieldLayers) as Record<string, string>)[field] === "human";
  } catch {
    // An unparseable layer map is treated as "nothing is human" everywhere else in the
    // pipeline; being inconsistent about it here would be worse than the risk.
    return false;
  }
}

async function geosearch(
  db: Db,
  lat: number,
  lon: number,
  radiusM: number,
  force: boolean,
): Promise<GeoHit[]> {
  const url =
    `${API}?action=query&list=geosearch&gscoord=${lat}%7C${lon}` +
    `&gsradius=${radiusM}&gslimit=${SEARCH_LIMIT}&gsnamespace=0` +
    `&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, {
    timeoutMs: 30_000,
    headers: WIKI_HEADERS,
    ...(force ? { force } : {}),
  });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`wikipedia ${res.status}`);
  const parsed = JSON.parse(res.body) as { query?: { geosearch?: GeoHit[] } };
  return parsed.query?.geosearch ?? [];
}

/**
 * The query behind one or many articles: the opening paragraph, the lead image, the page's
 * files and whether it is a disambiguation page.
 *
 * `exintro=1&explaintext=1` is the same paragraph the REST summary endpoint returns and the
 * same one `summarise` already stores, so an outing cannot end up with two differently
 * worded descriptions depending on which route found the article. `piprop=original` gives
 * the file on Commons rather than a rendered thumbnail, because the filename is what the
 * licence lookup needs; the URL actually stored comes back from Commons at card width.
 *
 * THE ONE-PAGE FORM IS REPRODUCED BYTE FOR BYTE, and deliberately. It is the shape this
 * stage used for its whole first year, four hundred cached bodies are keyed by it, and it is
 * what the batch falls back to when a batch cannot be trusted. `exlimit` and `pilimit` both
 * default to one, so a single-page query needs neither, and `imlimit` is already a per-page
 * cap when there is only one page.
 *
 * THE MANY-PAGE FORM HAS TO RAISE THREE LIMITS AND THEY ARE NOT THE SAME KIND OF LIMIT.
 * `exlimit` and `pilimit` count PAGES, so asking for exactly as many as the batch holds
 * cannot truncate anything. `imlimit` counts IMAGES ACROSS THE WHOLE REQUEST — twenty pages
 * of twenty files would silently give twenty files in total, quietly emptying nineteen
 * articles — so it is raised to the maximum and the caller checks whether it was reached.
 */
const articleQueryUrl = (pageids: number[]): string => {
  const base =
    `${API}?action=query&pageids=${pageids.join("%7C")}` +
    `&prop=extracts%7Cpageimages%7Cimages%7Cpageprops&ppprop=disambiguation` +
    `&piprop=original&exintro=1&explaintext=1`;
  const limits =
    pageids.length === 1
      ? `&imlimit=${ARTICLE_IMAGE_LIMIT}`
      : `&exlimit=${pageids.length}&pilimit=${pageids.length}&imlimit=max`;
  return `${base}${limits}&format=json&formatversion=2`;
};

/**
 * Up to twenty articles in one request, keyed by page id.
 *
 * A page id absent from the returned map was NOT answered for — the request failed, or came
 * back short. That is deliberately different from a page id mapped to `null`, which is
 * Wikipedia answering that there is no such article or none we can read; the caller counts
 * the first as a failure and the second as a refusal, exactly as it did when this was one
 * request per article. A dead request must not turn its other nineteen articles into
 * refusals, and a missing article must not be reported as a failure.
 *
 * THE `imlimit` FALLBACK. Because `imlimit` caps images per REQUEST, a batch whose pages
 * carry more files between them than the cap can serve comes back truncated, and a truncated
 * page looks exactly like an article with fewer pictures — which would silently cost a card
 * its photograph. The API says so in `continue`, and when it does the whole chunk is asked
 * again one page at a time, where the cap is per page by construction. Measured on twenty
 * live articles this has 124 files against a cap of 500, so the fallback is a guard rather
 * than a code path anyone should expect to see.
 */
async function fetchArticles(
  db: Db,
  pageids: number[],
  force: boolean,
): Promise<Map<number, Article | null>> {
  const out = new Map<number, Article | null>();

  /** One request, read. `null` is "no answer arrived", never "the answer was no". */
  const ask = async (ids: number[]): Promise<ArticleAnswer | null> => {
    try {
      const res = await cachedFetch(db, articleQueryUrl(ids), {
        timeoutMs: 30_000,
        headers: WIKI_HEADERS,
        ...(force ? { force } : {}),
      });
      if (!res.cached) await sleep(POLITE_GAP_MS);
      if (res.status !== 200) return null;
      return readArticleResponse(JSON.parse(res.body) as ArticleResponse);
    } catch {
      return null;
    }
  };

  /**
   * Fold one response into the map.
   *
   * Three outcomes, and keeping them apart is the whole reason this is not a one-liner. A
   * page the response carried and we could read is the article. A page id the response
   * ACCOUNTED FOR and we could not read — an id MediaWiki reports as bad, an entry with no
   * title — is `null`, which is Wikipedia saying there is nothing there; the caller refuses
   * the outing and says why. A page id the response never mentions at all is left OUT, so it
   * reads as a request that did not come back rather than as an article that does not exist.
   */
  const absorb = (ids: number[], answer: ArticleAnswer): void => {
    for (const id of ids) {
      const article = answer.byId.get(id);
      if (article) out.set(id, article);
      else if (answer.accountedFor.has(id)) out.set(id, null);
    }
  };

  // Two outings a few hundred metres apart routinely win the same article, and asking for it
  // twice in one query would spend a slot on an answer already in hand.
  const unique = [...new Set(pageids)];

  for (let i = 0; i < unique.length; i += ARTICLE_BATCH) {
    const chunk = unique.slice(i, i + ARTICLE_BATCH);
    const answer = await ask(chunk);
    if (!answer) continue;

    // Truncated: `imlimit` ran out part-way through the batch, so some page's file list is
    // short and nothing in the response says which. Ask again one page at a time, where the
    // cap is per page by construction, rather than build a card on a list that may be a lie.
    if (answer.truncated && chunk.length > 1) {
      for (const id of chunk) {
        const one = await ask([id]);
        if (one) absorb([id], one);
      }
      continue;
    }

    absorb(chunk, answer);
  }

  return out;
}

type ArticlePageJson = {
  pageid?: number;
  title?: string;
  missing?: boolean;
  extract?: string;
  original?: { source?: string };
  images?: Array<{ title?: string }>;
  pageprops?: Record<string, unknown>;
};

type ArticleResponse = {
  continue?: { imcontinue?: string };
  query?: { pages?: ArticlePageJson[]; badpageids?: number[] };
};

type ArticleAnswer = {
  byId: Map<number, Article>;
  /** Page ids the response said something about, readable or not. */
  accountedFor: Set<number>;
  truncated: boolean;
};

function readArticleResponse(parsed: ArticleResponse): ArticleAnswer {
  const byId = new Map<number, Article>();
  const accountedFor = new Set<number>(parsed.query?.badpageids ?? []);
  for (const page of parsed.query?.pages ?? []) {
    if (typeof page.pageid === "number") accountedFor.add(page.pageid);
    const article = articleFromPage(page);
    if (article) byId.set(article.pageid, article);
  }
  return { byId, accountedFor, truncated: parsed.continue?.imcontinue !== undefined };
}

/**
 * The articles hiding in one `action=query&pageids=` response body.
 *
 * Split out of `fetchArticles` so it can be run over `fetch_cache` without a network call and
 * without a second copy of any of this. `photos:repair-wiki` audits what the stage stored by
 * replaying exactly this parser and exactly `articlePhotoTitles` against the cached bodies
 * the stage itself received — which is the only way an audit can be trusted to agree with the
 * thing it audits. The alternative, reconstructing the file list in the repair, is how
 * `NOT_A_PHOTOGRAPH` came to have three dead alternatives in the first place.
 *
 * A body may now carry twenty articles rather than one, which is why the repair reads all of
 * them and `parseArticle` picks one by ID rather than by position. Position was never a
 * promise the API made: `pages` comes back in whatever order MediaWiki finds convenient, and
 * reading position zero out of a batched body would attribute one article's photographs to
 * another outing.
 */
export function parseArticles(body: string): Article[] {
  const parsed = JSON.parse(body) as ArticleResponse;
  const out: Article[] = [];
  for (const page of parsed.query?.pages ?? []) {
    const article = articleFromPage(page);
    if (article) out.push(article);
  }
  return out;
}

/** One article out of a response body, by the page id it was asked for. */
export function parseArticle(body: string, pageid: number): Article | null {
  return parseArticles(body).find((a) => a.pageid === pageid) ?? null;
}

function articleFromPage(page: ArticlePageJson): Article | null {
  if (page.missing || !page.title || typeof page.pageid !== "number") return null;

  // The lead image first, because it is the one an editor chose to represent the article.
  // The rest arrive from `prop=images` in alphabetical order rather than page order, which
  // is why each of them has to earn its place on its own filename rather than on its
  // position; the lead is the only one whose position means anything.
  //
  // German Wikipedia answers in its OWN file namespace — "Datei:Nebelhoehle 2006.jpg" — and
  // commonswiki does not recognise that prefix: it reports the title missing, which reads
  // exactly like a file that is hosted locally and cannot be licensed. Every article image
  // in the first live run was discarded for that reason, thirty-nine of them, and the run
  // reported it as a clean result. The prefix is normalised here, once.
  const files: string[] = [];
  const seen = new Set<string>();
  const push = (title: string | null): void => {
    if (!title) return;
    const normalised = title.replace(/^\s*(Datei|File|Image|Bild)\s*:\s*/i, "File:");
    const key = normalised.replace(/_/g, " ").toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    files.push(normalised);
  };
  push(page.original?.source ? commonsTitle(page.original.source) : null);
  // Read the flag HERE, before the ordinary page files arrive: after the loop below there is
  // no way left to tell an editor's lead image from the alphabetically first icon on the page.
  const hasLead = files.length > 0;
  // The per-page cap is applied HERE and not only by `imlimit`, because `imlimit` is a cap on
  // the whole request: a batched body carries as many files as twenty pages between them can
  // muster, and without this the later files of a long article would reach the name gate
  // where the one-page-at-a-time version never showed them to it. Twenty raw entries, before
  // the normalisation and de-duplication below, which is the order `imlimit=20` applied them.
  for (const img of (page.images ?? []).slice(0, ARTICLE_IMAGE_LIMIT)) push(img.title ?? null);

  const extract = page.extract?.trim();
  return {
    pageid: page.pageid,
    title: page.title,
    extract: extract && extract.length > 30 ? extract : null,
    files,
    hasLead,
    disambiguation: page.pageprops !== undefined && "disambiguation" in page.pageprops,
  };
}
