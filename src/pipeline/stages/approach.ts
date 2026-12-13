import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { haversineM } from "../../lib/geo.ts";
import { cachedFetch } from "../../lib/http.ts";
import { harvestBbox, type OverpassElement } from "../sources/overpass.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * How you actually get to the place: where to leave the car, how far the walk, how much climb.
 *
 * These three were the largest remaining holes in the data, and they matter more here than
 * they would for adults. With a one-year-old, "350 m flat from the car park" and "900 m with
 * 120 m of climb" are completely different afternoons, and the second one needs the carrier
 * rather than the pushchair.
 *
 * What is deliberately *not* computed here is a walking route. The public OSRM server
 * answers `/route/v1/foot/...` — but with the driving profile, identically to
 * `/route/v1/driving/...`, because that is the only profile it hosts. A number produced that
 * way would be a car's route along roads, presented as a walk. So `parking_distance_m` is
 * straight-line and named as what it is, and `walk_km` stays NULL until there is a real
 * pedestrian router. Under ADR 0002 an honest gap beats a confident wrong number.
 *
 * That is still true of ROUTING. `route-link.ts` fills `walk_km` on a few dozen outings by a
 * different road entirely: it copies the `distance` a mapper wrote on the waymarked route
 * relation, which is an asserted fact rather than a computed one. It routes nothing.
 */

const OVERPASS = "https://overpass-api.de/api/interpreter";

/** Elevation from EU-DEM, 25 m grid. Free, no key, 100 points per call, one call a second. */
const ELEVATION = "https://api.opentopodata.org/v1/eudem25m";
const ELEVATION_BATCH = 100;
const ELEVATION_GAP_MS = 1_100;

/**
 * Beyond this, the car park is not this outing's car park.
 *
 * A kilometre and a half is already a long walk with a three-year-old, and matching further
 * than that starts attaching village car parks to hills they have nothing to do with.
 */
const MAX_PARKING_M = 1_500;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type ApproachStats = {
  parkingFetched: number;
  parkingMatched: number;
  elevationConsidered: number;
  ascentComputed: number;
  failed: number;
};

