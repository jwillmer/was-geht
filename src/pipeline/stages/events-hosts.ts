import type { Db } from "../../db/index.ts";
import { tx } from "../../db/index.ts";
import { hostIdOf } from "../../core/hosts.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Write down which organiser each event belongs to, so SQL can join on it.
 *
 * `hostIdOf` has always been able to answer this, but it is TypeScript reading two JSON
 * registries and the event image ladder needs the answer inside a join. Before migration 0020
 * the ladder joined `image.host_key = e.organizer`, which reached 12% of the upcoming rows and
 * mis-bound the ones it did reach: 11 organiser strings are reused by different bodies in two
 * to six municipalities, so `Schwäbischer Albverein` in Owen and in Markgröningen were one key.
 *
 * No network, no model, no heuristic — the key is derived from `source_kind`, `municipality`
 * and `outing_id`, all of which come from a config row a human wrote. That is what makes it
 * survive a re-harvest and makes two organisers unable to collide.
 *
 * A NULL result is written as NULL and left alone. `hostIdOf` returns null for a source family
 * whose config row has been removed, and the read path must fall through to "no picture" —
 * never to whichever town happens to sort next.
 */
export type EventHostStats = {
  seen: number;
  /** Rows whose key changed, including first-time fills. */
  written: number;
  /** Rows `hostIdOf` could not place: no config row for that source family. */
  unplaced: number;
  /** Distinct host keys now in use. */
  hosts: number;
};

type Row = {
  id: number;
  source_kind: string | null;
  municipality: string | null;
  outing_id: number | null;
  organizer: string | null;
  host_key: string | null;
};

export function assignEventHosts(db: Db, opts: { limit?: number } = {}): EventHostStats {
  const stats: EventHostStats = { seen: 0, written: 0, unplaced: 0, hosts: 0 };
  const runId = startRun(db, "events-hosts");
  try {
    const rows = db
      .prepare(
        `SELECT id, source_kind, municipality, outing_id, organizer, host_key
           FROM event
          ORDER BY id
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all() as Row[];

    const update = db.prepare("UPDATE event SET host_key = ? WHERE id = ?");
    tx(db, () => {
      for (const row of rows) {
        stats.seen += 1;
        const key = hostIdOf(row.source_kind, row.municipality, row.outing_id, row.organizer);
        if (key === null) stats.unplaced += 1;
        // Re-running must be free, and it must also be able to CORRECT a key: an event whose
        // organizer was filled in later can move from the Gemeinde to the venue that signed
        // it, which is the whole point of `claimedBy`.
        if (key !== row.host_key) {
          update.run(key, row.id);
          stats.written += 1;
        }
      }
    });

    stats.hosts = (db
      .prepare("SELECT COUNT(DISTINCT host_key) n FROM event WHERE host_key IS NOT NULL")
      .get() as { n: number }).n;

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
