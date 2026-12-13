import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { haversineM } from "../../lib/geo.ts";
import { cachedFetch } from "../../lib/http.ts";
import { addSourceRef } from "../poi-repo.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * What is at the foot of a lookout tower, from the club that owns the towers.
 *
 * The Schwäbischer Albverein publishes one page per Aussichtsturm, and those pages carry the
 * best structured facts of any source tried for this project: height, build year, opening
 * hours, the nearest parking and how far it is, and — the part that matters for a one-, a
 * three- and a six-year-old — whether there is a Kinderspielplatz, a Feuerstelle and a Kiosk
 * at the tower. Nothing in OpenStreetMap says any of that for these towers.
 *
 * Matched BY COORDINATE, not by name, for the same reason as `denkmal.ts`: the pages give
 * GPS to five decimal places and a name match on German compounds is what has gone wrong
 * every other time. See `MATCH_RADIUS_M` for the measurement.
 *
 * Two things are deliberately NOT taken from these pages:
 *
 *  - **No photographs.** The pages carry no licence statement, so a picture from one could
 *    only ever be stored `rights = 'unverified'`, and `photos:web` is the stage that owns
 *    that tier.
 *  - **No prose.** Same reason. What is copied is FACTS — a playground exists, the parking
 *    is 500 m away — which are assertions with a named source and exactly what ADR 0002
 *    calls an asserted fact. The sentence that asserted each one is stored as evidence so
 *    the claim can be checked, not so it can be displayed.
 */

export const ALBVEREIN_ATTRIBUTION = "Schwäbischer Albverein";
export const ALBVEREIN_SOURCE_KIND = "albverein-turm";

const INDEX_URL = "https://tuerme-wanderheime.albverein.net/aussichtstuerme/";

/**
 * A browser User-Agent, because the site is a WordPress install rather than an API.
 *
 * Its robots.txt allows `/aussichtstuerme/` for `*` and names four crawlers it does not
 * want, none of which is us; the two it gives a crawl-delay get 2 s and this stage waits
 * longer than that between requests.
 */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/131.0.0.0 Safari/537.36";

/**
 * How close the club's GPS must be to our outing.
 *
 * Measured over all 27 towers against the whole corpus: 25 matched, every one of them within
 * 284 m and 22 of those within 105 m. The two that did not match are towers we simply have
 * no outing for, and their nearest outing is 6 955 m and 11 660 m away. There is no
 * ambiguous middle at all — the gap between the widest true match and the nearest false one
 * is a factor of 24 — so this radius is read off the data rather than chosen.
 */
const MATCH_RADIUS_M = 300;

/**
 * What a sentence has to say for the fact to be taken, keyed by the tag it asserts.
 *
 * `Gasthaus` and `Gasthof` are deliberately absent. On these pages they name the pub in the
 * village where the tower key is kept, or a hostelry in a story about 1901 — not somewhere
 * you can eat at the tower. Nothing in the sentence separates those from an on-site one, so
 * both are declined. `Kinderspielgeräte` and `Spielwiese` are absent for the same reason:
 * play equipment and a meadow are not a Spielplatz, and guessing which is which is not ours
 * to do.
 */
const FEATURE_VOCABULARY: ReadonlyArray<readonly [string, RegExp]> = [
  ["spielplatz", /kinderspielplatz|spielplatz/i],
  ["grillstelle", /grillstelle|grillplatz|feuerstelle|grillh[üu]tte/i],
  ["einkehr", /kiosk|gastst[äa]tte|biergarten|bewirt|schankwirtschaft|besenwirtschaft|einkehr/i],
];

/**
 * A sentence carrying either of these asserts nothing about the tower, whatever else it says.
 *
 * `nicht`/`kein` because "eine nicht bewirtschaftete Unterkunftshütte" is the opposite of a
 * place to eat. `entfernt`/`Entfernung` because a source that tells you how far away
 * something is, is telling you it is not here: the Sternbergturm page reads "Eine Feuerstelle
 * befindet sich in unmittelbarer Nähe, ein Kinderspielplatz in ca. 500 m Entfernung", and
 * that sentence asserts one fact we want and one we must not take. It is one sentence, so
 * both go — which costs a true Feuerstelle and is the trade ADR 0002 asks for.
 */
const DISQUALIFIER = /\b(nicht|kein\w*)\b|entfernt|entfernung/i;

export type TowerStats = {
  towers: number;
  noCoordinates: number;
  noOuting: number;
  beyondDrive: number;
  matched: number;
  tagged: number;
  parkingNotes: number;
  failed: number;
};

type TowerPage = {
  url: string;
  title: string;
  lat: number;
  lon: number;
  /** Label -> value from the "Daten und Fakten" block. */
  fields: Record<string, string>;
  /** The "Allgemeines" section: the tower and what stands beside it. */
  general: string;
};

