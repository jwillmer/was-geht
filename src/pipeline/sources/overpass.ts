import type { Db } from "../../db/index.ts";
import { cachedFetch, isCached } from "../../lib/http.ts";
import { bboxAround, ENINGEN } from "../../lib/geo.ts";
import {
  ALL_SELECTORS,
  DEFAULT_HARVEST,
  NAME_ANCHOR_OVERPASS,
  type OsmTags,
  type Selector,
} from "../taxonomy.ts";

/**
 * Every mirror we are willing to ask, and the reason there is more than one.
 *
 * On 2026-08-31 all three of the original entries were down at the same time: the main
 * instance refused connections outright for most of the day, kumi.systems answered 500,
 * and private.coffee 502. Several harvests were simply owed until one of them came back.
 * That is not an unlucky afternoon, it is the normal weather for free shared services, and
 * this rotation — not a longer timeout, not more retries — is what lets a harvest survive
 * it. Adding a fourth mirror is the cheapest reliability we can buy.
 *
 * **Every endpoint here must serve the whole planet.** Regional instances exist and they
 * are a trap: `overpass.osm.ch` is a Switzerland-only extract that answers a German bbox
 * with HTTP 200 and an empty element list. It looks exactly like a successful harvest that
 * happened to find nothing, `runQuery` returns on the first 200, and `cachedFetch` then
 * keeps that emptiness for thirty days. A mirror that lies quietly is far worse than one
 * that is down, so verify a candidate against a box we actually harvest (48.3,9.0,48.7,9.5
 * held 198 `natural=peak` nodes when this list was last checked) and compare the count
 * against the main instance before adding it. `overpass.osm.ch` was checked on 2026-08-31,
 * returned 0 of those 198, and is deliberately absent.
 */
export const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  // Verified 2026-08-31 against the box above: full 198/198, and it answered the name-sweep
  // regex — our most expensive query — in under five seconds while the main instance took
  // twenty-seven for a trivial one. Second in the list so it is the first thing tried when
  // the main instance is refusing.
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

/**
 * Overpass allocates execution slots per IP and will stop answering entirely — even a
 * two-kilometre query — once you have used your share. A gap between queries keeps a bulk
 * harvest inside what a free shared service is willing to give, and costs nothing, because
 * every successful response is cached for thirty days and never re-requested.
 */
const POLITE_GAP_MS = 8_000;
let lastRequestAt = 0;

export type OverpassElement = {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: OsmTags;
};

export type Bbox = { south: number; west: number; north: number; east: number };

/** Straight-line box that comfortably contains a one-hour drive. The isochrone prunes it later. */
export function harvestBbox(radiusKm = 75): Bbox {
  return bboxAround(ENINGEN, radiusKm);
}

const bboxStr = (b: Bbox): string => `${b.south},${b.west},${b.north},${b.east}`;

/**
 * One query per selector rather than one giant union.
 *
 * Slower in wall-clock, but each query caches independently, a timeout on playgrounds
 * does not cost us the castles, and adding a selector re-fetches only that selector.
 */
export function selectorQuery(sel: Selector, bbox: Bbox, timeoutS = 180): string {
  return `[out:json][timeout:${timeoutS}];
nwr${sel.filter}(${bboxStr(bbox)});
out center tags;`;
}

/** The name sweep: anything whose name announces what it is, regardless of tagging. */
export function nameSweepQuery(bbox: Bbox, timeoutS = 180): string {
  return `[out:json][timeout:${timeoutS}];
nwr["name"~"${NAME_ANCHOR_OVERPASS}",i](${bboxStr(bbox)});
out center tags;`;
}

/**
 * Split a box into an n x n grid.
 *
 * The name sweep is a case-insensitive regular expression over every named object in a
 * 150 km box, which is far and away the most expensive query we send — it was the one
 * selector that failed on every mirror while all seventeen others succeeded. Sixteen smaller
 * queries each finish well inside the timeout, cache independently, and let a single failed
 * tile be retried on its own instead of costing the whole sweep.
 */
