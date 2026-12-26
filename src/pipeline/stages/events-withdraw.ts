import type { Db } from "../../db/index.ts";
import { dayOf } from "../../core/events.ts";
import { instantOf, localDay } from "../../core/time.ts";
import type { TownResult } from "./harvest-events.ts";
import { usualCount } from "../town-history.ts";
import { titleNorm, type Coverage } from "../sources/municipal-events.ts";
import { RETIRED_VERDICT } from "./events-retire.ts";

/**
 * Notice the Termine a calendar no longer lists.
 *
 * A cancelled Termin is often simply taken off the page, and a moved one comes back as a new row
 * while the old date stays here: komm.ONE and Contao put the start time into the record's id. On
 * 2026-12-26 five of 75 live rows in Ludwigsburg and Esslingen were such left-overs, one of them
 * on a day a month before the real one.
 *
 * SILENCE IS WEAK EVIDENCE, so every condition here is a reason to do nothing:
 *
 *   - only after a read of the whole calendar that came from its server: no failed page, no page
 *     robots.txt withheld, no cached copy;
 *   - only when the calendar delivered at least half of what is usual for it (the median of its
 *     recent nights), so a template change cannot empty a town. No history, no conclusion;
 *   - only Termine that start after today and BEFORE the last day the read reached. A feed that
 *     stops at some date has said nothing about what comes after it;
 *   - only at the second such read, at least `BETWEEN_READS_MS` after the first.
 *
 * Nothing is deleted. The mark comes off when the calendar lists the Termin again (the harvests'
 * upserts clear both columns), and bookmarks stay where they are.
 */

/** Less than a night, so two nightly runs count and a re-run the same night does not. */
const BETWEEN_READS_MS = 20 * 60 * 60 * 1000;

export type CalendarRead = {
  /** `event.source_kind` of the calendar's rows. */
  sourceKind: string;
  /** What its rows' `external_id` starts with: `Ludwigsburg#`, `3984#`. */
  prefix: string;
  /** Every record of this read, over or not, with ids as the source gives them, in its order. */
  events: ReadonlyArray<{ externalId: string; title: string; startsAt: string }>;
  coverage: Coverage;
  /** This read as the run history will hold it. */
  result: TownResult;
  /** The nights before, newest first. */
  history: readonly TownResult[][];
};

/** The day this read speaks for, exclusive, or null when it proves nothing. */
function coveredUntil(read: CalendarRead, today: string): string | null {
  const { result, history, coverage } = read;
  if (result.outcome !== "ok" || coverage === "broken" || read.events.length === 0) return null;
  for (const count of ["events", "upcoming"] as const) {
    const usual = usualCount(history, result.town, count);
    // `upcoming` has no history on the first nights after it was introduced; `events` must.
    if (usual === null && count === "events") return null;
    if (usual !== null && (result[count] ?? 0) < usual / 2) return null;
  }
  const days = read.events.map((e) => dayOf(e.startsAt)).filter((d) => d > today);
  // A list that was left before its end covers a span only if it is in date order. One pinned
  // Termin far ahead would otherwise vouch for every page behind it.
  if (coverage === "partial" && days.some((d, i) => i > 0 && d < days[i - 1]!)) return null;
  return days.reduce<string | null>((last, d) => (last === null || d > last ? d : last), null);
}

export function markWithdrawn(db: Db, read: CalendarRead, now: Date): number {
  const today = localDay(now);
  const until = coveredUntil(read, today);
  if (until === null) return 0;

  const listed = new Set(read.events.map((e) => `${read.prefix}${e.externalId}`));
  // To the minute: a Termin that moved from two o'clock to eleven is not the one on the card.
  const termin = (title: string, startsAt: string): string => `${titleNorm(title)}@${instantOf(startsAt)?.getTime()}`;
  const stillOn = new Set(read.events.map((e) => termin(e.title, e.startsAt)));
  const rows = db
    .prepare(
      `SELECT e.id, e.external_id, e.title, e.starts_at, e.missing_since,
              EXISTS (SELECT 1 FROM event_bookmark b WHERE b.event_id = e.id) AS bookmarked
         FROM event e
        WHERE e.source_kind = ? AND substr(e.external_id, 1, ?) = ? AND e.withdrawn_at IS NULL
          AND coalesce(e.family_verdict, '') <> ?`,
    )
    .all(read.sourceKind, read.prefix.length, read.prefix, RETIRED_VERDICT) as Array<{
      id: number; external_id: string; title: string; starts_at: string;
      missing_since: string | null; bookmarked: number;
    }>;

  const suspect = db.prepare("UPDATE event SET missing_since = ? WHERE id = ?");
  const withdraw = db.prepare("UPDATE event SET withdrawn_at = ? WHERE id = ?");
  let withdrawn = 0;
  for (const row of rows) {
    const day = dayOf(row.starts_at);
    if (listed.has(row.external_id) || day <= today || day >= until) continue;
    if (row.missing_since === null) {
      suspect.run(now.toISOString(), row.id);
      continue;
    }
    if (now.getTime() - Date.parse(row.missing_since) < BETWEEN_READS_MS) continue;
    // The same Termin under a new id takes place. The old row goes, unless a bell hangs on it:
    // telling that family it is gone from the calendar would be wrong.
    if (row.bookmarked === 1 && stillOn.has(termin(row.title, row.starts_at))) continue;
    withdraw.run(now.toISOString(), row.id);
    withdrawn++;
  }
  return withdrawn;
}