export async function harvestTowerFacts(
  db: Db,
  opts: { force?: boolean; maxDriveMinutes?: number } = {},
): Promise<TowerStats> {
  const stats: TowerStats = {
    towers: 0,
    noCoordinates: 0,
    noOuting: 0,
    beyondDrive: 0,
    matched: 0,
    tagged: 0,
    parkingNotes: 0,
    failed: 0,
  };

  const runId = startRun(db, "towers");
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const force = opts.force ?? false;

  try {
    const index = await fetchPage(db, INDEX_URL, force);
    const urls = towerUrls(index);
    stats.towers = urls.length;
    process.stdout.write(`  ${urls.length} towers indexed\n`);

    for (const url of urls) {
      let parsed: TowerPage | null;
      try {
        parsed = parseTowerPage(url, await fetchPage(db, url, force));
      } catch {
        stats.failed++;
        continue;
      }
      if (!parsed) {
        stats.noCoordinates++;
        continue;
      }
      const page = parsed;

      const outing = nearestOuting(db, page.lat, page.lon);
      if (!outing) {
        stats.noOuting++;
        continue;
      }
      if (outing.drive_minutes === null || outing.drive_minutes > maxDrive) {
        stats.beyondDrive++;
        continue;
      }
      stats.matched++;

      const asserted = assertedFeatures(page.general);
      const parking = page.fields["Nächste Parkmöglichkeit"] ?? null;

      // Counted inside the transaction and added to the run stats only once it has
      // committed, so a rolled-back write is never reported as one that happened.
      let tagsWritten = 0;
      let noteWritten = 0;

      tx(db, () => {
        const tagStmt = db.prepare(
          `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
           SELECT ?, id, ?, ? FROM tag WHERE key = ?
           ON CONFLICT(outing_id, tag_id) DO NOTHING`,
        );
        for (const { key, sentence } of asserted) {
          // 90 rather than clustering's 70: this is a named source stating the fact in a
          // sentence we keep, not a payoff inferred from a kind.
          const changed = tagStmt.run(outing.id, 90, `${page.url}: ${sentence}`, key);
          if (changed.changes > 0) tagsWritten++;
        }

        // Only where nothing is there. `approach` has already computed a distance for every
        // one of these towers; what it cannot produce is "Auf der Wanne, 500 m, Zufahrt von
        // der B 312", which is the sentence that gets a car to the right lay-by.
        //
        // `approach` sets `parking_note` in the same UPDATE as the car park it picked, and
        // does not check who wrote it, so a later `approach` run replaces this sentence with
        // the car park's bare name. That is why the running order is `approach` then
        // `towers`; re-running this stage afterwards costs 27 cached page reads.
        const noteIsFree =
          outing.parking_note === null && !isHuman(outing.field_layers, "parking_note");
        if (parking && noteIsFree) {
          db.prepare(
            `UPDATE outing
                SET parking_note = ?,
                    field_layers = json_set(field_layers, '$.parking_note', 'harvested'),
                    updated_at = ?
              WHERE id = ?`,
          ).run(parking, nowIso(), outing.id);
          noteWritten = 1;
        }

        addSourceRef(db, {
          subjectKind: "outing",
          subjectId: outing.id,
          sourceKind: ALBVEREIN_SOURCE_KIND,
          externalId: page.url,
          url: page.url,
          title: page.title,
          attribution: ALBVEREIN_ATTRIBUTION,
          // Everything the page states, including the opening hours, which have no column to
          // live in: `outing_facts.opening_hours` is OSM syntax and "Der Turm bleibt bis auf
          // weiteres geschlossen" is not that. Kept here so it is recoverable rather than
          // thrown away.
          raw: { fields: page.fields, distanceM: Math.round(outing.distance_m) },
        });
      });
      stats.tagged += tagsWritten;
      stats.parkingNotes += noteWritten;

      process.stdout.write(
        `  ${page.title.slice(0, 44).padEnd(46)} -> ${outing.name} ` +
          `(${Math.round(outing.distance_m)} m) ${asserted.map((a) => a.key).join(",") || "-"}\n`,
      );
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Well over the 2 s crawl-delay the site asks of the two crawlers it names. */
const POLITE_GAP_MS = 2_500;

async function fetchPage(db: Db, url: string, force: boolean): Promise<string> {
  const res = await cachedFetch(db, url, {
    timeoutMs: 30_000,
    retries: 1,
    headers: { "user-agent": BROWSER_UA },
    ...(force ? { force } : {}),
  });
  // Only a real request is paced. A re-run reads the cache at full speed rather than
  // sleeping for a minute to be polite to nobody.
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) throw new Error(`${res.status} from ${url}`);
  return res.body;
}

/** The per-tower pages linked from the index, minus the index's link to itself. */
export function towerUrls(indexHtml: string): string[] {
  const found = new Set<string>();
  for (const m of indexHtml.matchAll(
    /href="(https:\/\/tuerme-wanderheime\.albverein\.net\/aussichtstuerme\/[^"]+\/)"/g,
  )) {
    if (m[1] !== INDEX_URL) found.add(m[1]!);
  }
  return [...found];
}

