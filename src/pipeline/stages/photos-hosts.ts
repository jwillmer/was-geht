import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { allHosts } from "../../core/hosts.ts";
import { finishRun, startRun } from "../run.ts";
import {
  commonsAttribution,
  commonsFilesFromTitles,
  THUMB_WIDTH,
  titleNamesPlace,
  type FileMeta,
} from "./photos.ts";

/**
 * One photograph per Veranstalter, for the Termine nobody photographed.
 *
 * 1 002 of 2 517 upcoming Termine reach no picture at all, and 63 hosts account for every one
 * of them. A Kinderflohmarkt in Walddorfhäslach has no photograph and never will — no
 * municipality licences a picture of its jumble sale — but the village itself is photographed,
 * and a picture of the village is an honest answer to "where am I driving". It is the fallback
 * the brief names in as many words: *if it is an event it also can be the picture of the
 * Veranstalter if nothing fitting can be found.*
 *
 * The picture ladder already reads `image.host_key`; before this stage exactly ONE row in the
 * whole table had one. Nothing downstream is missing — the table was simply empty.
 *
 * WHY COMMONS AND NOT THE HOST'S OWN SITE. The obvious channel is the Gemeinde homepage's
 * `og:image`, and it is already dead: findings.md records that **nine of eleven** og:images on
 * these sites are the template's own banner. Commons instead gives a licence and a named
 * author for every file, which means the result is publishable rather than borrowed — the only
 * pictures in this app that are.
 *
 * WHAT IT REFUSES, in the order the refusals run:
 *
 *   - anything that is not a photograph file extension;
 *   - crests, logos, maps, seals and site plans, which name the place perfectly and depict
 *     none of it — `Wappen Aidlingen.svg` passes every name gate ever written;
 *   - anything whose title carries a year before 1950. `Winnenden-1898.jpg` was the one
 *     visible dud in the ten-host probe: a real engraving of the real town, and not a picture
 *     of anywhere the family is going this Saturday;
 *   - anything whose title does not name the place, through `titleNamesPlace` — the same gate
 *     the geosearch stage learned the hard way;
 *   - and anything Commons will not give both a usable licence and a named author for,
 *     through the same `gateFileMeta` every other photo stage passes through. There is no
 *     softer version of it here.
 *
 * MEASURED BEFORE IT WAS WRITTEN, on the ten hosts with the most imageless Termine: **10 of 10**
 * came back with a licensable file whose title names the place, five or six usable candidates
 * each. Walddorfhäslach got a village view, Eningen its Rathaus, Schwieberdingen the
 * Schulhaus, Ludwigsburg the Schloss.
 *
 * ONE PICTURE PER HOST, NOT THREE. A host picture is a stand-in, not a gallery: it is the
 * least specific thing a card can show, and three of them would push a Termin's own photograph
 * — when one finally arrives — further down a list the family swipes.
 */

const API = "https://commons.wikimedia.org/w/api.php";
const SEARCH_RESULTS = 20;
/**
 * How many of the named candidates to ask Commons about. One batch, well under the 50 cap.
 *
 * Twenty was tried, on the theory that the subject demotion could push a host's only licensable
 * file past a window of eight. It cannot — the window is applied before the reordering, so every
 * candidate in it still reaches the licence gate. What twenty actually bought was more requests
 * per host, more 429s, and five hosts whose licence chunk went unanswered and were recorded as
 * having no licensable file. Coverage fell from 975 Termine to 940. Eight stands.
 */
const CANDIDATES = 8;
const POLITE_GAP_MS = 1100;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Files that name the place and are not photographs of it.
 *
 * A coat of arms is the municipality's own emblem and carries its name in the filename, so
 * every name gate in this repo passes it. So does a Lageplan, a Verkehrskarte and a Siegel.
 */
export const NOT_A_VIEW =
  /(wappen|coat[ _-]?of[ _-]?arms|logo|karte|\bmap\b|location|lageplan|siegel|flagge|flag[ _-]of|blason|stadtplan|schema|diagram|grafik)/i;

/**
 * Photograph file extensions, and the deliberate absence of PNG.
 *
 * SVG is obvious — a vector file of a place is a map. PNG is the one that had to be measured:
 * on Commons a `.png` of a German municipality is almost always a locator map or a 17th-century
 * Forstlagerbuch drawing, not a photograph. The dry run offered `Wiernsheim im Enzkreis.png`
 * (by Lencer, who draws Commons' locator maps) and `Ehningen, Andreas Kieser.png` (a 1680s
 * cartographer). Neither carries a year or the word "Karte", so no other refusal here catches
 * them, and both name the place perfectly.
 */
