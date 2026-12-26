import type { Db } from "../db/index.ts";
import { finishRun, startRun } from "./run.ts";
import { repairTags } from "./stages/tags-repair.ts";
import { harvestEvents, type TownResult } from "./stages/harvest-events.ts";
import { harvestVenueEvents } from "./stages/harvest-venue-events.ts";
import { judgeEventFamily } from "./stages/events-family.ts";
import { geocodeEventVenues } from "./stages/events-geocode.ts";
import { assignEventHosts } from "./stages/events-hosts.ts";
import { fetchEventDetails } from "./stages/events-detail.ts";

/**
 * The whole event refresh, in the order `docs/pipeline.md` runs it by hand.
 *
 * This is what the server runs every night (`events-schedule.ts`) and what
 * `pipeline events:refresh` runs at the keyboard. It needs no secret: Nominatim and OSRM are
 * public and rate-limited inside their stages, and `events:detail` uses the cloud model only
 * when `OLLAMA_CLOUD_KEY` is set.
 *
 * Unlike a `run` lane, a failed stage does NOT stop the ones after it. A lane stops because
 * continuing past a failed harvest strands anchors; nothing here strands anything. Every
 * later stage works over the event rows already stored, so after a failed harvest it judges,
 * geocodes and illustrates yesterday's rows — which is exactly what a re-run would do anyway.
 * No stage here depends on another having succeeded, so none is ever skipped.
 */

export type RefreshStage = {
  command: string;
  run: (db: Db) => Promise<object> | object;
};

/**
 * The harvests' page cache, for this refresh only. The stages keep 24 h for their own commands;
 * with a 24 h schedule that let a page fetched at 03:34:12 count as fresh at 03:34:09 the next
 * night, so about half the towns were silently not read. Twelve hours is below any schedule
 * period and above a re-run the same night.
 */
export const REFRESH_HARVEST = { maxAgeMs: 12 * 60 * 60 * 1000 } as const;

export const EVENT_REFRESH_STAGES: readonly RefreshStage[] = [
  { command: "harvest:events", run: (db) => harvestEvents(db, REFRESH_HARVEST) },
  { command: "harvest:venue-events", run: (db) => harvestVenueEvents(db, REFRESH_HARVEST) },
  { command: "events:family", run: (db) => judgeEventFamily(db) },
  { command: "events:geocode", run: (db) => geocodeEventVenues(db) },
  { command: "events:hosts", run: (db) => assignEventHosts(db) },
  { command: "events:detail", run: (db) => fetchEventDetails(db) },
];

export type StageOutcome = {
  command: string;
  status: "ok" | "failed";
  ms: number;
  /** The stage's own top-level numbers; nested breakdowns stay in the stage's run row. */
  counts: Record<string, number>;
  error?: string;
};

export type RefreshSummary = {
  ok: boolean;
  ms: number;
  stages: StageOutcome[];
  /**
   * Per-town results of the municipal harvest, copied from its stats so the run history holds
   * them: `attention.ts` compares tonight with the nights before. Absent when that stage failed.
   */
  towns?: TownResult[];
  /** The same for the venue calendars. Its own list: either harvest can fail without the other. */
  venues?: TownResult[];
  /**
   * Who started it: the server's nightly slot, or a person at the keyboard. Only nightly runs
   * are "nights" for the quiet-calendar rule; a manual run in between must not count as one.
   */
  trigger: "nightly" | "manual";
};

const numbersOf = (stats: object): Record<string, number> =>
  Object.fromEntries(
    Object.entries(stats).filter((e): e is [string, number] => typeof e[1] === "number"),
  );

/** The message, and the `cause` behind it: `cachedFetch` puts the real reason there. */
const describe = (err: unknown): string =>
  err instanceof Error
    ? `${err.message}${err.cause ? ` (caused by: ${String(err.cause)})` : ""}`
    : String(err);

/**
 * Re-derive clustering's place tags once a night, on the server.
 *
 * Not an event stage, and nothing about Termine depends on it. It is here because this is the
 * one job the server runs on its own: a push re-derives tags after it prunes `outing_tag`, and a
 * push that died between `outing` and `outing_tag`, or a `--only outing` push, never got there.
 * Local, idempotent, under a second. Quiet unless it changed something; a failure is logged with
 * its cause and never fails the refresh.
 */
function healPlaceTags(db: Db): void {
  try {
    const { stats } = repairTags(db, { apply: true });
    if (stats.changedOutings > 0) {
      console.log(
        `events-refresh: place tags re-derived — ${stats.changedOutings} outings changed, ` +
          `${stats.tagsRemoved} removed, ${stats.tagsAdded} added`,
      );
    }
  } catch (err) {
    console.error(`events-refresh: re-deriving place tags failed: ${describe(err)}`);
  }
}

export async function refreshEvents(
  db: Db,
  stages: readonly RefreshStage[] = EVENT_REFRESH_STAGES,
  trigger: RefreshSummary["trigger"] = "manual",
): Promise<RefreshSummary> {
  const started = Date.now();
  // A row of its own, besides the one each stage writes: it is the only record of a stage
  // that failed before it could open its own (an upstream held by somebody else, say).
  const runId = startRun(db, "events-refresh");
  const outcomes: StageOutcome[] = [];
  let towns: TownResult[] | undefined;
  let venues: TownResult[] | undefined;

  for (const stage of stages) {
    const t0 = Date.now();
    try {
      const stats = await stage.run(db);
      if ("byTown" in stats && Array.isArray(stats.byTown)) towns = stats.byTown as TownResult[];
      if ("byVenue" in stats && Array.isArray(stats.byVenue)) venues = stats.byVenue as TownResult[];
      outcomes.push({ command: stage.command, status: "ok", ms: Date.now() - t0, counts: numbersOf(stats) });
    } catch (err) {
      outcomes.push({
        command: stage.command,
        status: "failed",
        ms: Date.now() - t0,
        counts: {},
        error: describe(err),
      });
    }
  }

  healPlaceTags(db);

  const failed = outcomes.filter((o) => o.status === "failed");
  const summary: RefreshSummary = {
    ok: failed.length === 0,
    ms: Date.now() - started,
    stages: outcomes,
    ...(towns ? { towns } : {}),
    ...(venues ? { venues } : {}),
    trigger,
  };
  finishRun(
    db,
    runId,
    summary.ok ? "ok" : "failed",
    summary,
    failed.length > 0 ? failed.map((f) => `${f.command}: ${f.error}`).join("\n") : undefined,
  );
  return summary;
}