export function tiles(bbox: Bbox, n: number): Bbox[] {
  if (n <= 1) return [bbox];
  const dLat = (bbox.north - bbox.south) / n;
  const dLon = (bbox.east - bbox.west) / n;
  const out: Bbox[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      out.push({
        south: bbox.south + i * dLat,
        north: bbox.south + (i + 1) * dLat,
        west: bbox.west + j * dLon,
        east: bbox.west + (j + 1) * dLon,
      });
    }
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Rotate endpoints on every attempt rather than exhausting one before trying the next.
 *
 * The public Overpass instances shed load with 502/504 under pressure, and they do not
 * fail together: the fast path out of an overloaded mirror is the other mirror, not a
 * longer wait on the same one. Only once every endpoint has refused in a round do we back
 * off, and then generously — this is a shared free service.
 */
export async function runQuery(
  db: Db,
  query: string,
  force: boolean,
  rounds = 2,
): Promise<OverpassElement[]> {
  let lastErr: unknown;

  for (let round = 0; round <= rounds; round++) {
    if (round > 0) {
      const backoff = 15_000 * 2 ** (round - 1) + Math.random() * 5_000;
      await sleep(backoff);
    }
    for (const endpoint of ENDPOINTS) {
      try {
        const opts = {
          body: `data=${encodeURIComponent(query)}`,
          headers: { "content-type": "application/x-www-form-urlencoded" },
          // A loaded mirror stalls rather than refusing. Waiting five minutes on it costs
          // far more than giving up and letting the selector be retried on a later run,
          // because everything that succeeded is already cached.
          timeoutMs: 90_000,
          retries: 0, // rotation happens here, not inside cachedFetch
          ...(force ? { force } : {}),
        };

        // The gap is a floor between REQUESTS, so it has to be waited before the call and
        // not after it — which is why this stage cannot use the `if (!res.cached)` idiom
        // every other source uses. It asks the cache instead. Without this question a
        // re-run slept the full eight seconds per query and then made no request at all:
        // 70 distinct Overpass bodies are cached today, so nine minutes of sleeping for
        // nothing on a harvest that has everything it needs already.
        if (!isCached(db, endpoint, opts)) {
          const since = Date.now() - lastRequestAt;
          if (since < POLITE_GAP_MS) await sleep(POLITE_GAP_MS - since);
          lastRequestAt = Date.now();
        }

        const res = await cachedFetch(db, endpoint, opts);
        if (res.status !== 200) {
          // Any refusal — 429 over quota, 504 overloaded, 500 — moves to the next mirror
          // rather than being retried here. Pressing a mirror that has just said no is how
          // you get blocked, and the next mirror usually answers immediately anyway.
          lastErr = new Error(`overpass ${res.status}: ${res.body.slice(0, 200)}`);
          continue;
        }
        const parsed = JSON.parse(res.body) as { elements?: OverpassElement[] };
        return parsed.elements ?? [];
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw new Error(`overpass query failed on all endpoints`, { cause: lastErr });
}

export type FetchedGroup = {
  selector: Selector | null; // null = the name sweep
  label: string;
  elements: OverpassElement[];
  /** Set when this group could not be fetched. The run continues without it. */
  error?: string;
};

/** Pseudo-selector name for the name sweep, so `--only` can request it explicitly. */
export const NAME_SWEEP = "name-sweep";

/**
 * Fetches the requested selectors, yielding as each completes.
 *
 * Default is DEFAULT_HARVEST plus the name sweep — not everything. The remaining supporting
 * features (parking, restaurants, toilets) are deliberately excluded here: across a 150 km
 * box they run to tens of thousands of rows, and they are only ever useful within walking
 * distance of an anchor. They are fetched per-neighbourhood after clustering instead.
 */
export async function* fetchAll(
  db: Db,
  bbox: Bbox,
  opts: { force?: boolean; only?: string[]; sweepTiles?: number } = {},
): AsyncGenerator<FetchedGroup> {
  const force = opts.force ?? false;
  const requested = opts.only?.length ? opts.only : null;

  const selectors = requested
    ? ALL_SELECTORS.filter((s) => requested.includes(s.kind))
    : DEFAULT_HARVEST;

  for (const sel of selectors) {
    yield await attempt(db, sel, sel.kind, selectorQuery(sel, bbox), force);
  }

  if (!requested || requested.includes(NAME_SWEEP)) {
    const grid = tiles(bbox, opts.sweepTiles ?? 4);
    for (const [i, tile] of grid.entries()) {
      const label = grid.length === 1 ? NAME_SWEEP : `${NAME_SWEEP} ${i + 1}/${grid.length}`;
      yield await attempt(db, null, label, nameSweepQuery(tile), force);
    }
  }
}

/**
 * One selector failing must not cost us the others. A public Overpass mirror shedding load
 * is a routine event, not a reason to discard a run that has already succeeded seven
 * times; the failed group is reported and re-fetched cheaply on the next run, because
 * everything that did succeed is cached.
 */
async function attempt(
  db: Db,
  selector: Selector | null,
  label: string,
  query: string,
  force: boolean,
): Promise<FetchedGroup> {
  try {
    return { selector, label, elements: await runQuery(db, query, force) };
  } catch (err) {
    return { selector, label, elements: [], error: (err as Error).message };
  }
}

export function elementCoords(el: OverpassElement): { lat: number; lon: number } | null {
  if (typeof el.lat === "number" && typeof el.lon === "number") {
    return { lat: el.lat, lon: el.lon };
  }
  if (el.center) return { lat: el.center.lat, lon: el.center.lon };
  return null;
}

export const elementExternalId = (el: OverpassElement): string => `${el.type}/${el.id}`;
