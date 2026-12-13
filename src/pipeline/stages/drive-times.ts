import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { ENINGEN, proximityRing } from "../../lib/geo.ts";
import { discard } from "../exclusions.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Public OSRM. Real road routing, no API key, no signup.
 *
 * OpenRouteService remains the intended upgrade — it gives a proper isochrone polygon and
 * lets us model traffic — but ORS needs an account, and drive time is the one number that
 * gates everything else. This unblocks the pipeline today; swapping in ORS later changes
 * only this file, because `drive_minutes` is computed once and cached in the database.
 */
const OSRM = "https://router.project-osrm.org";

/** The demo server caps a table request at 100 coordinates including the source. */
const CHUNK = 90;

/** Beyond this we stop calling it a day trip. */
const MAX_DRIVE_MINUTES = 60;

type Target = { id: number; lat: number; lon: number; name: string };

export type DriveStats = {
  considered: number;
  routed: number;
  withinRadius: number;
  tooFar: number;
  unreachable: number;
  byRing: Record<number, number>;
  failedChunks: number;
};

export async function computeDriveTimes(
  db: Db,
  opts: { force?: boolean; limit?: number } = {},
): Promise<DriveStats> {
  const stats: DriveStats = {
    considered: 0,
    routed: 0,
    withinRadius: 0,
    tooFar: 0,
    unreachable: 0,
    byRing: {},
    failedChunks: 0,
  };

  const runId = startRun(db, "drive-times");

  try {
    const targets = db
      .prepare(
        `SELECT id, lat, lon, name FROM outing
          WHERE ${opts.force ? "1=1" : "drive_minutes IS NULL"}
          ORDER BY id${opts.limit ? ` LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all() as Target[];
    stats.considered = targets.length;

    for (let i = 0; i < targets.length; i += CHUNK) {
      const chunk = targets.slice(i, i + CHUNK);
      let table: { durations: number[]; distances: number[] };
      try {
        table = await fetchTable(db, chunk, opts.force ?? false);
      } catch (err) {
        stats.failedChunks++;
        process.stdout.write(
          `  chunk ${i / CHUNK + 1} FAILED: ${(err as Error).message}\n`,
        );
        continue;
      }

      tx(db, () => {
        chunk.forEach((target, idx) => {
          const seconds = table.durations[idx];
          const metres = table.distances[idx];
          if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
            stats.unreachable++;
            return;
          }

          const minutes = Math.round(seconds / 60);
          const km = Number.isFinite(metres ?? NaN) ? Math.round((metres! / 1000) * 10) / 10 : null;
          const ring = proximityRing(minutes);

          db.prepare(
            `UPDATE outing
                SET drive_minutes = ?, drive_km = ?, proximity_ring = ?,
                    field_layers = json_set(field_layers,
                                            '$.drive_minutes', 'computed',
                                            '$.drive_km', 'computed'),
                    updated_at = ?
              WHERE id = ?`,
          ).run(minutes, km, ring, nowIso(), target.id);

          stats.routed++;
          if (minutes > MAX_DRIVE_MINUTES) {
            stats.tooFar++;
            // Soft exclusion: reversible, because widening the radius is a decision we
            // might genuinely make later (ADR 0004).
            discard(db, { lat: target.lat, lon: target.lon, name: target.name }, "too_far", {
              note: `${minutes} min by car`,
              decidedBy: "pipeline",
            });
          } else {
            stats.withinRadius++;
            stats.byRing[ring] = (stats.byRing[ring] ?? 0) + 1;
          }
        });
      });

      process.stdout.write(
        `  routed ${Math.min(i + CHUNK, targets.length)}/${targets.length}\n`,
      );
    }

    finishRun(db, runId, stats.failedChunks > 0 ? "failed" : "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/** One table request: Eningen as the single source, the chunk as destinations. */
async function fetchTable(
  db: Db,
  chunk: Target[],
  force: boolean,
): Promise<{ durations: number[]; distances: number[] }> {
  const coords = [
    `${ENINGEN.lon},${ENINGEN.lat}`,
    ...chunk.map((t) => `${t.lon.toFixed(6)},${t.lat.toFixed(6)}`),
  ].join(";");

  const url =
    `${OSRM}/table/v1/driving/${coords}` +
    `?sources=0&annotations=duration,distance`;

  const res = await cachedFetch(db, url, {
    timeoutMs: 120_000,
    retries: 2,
    ...(force ? { force } : {}),
  });
  if (res.status !== 200) {
    throw new Error(`osrm ${res.status}: ${res.body.slice(0, 160)}`);
  }

  const parsed = JSON.parse(res.body) as {
    code?: string;
    durations?: Array<Array<number | null>>;
    distances?: Array<Array<number | null>>;
  };
  if (parsed.code !== "Ok" || !parsed.durations?.[0]) {
    throw new Error(`osrm returned ${parsed.code ?? "no code"}`);
  }

  // Row 0 is the source; drop its self-distance at index 0.
  return {
    durations: parsed.durations[0].slice(1) as number[],
    distances: (parsed.distances?.[0]?.slice(1) ?? []) as number[],
  };
}
