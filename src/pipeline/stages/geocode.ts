import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Reverse-geocode outings to a municipality and district.
 *
 * `municipality` appears on every card, in every list row, and in the map search
 * predicate — and it was NULL for every row, because no stage ever wrote it.
 *
 * Nominatim is a different service from Overpass and is not caught by the same rate
 * limiting, so this works even while the Overpass harvest is blocked. Its usage policy
 * allows one request per second with an identifying user agent; that is enforced below and
 * is why this stage takes about ten minutes for the whole set. Every response is cached, so
 * it is paid once.
 */

const NOMINATIM = "https://nominatim.openstreetmap.org/reverse";
const MIN_GAP_MS = 1_100;

let lastCall = 0;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type NominatimAddress = {
  town?: string;
  city?: string;
  village?: string;
  municipality?: string;
  hamlet?: string;
  suburb?: string;
  borough?: string;
  county?: string;
  state?: string;
};

export type GeocodeStats = {
  considered: number;
  geocoded: number;
  noResult: number;
  failed: number;
};

export async function geocodeOutings(
  db: Db,
  opts: { limit?: number; force?: boolean; maxDriveMinutes?: number } = {},
): Promise<GeocodeStats> {
  const stats: GeocodeStats = { considered: 0, geocoded: 0, noResult: 0, failed: 0 };
  const runId = startRun(db, "geocode");

  try {
    const rows = db
      .prepare(
        `SELECT id, lat, lon FROM outing
          WHERE drive_minutes IS NOT NULL
            AND drive_minutes <= ?
            ${opts.force ? "" : "AND municipality IS NULL"}
          ORDER BY endorsement DESC, drive_minutes
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all(opts.maxDriveMinutes ?? 60) as Array<{ id: number; lat: number; lon: number }>;

    stats.considered = rows.length;

    for (const row of rows) {
      const since = Date.now() - lastCall;
      if (since < MIN_GAP_MS) await sleep(MIN_GAP_MS - since);
      lastCall = Date.now();

      let address: NominatimAddress | null;
      try {
        address = await reverse(db, row.lat, row.lon, opts.force ?? false);
      } catch {
        stats.failed++;
        continue;
      }
      if (!address) {
        stats.noResult++;
        continue;
      }

      // Nominatim puts the settlement under whichever of these the place happens to be.
      const municipality =
        address.town ??
        address.city ??
        address.village ??
        address.municipality ??
        address.hamlet ??
        address.suburb ??
        null;
      const district = address.county ?? null;

      if (!municipality && !district) {
        stats.noResult++;
        continue;
      }

      tx(db, () => {
        db.prepare(
          `UPDATE outing
              SET municipality = ?,
                  district = ?,
                  field_layers = json_set(field_layers,
                                          '$.municipality', 'computed',
                                          '$.district', 'computed'),
                  updated_at = ?
            WHERE id = ?`,
        ).run(municipality, district, nowIso(), row.id);
      });

      stats.geocoded++;
      if (stats.geocoded % 50 === 0) {
        process.stdout.write(`  ${stats.geocoded}/${stats.considered} geocoded\n`);
      }
    }

    finishRun(db, runId, stats.failed > 0 ? "failed" : "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

async function reverse(
  db: Db,
  lat: number,
  lon: number,
  force: boolean,
): Promise<NominatimAddress | null> {
  const url =
    `${NOMINATIM}?format=json&addressdetails=1&zoom=10` +
    `&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`;

  const res = await cachedFetch(db, url, {
    timeoutMs: 30_000,
    retries: 1,
    // Administrative boundaries essentially never move.
    maxAgeMs: 365 * 24 * 60 * 60 * 1000,
    ...(force ? { force } : {}),
  });
  if (res.status !== 200) return null;

  const body = JSON.parse(res.body) as { address?: NominatimAddress; error?: string };
  if (body.error || !body.address) return null;
  return body.address;
}