export const IS_A_PHOTO_FILE = /\.(jpe?g|webp)$/i;

/**
 * A year in the title that predates living memory of the place as it stands.
 *
 * 1950 is not a claim about photography; it is the line past which a picture stops answering
 * "what will we see when we get there". `Winnenden-1898.jpg` is a real depiction of the real
 * town and the wrong picture for a card about next Saturday.
 */
export function looksHistorical(title: string): boolean {
  for (const m of title.matchAll(/\b(1[5-9]\d{2})\b/g)) {
    if (Number(m[1]) < 1950) return true;
  }
  return false;
}

export type HostPhotoStats = {
  considered: number;
  alreadyHeld: number;
  stored: number;
  /** Commons returned hits, but none of them named the place. */
  noNamedFile: number;
  /** Files named the place; none carried both a usable licence and a named author. */
  noLicensableFile: number;
  /** Files refused because they publish a coordinate somewhere else entirely. */
  vetoedByDistance: number;
  /** Hosts where every file that named the place was somewhere else. */
  allTooFar: number;
  /** Hosts none of whose events carry a coordinate, so the veto could not run. */
  noHostCoordinate: number;
  /** Commons answered nothing at all for the name. */
  noHits: number;
  failed: number;
  /** Upcoming Termine that reach a picture only because of what this run stored. */
  termineCovered: number;
};

export const emptyHostPhotoStats = (): HostPhotoStats => ({
  considered: 0,
  alreadyHeld: 0,
  stored: 0,
  noNamedFile: 0,
  noLicensableFile: 0,
  vetoedByDistance: 0,
  allTooFar: 0,
  noHostCoordinate: 0,
  noHits: 0,
  failed: 0,
  termineCovered: 0,
});

export type HostPhotoOptions = {
  force?: boolean;
  limit?: number;
  /** Report what would be stored and write nothing. */
  dryRun?: boolean;
  onProgress?: (done: number, total: number, host: string) => void;
};

/** `File:Eningen unter Achalm, Rathaus.jpg` -> the URL the card will load. */
const fileUrl = (meta: FileMeta): string | null => meta.url ?? null;

/**
 * How far a file may sit from the Gemeinde and still be a picture of it.
 *
 * Generous on purpose: a village view is often photographed from the ridge above it, and the
 * host coordinate is a median of its Termine rather than a survey point. This is not a
 * precision instrument, it is a homonym veto — `BeurenOpfenbach.jpg` is a real photograph of a
 * real Beuren, 170 km away in Bavaria, and it passed every name gate in the repo.
 */
const GEO_LIMIT_KM = 25;

/**
 * Titles that are of the place but not a picture OF the place.
 *
 * A demotion, never a refusal — every one of these is a real, correctly located photograph, so
 * refusing it could cost a host its only picture. It just makes a poor card: the second dry run
 * offered Neckarwestheim its sewage works, Zwiefalten an EV charging post and Weissach a
 * memorial plaque, each because it happened to rank first. Anything else that names the place
 * goes in front; if nothing else does, the charging post is still an honest answer.
 */
const WEAK_SUBJECT =
  /(kl[äa]ranlage|ladestation|umspannwerk|trafo|wasserturm|hydrant|gedenktafel|gedenkstein|grabstein|grabmal|denkmal|kreuzstein|wegweiser|schild|briefkasten|bushaltestelle|verkehrszeichen|stolperstein)/i;

/** Titles that promise the wide view a card wants. Nothing more than a nudge to the front. */
const LOOKS_LIKE_A_VIEW =
  /(blick|ansicht|panorama|luftbild|ortskern|ortsmitte|dorfmitte|marktplatz|rathaus|skyline|von (nord|s[üu]d|ost|west))/i;

/**
 * Rank within a geographic group: a view first, an ordinary photograph next, a hydrant last.
 * Commons' own search rank breaks every tie, which is why the sort has to be stable.
 */
export const subjectRank = (title: string): number =>
  WEAK_SUBJECT.test(title) ? 2 : LOOKS_LIKE_A_VIEW.test(title) ? 0 : 1;

export const bySubject = (titles: readonly string[]): string[] =>
  [0, 1, 2].flatMap((r) => titles.filter((t) => subjectRank(t) === r));

const R_KM = 6371;
const rad = (d: number): number => (d * Math.PI) / 180;

