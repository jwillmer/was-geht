import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { finishRun, startRun } from "../run.ts";
import { RETIRED_VERDICT } from "./events-retire.ts";
import { FAMILY_OPEN, judgeEvent } from "../event-family.ts";

/**
 * Write the family verdict onto every harvested event.
 *
 * Separate from `harvest-events` on purpose. The rule in `event-family.ts` will be edited
 * again — it has already been corrected six times against real rows — and re-judging 2 490
 * events must not mean re-fetching 63 town calendars. This stage touches no network at all,
 * holds no upstream, and is safe to run as often as the rule changes.
 *
 * WHAT IT WRITES. `family_ok` takes 1, 0 or NULL, and NULL is the common answer rather than a
 * failure: 1 615 of 2 534 upcoming events do not say enough for anyone to judge them from what
 * the source published, and ADR 0002 is explicit that a rule which cannot tell two cases apart
 * must decline both. `family_verdict` records WHY in the same breath, so an audit reads
 * `for seniors` or `stated minimum age 8` rather than a bare zero.
 *
 * The measured position, over every row rather than a sample: 637 refused, 282 accepted, and
 * of the accepted, 7 rows are wrong — the 144 distinct municipal titles were all read (97%),
 * and so were all 15 acceptances from the Freilichtmuseum Beuren, which are right by the
 * museum's own audience line. One of those 15 is sold out and says so in `signup`; that is a
 * dud the READ path has to drop, not a family judgement.
 *
 * OPEN TO EVERYONE. `family_ok = 2` is the third positive answer: no audience stated, nothing
 * ruling it out, and a kind of event a family goes to by nature — the Weihnachtsmarkt. It is
 * written only where the rule would otherwise say NULL, and it never replaces a 0 or a 1 already
 * on the row: another stage (a town's own categories) may have decided what the keyword rule
 * cannot see, and an open kind is weaker evidence than either.
 *
 * WHAT IT DOES NOT TOUCH. `outing_id` for a MUNICIPAL event: attaching one by coordinate
 * measured 59% wrong on the destination.one pool and is not coming back. A venue calendar
 * carries an `outing_id` written by `harvest-venue-events`, where the config names the outing
 * and nothing is matched.
 */

export type FamilyJudgeStats = {
  considered: number;
  accepted: number;
  /** Open to everyone by its kind; shown as "Für alle". */
  open: number;
  refused: number;
  undecided: number;
  changed: number;
  /** Accepted AND still to come, which is the only count the deck can actually use. */
  acceptedUpcoming: number;
  /** Open AND still to come. */
  openUpcoming: number;
};

type Row = {
  id: number;
  title: string;
  summary: string | null;
  audience: string | null;
  organizer: string | null;
  starts_at: string | null;
  all_day: number | null;
  family_ok: number | null;
  family_verdict: string | null;
};

export function judgeEventFamily(db: Db, opts: { onlyNull?: boolean } = {}): FamilyJudgeStats {
  const stats: FamilyJudgeStats = {
    considered: 0,
    accepted: 0,
    open: 0,
    refused: 0,
    undecided: 0,
    changed: 0,
    acceptedUpcoming: 0,
    openUpcoming: 0,
  };

  const runId = startRun(db, "events-family");
  try {
    // `--only-null` exists for the cheap case of judging a fresh harvest without rewriting
    // rows a previous run already settled. The default re-judges everything, because the
    // usual reason to run this stage at all is that the rule itself changed.
    //
    // A RETIRED row is never re-judged: its calendar left the config and only a bookmark keeps it.
    const where = opts.onlyNull
      ? "WHERE family_ok IS NULL AND family_verdict IS NULL"
      : `WHERE family_verdict IS NULL OR family_verdict <> '${RETIRED_VERDICT}'`;
    const rows = db
      .prepare(
        `SELECT id, title, summary, audience, organizer, starts_at, all_day, family_ok, family_verdict
           FROM event ${where}`,
      )
      .all() as Row[];

    const update = db.prepare(
      "UPDATE event SET family_ok = ?, family_verdict = ? WHERE id = ?",
    );

    tx(db, () => {
      for (const row of rows) {
        let verdict = judgeEvent(row);
        // An open kind never downgrades a decision already on the row. See the header.
        if (verdict.ok === "open" && (row.family_ok === 0 || row.family_ok === 1)) {
          verdict = { ok: row.family_ok === 1, reason: row.family_verdict };
        }
        const ok =
          verdict.ok === null ? null : verdict.ok === "open" ? FAMILY_OPEN : verdict.ok ? 1 : 0;

        stats.considered++;
        if (ok === 1) stats.accepted++;
        else if (ok === FAMILY_OPEN) stats.open++;
        else if (ok === 0) stats.refused++;
        else stats.undecided++;

        if (ok !== row.family_ok || verdict.reason !== row.family_verdict) {
          update.run(ok, verdict.reason, row.id);
          stats.changed++;
        }
      }
    });

    const upcoming = (familyOk: number): number =>
      (
        db
          .prepare(
            "SELECT count(*) AS n FROM event WHERE family_ok = ? AND substr(starts_at, 1, 10) >= date('now')",
          )
          .get(familyOk) as { n: number }
      ).n;
    stats.acceptedUpcoming = upcoming(1);
    stats.openUpcoming = upcoming(FAMILY_OPEN);

    finishRun(db, runId, "ok", { ...stats, at: nowIso() });
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}
