import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import {
  type AnchorRow,
  derivedTags,
  lookAtOnlyAfterTags,
  standsOnlyAsEarthwork,
  summarySaysGone,
  writeDerivedTags,
} from "./cluster.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Re-derive the payoff and theme tags clustering wrote, for every outing, without re-clustering.
 *
 * `cluster` builds the same tags on its next run, but a full re-cluster also re-picks names,
 * coordinates and members, and that is more than a tag fix should move. This reads each
 * outing's own anchor and the members already linked to it (`anchor` and `payoff` roles — the
 * ones `cluster` linked), runs `derivedTags` over them, and rewrites only the rows clustering
 * owns: evidence `kind/name evidence at clustering` or `cluster:...`.
 *
 * What it never touches: a tag a person set (`evidence IS NULL` or `human:`), a tag a named
 * source stated (`towers`), any field layer, visits, snoozes, ratings, lists, status or the
 * outing's id. `look_at_only` is recomputed, because it is a function of the payoff tags and
 * leaving it stale would publish a card with no payoff; `publish` decides what that means for
 * the deck on its next run. Running it twice changes nothing the second time.
 */
export type TagsRepairStats = {
  outings: number;
  changedOutings: number;
  tagsRemoved: number;
  tagsAdded: number;
  lookAtOnlyOn: number;
  lookAtOnlyOff: number;
  /** No anchor link, or the anchor POI is gone: nothing to derive from, left as it is. */
  noMainPlace: number;
};

export type TagsRepairResult = {
  stats: TagsRepairStats;
  /** tag key -> [count before, count after], every evidence included. */
  counts: Map<string, [number, number]>;
  /** tag key -> outings that lost it, for the dry-run printout. */
  removed: Map<string, Array<{ outingId: number; name: string; status: string }>>;
};

const countTags = (db: Db): Map<string, number> =>
  new Map(
    (
      db
        .prepare(
          `SELECT t.key, count(ot.outing_id) AS n FROM tag t
             LEFT JOIN outing_tag ot ON ot.tag_id = t.id
            WHERE t.kind IN ('payoff', 'theme') GROUP BY t.key ORDER BY t.key`,
        )
        .all() as Array<{ key: string; n: number }>
    ).map((r) => [r.key, Number(r.n)]),
  );

/** Thrown to roll a dry run back after it has been measured. */
class DryRun extends Error {}

export function repairTags(db: Db, opts: { apply?: boolean } = {}): TagsRepairResult {
  const stats: TagsRepairStats = {
    outings: 0,
    changedOutings: 0,
    tagsRemoved: 0,
    tagsAdded: 0,
    lookAtOnlyOn: 0,
    lookAtOnlyOff: 0,
    noMainPlace: 0,
  };
  const removed = new Map<string, Array<{ outingId: number; name: string; status: string }>>();
  const before = countTags(db);
  let after = before;
  const runId = opts.apply ? startRun(db, "tags-repair") : null;

  const outings = db
    .prepare(
      `SELECT o.id, o.name, o.status, o.summary, o.look_at_only, op.poi_id AS anchor_id
         FROM outing o
         LEFT JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
        ORDER BY o.id`,
    )
    .all() as Array<{
    id: number;
    name: string;
    status: string;
    summary: string | null;
    look_at_only: number;
    anchor_id: number | null;
  }>;
  const membersOf = db.prepare(
    `SELECT p.id, p.source_kind, p.external_id, p.name, p.name_norm, p.lat, p.lon, p.kind, p.tags
       FROM outing_poi op JOIN poi p ON p.id = op.poi_id
      WHERE op.outing_id = ? AND op.role IN ('anchor', 'payoff')`,
  );
  const setLook = db.prepare(`UPDATE outing SET look_at_only = ?, updated_at = ? WHERE id = ?`);

  try {
    tx(db, () => {
      const now = nowIso();
      for (const o of outings) {
        stats.outings++;
        const members = membersOf.all(o.id) as AnchorRow[];
        const primary = members.find((m) => m.id === o.anchor_id);
        if (!primary) {
          stats.noMainPlace++;
          continue;
        }
        const derived = derivedTags(primary, members, {
          summaryGone: summarySaysGone(o.summary) || standsOnlyAsEarthwork(o.summary, primary.kind),
        });
        const change = writeDerivedTags(db, o.id, derived.tags);
        for (const key of change.removed) {
          let list = removed.get(key);
          if (!list) removed.set(key, (list = []));
          list.push({ outingId: o.id, name: o.name, status: o.status });
        }
        stats.tagsRemoved += change.removed.length;
        stats.tagsAdded += change.added.length;

        // The same rule `cluster` uses: any payoff counts, a hand-set or `towers` one included.
        const look = lookAtOnlyAfterTags(db, o.id, derived.memorial) ? 1 : 0;
        if (look !== o.look_at_only) {
          setLook.run(look, now, o.id);
          if (look === 1) stats.lookAtOnlyOn++;
          else stats.lookAtOnlyOff++;
        }
        if (change.removed.length + change.added.length > 0 || look !== o.look_at_only) {
          stats.changedOutings++;
        }
      }
      after = countTags(db);
      if (!opts.apply) throw new DryRun();
    });
  } catch (err) {
    if (!(err instanceof DryRun)) {
      if (runId !== null) finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }
  if (runId !== null) finishRun(db, runId, "ok", stats);

  const counts = new Map<string, [number, number]>();
  for (const [key, n] of before) counts.set(key, [n, after.get(key) ?? 0]);
  return { stats, counts, removed };
}