/**
 * The article body of one tower page: coordinates, the fact table, and the Allgemeines text.
 *
 * Only `entry-content` is read, and within it only the fields and the one section, because
 * the rest of the page is about somewhere else. `Aussicht` names every hill on the horizon
 * and `Wanderungen` walks through three villages; a Spielplatz mentioned in either is not at
 * this tower.
 */
export function parseTowerPage(url: string, html: string): TowerPage | null {
  const content = html.match(
    /<div class="entry-content">([\s\S]*?)<\/div><!-- \.entry-content -->/,
  )?.[1];
  if (!content) return null;

  const title = decode(
    html.match(/<h1 class="entry-title">([\s\S]*?)<\/h1>/)?.[1]?.replace(/<[^>]*>/g, "") ?? "",
  ).trim();

  const fields: Record<string, string> = {};
  for (const m of content.matchAll(
    /<p>\s*(?:<strong>)?([^<:]{3,40}):(?:<\/strong>)?\s*<br\s*\/?>\s*([\s\S]*?)<\/p>/g,
  )) {
    fields[decode(m[1]!).trim()] = plainText(m[2]!);
  }

  let general = "";
  for (const m of content.matchAll(/<h3>[\s\S]*?<\/a>([^<]*)<\/h3>([\s\S]*?)(?=<h3>|$)/g)) {
    if (decode(m[1]!).trim() === "Allgemeines") {
      general = plainText(m[2]!.replace(/<a href="#TOP">[\s\S]*?<\/a>/g, ""));
    }
  }

  const gps = (fields["GPS Koordinaten"] ?? "").match(/N\s*([\d.]+)\s*°?\s*E\s*([\d.]+)/i);
  if (!gps) return null;
  const lat = Number(gps[1]);
  const lon = Number(gps[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  return { url, title, lat, lon, fields, general };
}

/**
 * The facts the Allgemeines section states outright, one tag each, with the sentence.
 *
 * Sentence by sentence rather than over the whole section, so a negation or a distance
 * disqualifies only what it actually governs. The split needs a capital letter after the
 * full stop or "ein Kinderspielplatz in ca. 500 m Entfernung" becomes two sentences and the
 * guard that exists for exactly that case stops seeing it.
 */
export function assertedFeatures(general: string): Array<{ key: string; sentence: string }> {
  const out: Array<{ key: string; sentence: string }> = [];
  const seen = new Set<string>();

  for (const raw of general.split(/(?<=[.;!?])\s+(?=[A-ZÄÖÜ])/)) {
    const sentence = raw.trim();
    if (!sentence || DISQUALIFIER.test(sentence)) continue;
    for (const [key, re] of FEATURE_VOCABULARY) {
      if (seen.has(key) || !re.test(sentence)) continue;
      seen.add(key);
      out.push({ key, sentence: sentence.slice(0, 300) });
    }
  }
  return out;
}

type NearestOuting = {
  id: number;
  name: string;
  drive_minutes: number | null;
  parking_note: string | null;
  field_layers: string;
  distance_m: number;
};

/**
 * The closest outing to a tower, or nothing if the closest is too far to be it.
 *
 * A cheap bounding box first so SQLite is not asked for a trigonometric distance to every
 * one of five thousand rows; 0.01° is ~1.1 km, comfortably outside the radius.
 */
function nearestOuting(db: Db, lat: number, lon: number): NearestOuting | null {
  const rows = db
    .prepare(
      `SELECT id, name, drive_minutes, parking_note, field_layers, lat, lon
         FROM outing
        WHERE status IN ('candidate','published')
          AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?`,
    )
    .all(lat - 0.01, lat + 0.01, lon - 0.015, lon + 0.015) as Array<
    Omit<NearestOuting, "distance_m"> & { lat: number; lon: number }
  >;

  let best: NearestOuting | null = null;
  for (const r of rows) {
    const distance_m = haversineM({ lat, lon }, { lat: r.lat, lon: r.lon });
    if (distance_m > MATCH_RADIUS_M) continue;
    if (best === null || distance_m < best.distance_m) {
      best = {
        id: r.id,
        name: r.name,
        drive_minutes: r.drive_minutes,
        parking_note: r.parking_note,
        field_layers: r.field_layers,
        distance_m,
      };
    }
  }
  return best;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  nbsp: " ",
};

/** WordPress emits typographic quotes and dashes as numeric entities; they are text. */
function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
}

const plainText = (html: string): string =>
  decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** Whether the family has answered this field by hand, in which case nothing may touch it. */
function isHuman(fieldLayers: string, field: string): boolean {
  try {
    return (JSON.parse(fieldLayers) as Record<string, string>)[field] === "human";
  } catch {
    // An unparseable layer map is treated as "nothing is human" everywhere else in the
    // pipeline; being inconsistent about it here would be worse than the risk.
    return false;
  }
}
