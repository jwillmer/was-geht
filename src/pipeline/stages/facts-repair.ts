import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { geohashNameKey } from "../../lib/geo.ts";
import { type OsmTags } from "../taxonomy.ts";
import { noPublicAccess } from "./facts.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Undo the retirements the older, looser access rule made.
 *
 * Fixing `noPublicAccess` stops the next `facts` run doing it again; it does nothing about
 * the rows already retired, and `facts` cannot undo them itself — it only ever moves an
 * outing TO `rejected`, and it skips anything already there. So 10 real places sat excluded:
 *
 *  - 3 where `access=no` was read as "you may not come" while the SAME tag dictionary said
 *    `foot=yes` or `foot=designated`. On a `highway=path` that combination means "not a
 *    public right of way for vehicles". `Barfußpark Hallwangen` is the one that stings — a
 *    barefoot park with a Kletterwald, a trampoline park, a water playground, four more
 *    playgrounds and a picnic shelter, retired because three of its `leisure=barefoot` path
 *    segments are closed to cars.
 *  - 7 on `access=permit`, which is a booking rather than a barrier: `Grillplatz Conweiler
 *    am Panoramaweg`, `Grillplatz Miss` and `Grillplatz der Deifelzunft` are municipal grill
 *    sites tagged `reservation=required` with the Gemeinde as operator.
 *
 * IT CALLS THE FIXED PREDICATE rather than listing ids, for the reason `photos:repair` does:
 * a repair that reimplemented the rule would drift from it the first time either was
 * touched, and the drift would be invisible. Everything `noPublicAccess` still refuses stays
 * refused — the sealed caves, the mine adits, the private Burgen, 105 rows of them.
 *
 * IT RESTORES TO `candidate`, NEVER STRAIGHT TO `published`. The prior status was not
 * recorded, and guessing it would put a row on the phone that no gate ever passed. Handing
 * them back to `publish` is the honest restore — and worth stating plainly, because it means
 * this command does not by itself put anything back on the deck: on today's data `publish`
 * promotes NONE of the ten, every one being either beyond the hour or look-at-only.
 * `Barfußpark Hallwangen` is 73 minutes away. That is a question about the drive radius, and
 * it is not this command's to answer.
 *
 * IT DELETES THE EXCLUSION ROWS, which `reopen()` cannot do: `no_public_access` is a hard
 * reason and hard reasons never reopen (ADR 0004). That rule is about a HUMAN changing their
 * mind; this is the pipeline withdrawing a claim it should never have made. The delete is
 * scoped to `reason = 'no_public_access'` so that a `not_an_outing` exclusion sitting on the
 * same key — a row both rules refused — is left exactly where it is.
 */

export type RestoredRow = {
  outingId: number;
  name: string;
  /** The access value that had retired it, printed as the evidence it was. */
  wasRefusedFor: string;
  /** Why it is being let back in. */
  because: "foot overrules access" | "permit is a booking, not a barrier";
  driveMinutes: number | null;
  lookAtOnly: boolean;
  /** Whether `publish` at its defaults would actually put it back on the phone. */
  wouldPublish: boolean;
};

export type RestoreStats = {
  considered: number;
  restored: number;
  /** Still refused, and correctly. */
  stillRefused: number;
  /** How many of the restored ones `publish` would put back on the deck. */
  wouldPublish: number;
  keysDeleted: number;
  applied: boolean;
};

/** The four values the OLD rule held. Anything else was never a no-access retirement. */
const RETIRED_BY_OLD_RULE = new Set(["private", "no", "residents", "permit"]);

type Row = {
  id: number;
  name: string;
  lat: number;
  lon: number;
  drive_minutes: number | null;
  look_at_only: number;
  tags: string;
};

export function restoreWronglyRefused(
  db: Db,
  opts: { apply?: boolean; maxDriveMinutes?: number } = {},
): { stats: RestoreStats; restored: RestoredRow[] } {
  const maxDrive = opts.maxDriveMinutes ?? 60;

  const rejected = db
    .prepare(
      `SELECT o.id, o.name, o.lat, o.lon, o.drive_minutes, o.look_at_only, p.tags
         FROM outing o
         JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
         JOIN poi p         ON p.id = op.poi_id
        WHERE o.status = 'rejected'
        ORDER BY o.drive_minutes, o.id`,
    )
    .all() as Row[];

  // `facts` keys its discard on the OUTING's position and name, so that is the key that
  // proves a given rejection was this rule's doing rather than a human's or another stage's.
  // `user_id IS NULL` because this is the pipeline auditing its own past decisions. An
  // account's private discard for the same reason is not this stage's to read, and certainly
  // not this stage's to delete below.
  const wasRefusedForAccess = db.prepare(
    `SELECT 1 AS hit FROM exclusion
      WHERE user_id IS NULL AND reason = 'no_public_access'
        AND key_kind = 'geohash_name' AND key = ?`,
  );

  const restored: RestoredRow[] = [];
  let stillRefused = 0;

  for (const r of rejected) {
    let tags: OsmTags;
    try {
      const parsed = JSON.parse(r.tags) as unknown;
      if (typeof parsed !== "object" || parsed === null) continue;
      tags = parsed as OsmTags;
    } catch {
      continue;
    }

    const access = tags["access"] ?? "";
    if (!RETIRED_BY_OLD_RULE.has(access)) continue;
    if (!wasRefusedForAccess.get(geohashNameKey(r.lat, r.lon, r.name))) continue;

    if (noPublicAccess(tags)) {
      stillRefused++;
      continue;
    }

    const foot = tags["foot"] ?? "";
    restored.push({
      outingId: r.id,
      name: r.name,
      wasRefusedFor: `access=${access}`,
      because:
        foot === "yes" || foot === "designated"
          ? "foot overrules access"
          : "permit is a booking, not a barrier",
      driveMinutes: r.drive_minutes,
      lookAtOnly: r.look_at_only === 1,
      wouldPublish:
        r.look_at_only === 0 && r.drive_minutes !== null && r.drive_minutes <= maxDrive,
    });
  }

  const stats: RestoreStats = {
    considered: rejected.length,
    restored: restored.length,
    stillRefused,
    wouldPublish: restored.filter((r) => r.wouldPublish).length,
    keysDeleted: 0,
    applied: opts.apply === true,
  };

  if (opts.apply === true && restored.length > 0) {
    const byId = new Map(rejected.map((r) => [r.id, r]));
    const runId = startRun(db, "facts-repair");
    try {
      tx(db, () => {
        const del = db.prepare(
          `DELETE FROM exclusion
            WHERE user_id IS NULL AND reason = 'no_public_access'
              AND key_kind = 'geohash_name' AND key = ?`,
        );
        const revive = db.prepare(
          "UPDATE outing SET status = 'candidate', updated_at = ? WHERE id = ?",
        );
        for (const r of restored) {
          const row = byId.get(r.outingId)!;
          stats.keysDeleted += Number(
            del.run(geohashNameKey(row.lat, row.lon, row.name)).changes,
          );
          revive.run(nowIso(), r.outingId);
        }
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, restored };
}
