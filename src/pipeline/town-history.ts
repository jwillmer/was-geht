import type { Db } from "../db/index.ts";
import type { TownResult } from "./stages/harvest-events.ts";

/**
 * What each calendar delivered on the nights before, and what is usual for it.
 *
 * Two readers: `attention.ts` tells a person when a calendar went quiet, and the harvest refuses
 * to believe that Termine were withdrawn when their calendar delivered far less than it does.
 */

/** Which list of a refresh's summary: the towns' calendars or the venues'. */
export type CalendarKind = "towns" | "venues";

/**
 * The per-calendar results of the last `n` nightly refreshes that have them, newest first.
 *
 * A refresh whose harvest failed has no per-town results and is skipped rather than read as
 * "every town delivered nothing": the failed stage is already its own reason for a notice.
 * Only the server's nightly runs count: a manual `events:refresh` during the day is not a
 * night, and counting it would let it become the silent second night that never notifies.
 */
export function recentTownHistory(db: Db, n = 3, kind: CalendarKind = "towns"): TownResult[][] {
  const rows = db
    .prepare(
      `SELECT stats FROM pipeline_run
        WHERE stage = 'events-refresh' AND finished_at IS NOT NULL AND stats IS NOT NULL
        ORDER BY id DESC LIMIT 30`,
    )
    .all() as Array<{ stats: string }>;
  const out: TownResult[][] = [];
  for (const row of rows) {
    let towns: unknown;
    try {
      const stats = JSON.parse(row.stats) as { towns?: unknown; venues?: unknown; trigger?: unknown };
      if (stats.trigger !== "nightly") continue;
      towns = stats[kind];
    } catch {
      continue;
    }
    if (Array.isArray(towns)) out.push(towns as TownResult[]);
    if (out.length === n) break;
  }
  return out;
}

/** How many nights "usual" looks back over, and how few still make a usual. */
export const USUAL_NIGHTS = 7;
const MIN_USUAL_NIGHTS = 3;

/** One calendar's result on one night, or undefined when it was not read then. */
export const resultOf = (night: readonly TownResult[] | undefined, town: string): TownResult | undefined =>
  night?.find((t) => t.town === town);

/**
 * The median of what this calendar delivered on the given nights, or null when fewer than three
 * of them were read. A night that failed says nothing about how much the calendar holds.
 */
export function usualCount(
  nights: readonly TownResult[][],
  town: string,
  count: "events" | "upcoming" = "events",
): number | null {
  const counts = nights
    .slice(0, USUAL_NIGHTS)
    .flatMap((night) => {
      const r = resultOf(night, town);
      return r && (r.outcome === "ok" || r.outcome === "cached") && r[count] !== undefined ? [r[count]] : [];
    })
    .sort((a, b) => a - b);
  if (counts.length < MIN_USUAL_NIGHTS) return null;
  const mid = counts.length >> 1;
  return counts.length % 2 === 1 ? counts[mid]! : (counts[mid - 1]! + counts[mid]!) / 2;
}