export async function computeApproach(
  db: Db,
  opts: { radiusKm?: number; force?: boolean; limit?: number; skipElevation?: boolean } = {},
): Promise<ApproachStats> {
  const stats: ApproachStats = {
    parkingFetched: 0,
    parkingMatched: 0,
    elevationConsidered: 0,
    ascentComputed: 0,
    failed: 0,
  };
  const runId = startRun(db, "approach");

  try {
    const parking = await fetchParking(db, opts.radiusKm ?? 75, opts.force ?? false);
    stats.parkingFetched = parking.length;

    if (parking.length > 0) {
      stats.parkingMatched = matchParking(db, parking, opts);
    }

    if (!opts.skipElevation) {
      const el = await computeAscent(db, opts);
      stats.elevationConsidered = el.considered;
      stats.ascentComputed = el.computed;
      stats.failed += el.failed;
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

type Spot = { lat: number; lon: number; name: string | null; fee: string | null };

/**
 * Every car park in the region, in one query.
 *
 * Per-outing queries would be ~900 requests against a free shared service for data that is
 * a single bounding box. One query, cached for thirty days, matched locally.
 */
async function fetchParking(db: Db, radiusKm: number, force: boolean): Promise<Spot[]> {
  const b = harvestBbox(radiusKm);
  const query = `[out:json][timeout:180];
nwr["amenity"="parking"]["access"!~"private|no|customers"](${b.south},${b.west},${b.north},${b.east});
out center tags;`;

  const res = await cachedFetch(db, OVERPASS, {
    body: `data=${encodeURIComponent(query)}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    timeoutMs: 180_000,
    retries: 1,
    ...(force ? { force } : {}),
  });
  if (res.status !== 200) return [];

  const parsed = JSON.parse(res.body) as { elements?: OverpassElement[] };
  const out: Spot[] = [];
  for (const el of parsed.elements ?? []) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    out.push({
      lat,
      lon,
      name: el.tags?.["name"] ?? null,
      fee: el.tags?.["fee"] ?? null,
    });
  }
  return out;
}

/** Nearest car park per outing, via a coarse grid so this is not 900 x 20000 comparisons. */
function matchParking(
  db: Db,
  parking: Spot[],
  opts: { force?: boolean; limit?: number },
): number {
  // ~0.02 degrees is roughly 2 km of latitude: one cell either side always covers 1.5 km.
  const CELL = 0.02;
  const grid = new Map<string, Spot[]>();
  const key = (lat: number, lon: number): string =>
    `${Math.floor(lat / CELL)}:${Math.floor(lon / CELL)}`;
  for (const p of parking) {
    const k = key(p.lat, p.lon);
    const list = grid.get(k);
    if (list) list.push(p);
    else grid.set(k, [p]);
  }

  const rows = db
    .prepare(
      `SELECT id, lat, lon, field_layers FROM outing
        WHERE status IN ('candidate','published')
          ${opts.force ? "" : "AND parking_lat IS NULL"}
        ORDER BY status = 'published' DESC, drive_minutes
        ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
    )
    .all() as Array<{ id: number; lat: number; lon: number; field_layers: string }>;

  const update = db.prepare(
    `UPDATE outing
        SET parking_lat = ?, parking_lon = ?, parking_distance_m = ?, parking_note = ?,
            field_layers = json_set(field_layers,
                                    '$.parking_lat', 'harvested',
                                    '$.parking_distance_m', 'computed'),
            updated_at = ?
      WHERE id = ?`,
  );

  let matched = 0;
  tx(db, () => {
    for (const o of rows) {
      // A car park the family recorded by hand is better than anything OSM knows.
      if (isHuman(o.field_layers, "parking_lat")) continue;

      const ci = Math.floor(o.lat / CELL);
      const cj = Math.floor(o.lon / CELL);
      let best: Spot | null = null;
      let bestM = Infinity;
      for (let di = -1; di <= 1; di++) {
        for (let dj = -1; dj <= 1; dj++) {
          for (const p of grid.get(`${ci + di}:${cj + dj}`) ?? []) {
            const m = haversineM(o, p);
            if (m < bestM) {
              bestM = m;
              best = p;
            }
          }
        }
      }
      if (!best || bestM > MAX_PARKING_M) continue;

      const note = [best.name, best.fee === "yes" ? "kostenpflichtig" : null]
        .filter(Boolean)
        .join(" · ");
      update.run(
        best.lat,
        best.lon,
        Math.round(bestM),
        note || null,
        nowIso(),
        o.id,
      );
      matched++;
    }
  });
  return matched;
}

const isHuman = (layers: string, field: string): boolean => {
  try {
    return (JSON.parse(layers) as Record<string, string>)[field] === "human";
  } catch {
    return false;
  }
};

/**
 * Climb from the car park to the place.
 *
 * Not the total ascent of a walking route — we have no route. This is the height difference
 * between where you park and where you are going, which is the number that decides whether
 * the pushchair is coming. Negative differences clamp to zero: walking downhill to a cave
 * mouth is not a climb, and the walk back up is already implied by the number.
 */
async function computeAscent(
  db: Db,
  opts: { force?: boolean; limit?: number },
): Promise<{ considered: number; computed: number; failed: number }> {
  const rows = db
    .prepare(
      `SELECT id, lat, lon, parking_lat, parking_lon, field_layers FROM outing
        WHERE status = 'published'
          AND parking_lat IS NOT NULL
          ${opts.force ? "" : "AND ascent_m IS NULL"}
        ORDER BY drive_minutes
        ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
    )
    .all() as Array<{
    id: number;
    lat: number;
    lon: number;
    parking_lat: number;
    parking_lon: number;
    field_layers: string;
  }>;

  const todo = rows.filter((r) => !isHuman(r.field_layers, "ascent_m"));
  const update = db.prepare(
    `UPDATE outing
        SET ascent_m = ?,
            field_layers = json_set(field_layers, '$.ascent_m', 'computed'),
            updated_at = ?
      WHERE id = ?`,
  );

  let computed = 0;
  let failed = 0;

  // Two points per outing, and the service takes a hundred points a call: fifty outings per
  // request, one request a second.
  const PER_CALL = Math.floor(ELEVATION_BATCH / 2);
  for (let i = 0; i < todo.length; i += PER_CALL) {
    const batch = todo.slice(i, i + PER_CALL);
    const locations = batch
      .flatMap((r) => [
        `${r.parking_lat.toFixed(5)},${r.parking_lon.toFixed(5)}`,
        `${r.lat.toFixed(5)},${r.lon.toFixed(5)}`,
      ])
      .join("|");

    let elevations: Array<number | null>;
    try {
      await sleep(ELEVATION_GAP_MS);
      const res = await cachedFetch(db, `${ELEVATION}?locations=${locations}`, {
        timeoutMs: 60_000,
        retries: 1,
        // Terrain does not move.
        maxAgeMs: 365 * 24 * 60 * 60 * 1000,
        ...(opts.force ? { force: true } : {}),
      });
      if (res.status !== 200) {
        failed += batch.length;
        continue;
      }
      const body = JSON.parse(res.body) as {
        results?: Array<{ elevation: number | null }>;
        status?: string;
      };
      elevations = (body.results ?? []).map((r) => r.elevation);
    } catch {
      failed += batch.length;
      continue;
    }

    if (elevations.length !== batch.length * 2) {
      // Without a one-to-one correspondence we cannot say which height belongs to which
      // place, and guessing by position would attach the wrong climb to the wrong outing.
      failed += batch.length;
      continue;
    }

    tx(db, () => {
      for (const [j, r] of batch.entries()) {
        const from = elevations[j * 2];
        const to = elevations[j * 2 + 1];
        if (from == null || to == null) {
          failed++;
          continue;
        }
        update.run(Math.max(0, Math.round(to - from)), nowIso(), r.id);
        computed++;
      }
    });
    process.stdout.write(`  ${computed}/${todo.length} climbs\n`);
  }

  return { considered: todo.length, computed, failed };
}