export function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const dLat = rad(bLat - aLat);
  const dLon = rad(bLon - aLon);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.sqrt(h));
}

/**
 * The coordinate each of these files publishes, where it publishes one.
 *
 * `coprimary=all` and `colimit=max` are both load-bearing and both are in findings.md:
 * without the first, Commons answers only `{{Location}}` (where the photographer stood) and
 * omits `{{Object location}}` entirely; without the second it answers for the first ten files
 * and hands back a continuation token, so everything ranked eleventh looks like a file that
 * publishes no coordinate. A veto that silently stops running is worse than no veto.
 *
 * A file with no coordinate is NOT vetoed. Most Commons photographs carry none, and refusing
 * them would throw away the majority to catch the homonym.
 *
 * It THROWS when Commons does not answer, and that is the important part. Returning an empty map
 * would be indistinguishable from "no file publishes a coordinate", which switches off both the
 * veto and the nearby-first ordering — the only two things standing between this stage and
 * `BeurenOpfenbach.jpg`. One 429 would be enough to store a photograph of the wrong village and
 * report a clean run. ADR 0002: a rule that cannot tell two cases apart must decline both.
 */
async function coordsOf(
  db: Db,
  titles: readonly string[],
  force: boolean,
): Promise<Map<string, Array<{ lat: number; lon: number }>>> {
  const out = new Map<string, Array<{ lat: number; lon: number }>>();
  if (titles.length === 0) return out;

  const url =
    `${API}?action=query&prop=coordinates&coprimary=all&colimit=max`
    + `&titles=${encodeURIComponent(titles.join("|"))}&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`commons coordinates ${res.status}`);

  const parsed = JSON.parse(res.body) as {
    query?: {
      pages?: Array<{ title?: string; coordinates?: Array<{ lat?: number; lon?: number }> }>;
      normalized?: Array<{ from: string; to: string }>;
    };
  };
  // Commons answers keyed by page and rewrites titles it considers equivalent, so the asked
  // spelling is mapped back through `normalized` rather than matched by position.
  const backwards = new Map<string, string>();
  for (const n of parsed.query?.normalized ?? []) backwards.set(n.to, n.from);

  for (const page of parsed.query?.pages ?? []) {
    if (!page.title) continue;
    const asked = backwards.get(page.title) ?? page.title;
    // EVERY coordinate the file publishes, not the first one. `coprimary=all` is requested
    // precisely so that `{{Object location}}` arrives beside `{{Location}}`, and reading only
    // `[0]` throws that away again: a photograph of the village taken from the next hill
    // publishes the hill as the camera position and the village as the object, in an order
    // nobody promises. The caller vetoes only when they are ALL far away.
    for (const c of page.coordinates ?? []) {
      if (typeof c?.lat !== "number" || typeof c?.lon !== "number") continue;
      const seen = out.get(asked) ?? [];
      seen.push({ lat: c.lat, lon: c.lon });
      out.set(asked, seen);
    }
  }
  return out;
}

async function searchCommons(db: Db, name: string, force: boolean): Promise<string[]> {
  const url =
    `${API}?action=query&list=search&srsearch=${encodeURIComponent(name)}`
    + `&srnamespace=6&srlimit=${SEARCH_RESULTS}&srprop=&format=json&formatversion=2`;
  const res = await cachedFetch(db, url, { timeoutMs: 30_000, ...(force ? { force } : {}) });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`commons ${res.status}`);
  const parsed = JSON.parse(res.body) as { query?: { search?: Array<{ title?: string }> } };
  return (parsed.query?.search ?? [])
    .map((h) => h.title)
    .filter((t): t is string => typeof t === "string");
}

/**
 * The candidates worth asking Commons about, best first.
 *
 * Search rank is the only ordering evidence there is, so it is kept — the refusals thin the
 * list, they do not reorder it.
 */
/**
 * The subject gate has to be asked about the title WITHOUT the place name in it.
 *
 * `NOT_A_VIEW` matches `karte` as a bare substring, and **Ne-ckarte-nzlingen contains it**. Since
 * `titleNamesPlace` requires the title to carry the town's name, every file that could pass the
 * name gate was guaranteed to fail the subject gate: a total deadlock, and the only one of the 63
 * Gemeinde names that collides. `docs/pipeline.md` and `docs/findings.md` both recorded it as
 * "Commons has no file that names them", which was a statement about our own regex.
 *
 * Removing the place name first is the narrow fix. `Karte Gemeinde Lenningen` still says Karte
 * once Lenningen is gone, and `Wappen Aidlingen` still says Wappen — the words that make a title
 * a map or a crest are never the place name itself.
 */
const withoutPlaceName = (title: string, placeName: string): string =>
  title.replace(new RegExp(placeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");

export function candidatesFor(titles: readonly string[], placeName: string): string[] {
  return titles
    .filter((t) => IS_A_PHOTO_FILE.test(t))
    .filter((t) => !NOT_A_VIEW.test(withoutPlaceName(t, placeName)))
    .filter((t) => !looksHistorical(t))
    .filter((t) => titleNamesPlace(t, placeName))
    .slice(0, CANDIDATES);
}

export async function harvestHostPhotos(
  db: Db,
  opts: HostPhotoOptions = {},
): Promise<HostPhotoStats> {
  const runId = startRun(db, "photos-hosts");
  const stats = emptyHostPhotoStats();

  try {
    // Only the municipal hosts. A `museum:` host IS an outing and its Termine already reach
    // that outing's pictures through `outing_id`; giving it a second, weaker copy of the same
    // photograph under a different key would put the museum twice in one gallery.
    const gemeinden = allHosts().filter((h) => h.kind === "gemeinde");

    const held = new Set(
      (db.prepare("SELECT DISTINCT host_key FROM image WHERE host_key IS NOT NULL").all() as
        Array<{ host_key: string }>).map((r) => r.host_key),
    );

    const demand = new Map(
      (db.prepare(`
        SELECT e.host_key, COUNT(*) AS n FROM event e
         WHERE e.starts_at >= date('now') AND e.host_key IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM image i WHERE i.event_id = e.id
             OR (e.outing_id IS NOT NULL AND i.outing_id = e.outing_id)
             OR i.host_key = e.host_key)
         GROUP BY e.host_key`).all() as Array<{ host_key: string; n: number }>)
        .map((r) => [r.host_key, r.n] as const),
    );

    /**
     * Where each host is, taken from the middle of its own Termine.
     *
     * Our own data, not a lookup: every event carries a coordinate, and the median of a
     * Gemeinde's events is the Gemeinde to within a village's width. Good enough for a 25 km
     * homonym veto and it costs no request.
     */
    const where = new Map<string, { lat: number; lon: number }>();
    {
      const points = new Map<string, Array<{ lat: number; lon: number }>>();
      for (
        const r of db.prepare(`
          SELECT host_key, lat, lon
            FROM event
           WHERE host_key IS NOT NULL AND lat IS NOT NULL AND lon IS NOT NULL`)
          .all() as Array<{ host_key: string; lat: number; lon: number }>
      ) {
        const seen = points.get(r.host_key);
        if (seen) seen.push({ lat: r.lat, lon: r.lon });
        else points.set(r.host_key, [{ lat: r.lat, lon: r.lon }]);
      }
      // A median per axis, not a mean. One Termin geocoded to a coach trip's destination drags
      // an average far enough to veto the village's own photographs and admit the homonym's,
      // and a Gemeinde with five events is exactly the size where one outlier wins. The 25 km
      // limit was justified against the middle of a host's Termine; this is that middle.
      const mid = (xs: number[]): number => {
        const sorted = [...xs].sort((a, b) => a - b);
        const half = sorted.length >> 1;
        return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
      };
      for (const [host, ps] of points) {
        where.set(host, { lat: mid(ps.map((q) => q.lat)), lon: mid(ps.map((q) => q.lon)) });
      }
    }

    // Most Termine first, so a run cut short by `--limit` has done the most good it could.
    const work = gemeinden
      .filter((h) => demand.has(h.id))
      .sort((a, b) => (demand.get(b.id) ?? 0) - (demand.get(a.id) ?? 0));
    const todo = opts.limit ? work.slice(0, opts.limit) : work;

    const insert = db.prepare(
      `INSERT INTO image (host_key, tier, url, licence, attribution, author, source_url,
                          is_primary, rights, created_at)
       VALUES (?, 'wikimedia', ?, ?, ?, ?, ?, 0, 'free', ?)
       ON CONFLICT (host_key, source_url)
         WHERE host_key IS NOT NULL AND source_url IS NOT NULL
         DO NOTHING`,
    );

    let done = 0;
    for (const host of todo) {
      done += 1;
      opts.onProgress?.(done, todo.length, host.name);

      if (held.has(host.id) && !opts.force) {
        stats.alreadyHeld += 1;
        continue;
      }
      stats.considered += 1;

      let titles: string[];
      try {
        titles = await searchCommons(db, host.name, opts.force ?? false);
      } catch {
        stats.failed += 1;
        continue;
      }
      if (titles.length === 0) {
        stats.noHits += 1;
        continue;
      }

      const named = candidatesFor(titles, host.name);
      if (named.length === 0) {
        stats.noNamedFile += 1;
        continue;
      }

      // The homonym veto runs BEFORE the licence lookup: it is one request either way, and a
      // file of the wrong Beuren should not reach a gate that can only ask about copyright.
      const here = where.get(host.id);
      if (!here) {
        // No coordinate of our own means no veto and no ordering, so the pick would be
        // ungated while looking exactly like a gated one. Decline instead.
        stats.noHostCoordinate += 1;
        continue;
      }

      let candidates: string[];
      {
        let coords: Map<string, Array<{ lat: number; lon: number }>>;
        try {
          coords = await coordsOf(db, named, opts.force ?? false);
        } catch {
          // Commons did not answer. Leave the host for the next run rather than choose
          // without the veto — see coordsOf.
          stats.failed += 1;
          continue;
        }
        const nearestKm = (t: string): number | null => {
          const cs = coords.get(t);
          if (!cs || cs.length === 0) return null;
          return Math.min(...cs.map((c) => distanceKm(here.lat, here.lon, c.lat, c.lon)));
        };
        const kept = named.filter((t) => {
          const d = nearestKm(t);
          // No coordinate is not a refusal. Most Commons photographs publish none, and
          // vetoing them would throw away the majority to catch the homonym.
          return d === null || d <= GEO_LIMIT_KM;
        });
        stats.vetoedByDistance += named.length - kept.length;
        // A file that publishes a coordinate NEAR US outranks one that publishes none, and
        // search rank breaks the tie inside each group. This is the half of the veto that
        // catches `BeurenOpfenbach.jpg`: a photograph of a real Beuren 170 km away in Bavaria
        // that publishes no coordinate at all, so there is nothing to refuse it BY - only
        // something better to put in front of it.
        candidates = [
          ...bySubject(kept.filter((t) => coords.has(t))),
          ...bySubject(kept.filter((t) => !coords.has(t))),
        ];
      }
      if (candidates.length === 0) {
        // Files named the place and every one of them was somewhere else. That is a different
        // fact from "nothing named the place", and printing them under one heading hides which
        // of the two rules is doing the work.
        stats.allTooFar += 1;
        continue;
      }

      let metas: Awaited<ReturnType<typeof commonsFilesFromTitles>>;
      try {
        metas = await commonsFilesFromTitles(db, candidates, opts.force ?? false);
      } catch {
        stats.failed += 1;
        continue;
      }

      // Search rank decides, not licence quality: the best-matching file we may publish.
      const chosen = candidates
        .map((t) => [t, metas.get(t)] as const)
        .find(([, v]) => v?.ok === true);

      // `commonsFilesFromTitles` leaves a title ABSENT when its chunk went unanswered, and
      // says so in its own doc comment: absent is not a refusal. Booking that as
      // `noLicensableFile` would be this stage asserting something about Commons that Commons
      // never said — and findings.md records five hosts already written off that way.
      if (!chosen && candidates.some((t) => !metas.has(t))) {
        stats.failed += 1;
        continue;
      }

      if (!chosen) {
        stats.noLicensableFile += 1;
        continue;
      }

      const [title, lookup] = chosen as [string, { ok: true; meta: FileMeta }];
      const url = fileUrl(lookup.meta);
      if (!url) {
        stats.noLicensableFile += 1;
        continue;
      }

      stats.stored += 1;
      stats.termineCovered += demand.get(host.id) ?? 0;

      if (opts.dryRun) {
        console.log(
          `  ${String(demand.get(host.id)).padStart(4)} Termine  ${host.name.padEnd(26)} `
          + `${title.replace(/^File:/, "").slice(0, 54)}`,
        );
        console.log(`${" ".repeat(36)}${lookup.meta.licence} · ${lookup.meta.author}`);
        continue;
      }

      insert.run(
        host.id,
        url.replace(/\/(\d+)px-/, `/${THUMB_WIDTH}px-`),
        lookup.meta.licence,
        commonsAttribution(lookup.meta),
        lookup.meta.author,
        `https://commons.wikimedia.org/wiki/${encodeURIComponent(title)}`,
        nowIso(),
      );
      held.add(host.id);
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", { error: String(err), ...stats });
    throw err;
  }
}
