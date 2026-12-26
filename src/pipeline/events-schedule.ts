import type { Db } from "../db/index.ts";
import { hhmm, localDay, TIME_ZONE } from "../core/time.ts";
import { EVENT_REFRESH_STAGES, refreshEvents, type RefreshSummary } from "./events-refresh.ts";
import { describeBackup, runBackup, type BackupResult, type BackupSettings } from "./backup.ts";
import {
  attentionText, COLLAPSE_NIGHTS, collapsedTowns, missedNightsText, silentTowns,
} from "./attention.ts";
import { recentTownHistory } from "./town-history.ts";
import { describeDumps, dumpSettingsFromEnv, ensureTodaysDump, runDumps, type DumpResult, type DumpSettings } from "./dumps.ts";

/**
 * The nightly event refresh, inside the server process.
 *
 * Before this the events were harvested only by hand, on the laptop, and pushed to the box;
 * nobody did it for weeks and the Termine thinned out. Now the box harvests its own, once a
 * night, and owns the `event` rows (see `src/sync/tables.ts` for the other half of that).
 *
 * The same shape as the push scheduler in `src/push/schedule.ts`: a one-minute tick in the
 * always-on container, the clock passed in so the tests never sleep. The rules:
 *
 *   - Off unless `WASGEHT_EVENTS_REFRESH` switches it on, so an existing install changes
 *     nothing until somebody decides it should.
 *   - Due once a night, at the first tick at or after `WASGEHT_EVENTS_REFRESH_AT` on the
 *     household's wall clock. A server started after that time waits for tomorrow: a
 *     restart is not a reason to hit sixty-six town servers.
 *   - One run at a time. A run still going when the next is due is skipped, and says so.
 *   - A run that throws is logged and that night is over. It is tried again the next night,
 *     never in a loop against a server that is already refusing us.
 *   - The database backup (`backup.ts`) shares the slot: after the refresh when both are on,
 *     on its own when only `WASGEHT_BACKUP_DIR` is set. A refresh that crashed does not
 *     cancel the backup, and a failed backup never touches the refresh.
 *   - The open-data dumps (`dumps.ts`) come last in the slot when `WASGEHT_DUMPS=on`, whether
 *     or not the refresh and the backup are on. A failed dump is an error line, nothing more:
 *     yesterday's download stays up and the night's notice is not about it.
 *   - The night ends with one decision (`attention.ts`): if a stage failed, the backup failed
 *     or a calendar went quiet, ONE notice goes to the admins. Nothing when all is fine, and a
 *     notice that cannot be delivered never fails the night.
 *   - A server that starts and finds the last finished night more than 36 hours back says so,
 *     because the nights that did not run could not.
 */

export type RefreshSettings = { enabled: boolean; at: string };

const DEFAULT_AT = "03:30";
const ON = new Set(["on", "1", "true", "yes"]);

/**
 * Read the two settings. A malformed time is an error the caller logs, and the default is
 * used instead: one bad entry must not keep the server, or the refresh, from starting.
 */
export function refreshSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): { settings: RefreshSettings; error?: string } {
  const enabled = ON.has((env["WASGEHT_EVENTS_REFRESH"] ?? "").trim().toLowerCase());
  const raw = env["WASGEHT_EVENTS_REFRESH_AT"]?.trim();
  if (!raw) return { settings: { enabled, at: DEFAULT_AT } };

  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) {
    return { settings: { enabled, at: `${m[1]!.padStart(2, "0")}:${m[2]}` } };
  }
  return {
    settings: { enabled, at: DEFAULT_AT },
    error:
      `WASGEHT_EVENTS_REFRESH_AT is "${raw}", which is not a time like 03:30; ` +
      `using ${DEFAULT_AT} instead`,
  };
}

export type TickOutcome = "off" | "waiting" | "started" | "skipped";

type Deps = {
  run?: (db: Db) => Promise<RefreshSummary>;
  /** The nightly backup. Absent means `WASGEHT_BACKUP_DIR` is unset. Must not throw. */
  backup?: (now: Date) => Promise<BackupResult>;
  /** The open-data dumps. Absent means `WASGEHT_DUMPS` is not on. Must not throw. */
  dumps?: (now: Date) => Promise<DumpResult>;
  /** Delivers the night's notice. Default: a warning in the log. Must not throw. */
  alert?: (text: string) => Promise<void>;
  log?: (line: string) => void;
  /** For what an operator must act on: a failed backup, a calendar gone quiet. */
  logError?: (line: string) => void;
  timeZone?: string;
};

const elapsed = (ms: number): string =>
  ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;

/** One line for the container log: every stage, its numbers, and why a failed one failed. */
export function describeRefresh(summary: RefreshSummary): string {
  const parts = summary.stages.map((s) =>
    s.status === "ok"
      ? `${s.command} ok (${Object.entries(s.counts).map(([k, v]) => `${k} ${v}`).join(", ")})`
      : `${s.command} failed: ${s.error ?? "no message"}`,
  );
  return `events refresh: done in ${elapsed(summary.ms)}${summary.ok ? "" : " WITH FAILURES"} — ${parts.join("; ")}`;
}

export function eventsRefreshScheduler(db: Db, settings: RefreshSettings, deps: Deps = {}) {
  const run = deps.run ?? ((db: Db) => refreshEvents(db, EVENT_REFRESH_STAGES, "nightly"));
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const alert = deps.alert ?? (async (text: string) => console.warn(`attention: ${text}`));
  const timeZone = deps.timeZone ?? TIME_ZONE;

  /** The local day whose slot is used up; null until the first tick has looked at the clock. */
  let handledDay: string | null = null;
  let running: Promise<void> | null = null;

  const tick = (now: Date): TickOutcome => {
    if (!settings.enabled && !deps.backup && !deps.dumps) return "off";
    const day = localDay(now, timeZone);
    const time = hhmm(now, timeZone);

    if (handledDay === null) {
      // First look: if today's slot is already behind us, it belongs to whoever ran before
      // this process did. Wait for tomorrow's.
      handledDay = time >= settings.at ? day : "";
      return "waiting";
    }
    if (handledDay === day || time < settings.at) return "waiting";

    // The slot is spent whatever happens next, so a failure cannot turn into a retry loop.
    handledDay = day;
    if (running) {
      log(`events refresh: skipped the ${settings.at} run — the previous one is still running`);
      return "skipped";
    }

    // The step in hand, so an error nobody expected still says where it came from.
    let step = "refresh";
    running = (async () => {
      try {
        let summary: RefreshSummary | null = null;
        let crashed: string | null = null;
        if (settings.enabled) {
          log(`events refresh: started (${settings.at} ${timeZone})`);
          try {
            summary = await run(db);
            log(describeRefresh(summary));
          } catch (err) {
            const cause = err instanceof Error && err.cause ? ` (caused by: ${String(err.cause)})` : "";
            crashed = `${err instanceof Error ? err.message : String(err)}${cause}`;
            log(`events refresh: crashed — ${crashed}; next try tomorrow`);
          }
        }
        let backup: BackupResult | null = null;
        step = "backup";
        if (deps.backup) {
          backup = await deps.backup(now).catch(
            (err: unknown): BackupResult => ({ ok: false, dir: "?", error: String(err) }),
          );
          (backup.ok ? log : logError)(describeBackup(backup));
        }

        step = "dumps";
        if (deps.dumps) {
          const dumps = await deps.dumps(now).catch(
            (err: unknown): DumpResult => ({ ok: false, dir: "?", error: String(err) }),
          );
          (dumps.ok ? log : logError)(describeDumps(dumps));
        }

        step = "attention";
        const silent: string[] = [];
        const collapsed: string[] = [];
        for (const kind of ["towns", "venues"] as const) {
          if (!summary?.[kind]) continue;
          try {
            const history = recentTownHistory(db, COLLAPSE_NIGHTS, kind);
            silent.push(...silentTowns(history));
            collapsed.push(...collapsedTowns(history));
          } catch (err) {
            logError(`attention: could not read the run history — ${(err as Error).message}`);
          }
        }
        const text = attentionText({ summary, crashed, backup, silent, collapsed });
        if (text) await alert(text).catch((err: unknown) => logError(`attention: ${String(err)} — ${text}`));
      } catch (err) {
        // Every step above handles its own failures; this is for the one nobody foresaw. An
        // unhandled rejection would end the server, and the night is not worth that.
        logError(`nightly ${step}: unexpected error — ${err instanceof Error ? err.message : String(err)}; next try tomorrow`);
      } finally {
        running = null;
      }
    })();
    return "started";
  };

  /** Resolves when no run is in flight. For tests, and for anything that wants to wait. */
  const idle = async (): Promise<void> => {
    while (running) await running;
  };

  return { tick, idle };
}

/** Said once per start, in the background: a notice must not hold up or end the server. */
function warnOfMissedNights(db: Db, alert: (text: string) => Promise<void> = async (text) => console.warn(`attention: ${text}`)): void {
  try {
    const text = missedNightsText(db, new Date());
    if (text) alert(text).catch((err: unknown) => console.error(`attention: ${String(err)} — ${text}`));
  } catch (err) {
    console.error(`attention: could not read the run history — ${(err as Error).message}`);
  }
}

const TICK_MS = 60_000;

/**
 * Start the one-minute tick. `unref()` so the timer never keeps the process alive alone.
 *
 * The dumps are read from the environment when the caller does not pass them, and with them on
 * today's are written at once if they are missing, so a fresh install has a download before its
 * first night.
 */
export function startEventsRefresh(
  db: Db,
  settings: RefreshSettings,
  backup: BackupSettings = { dir: null, keep: 14 },
  alert?: (text: string) => Promise<void>,
  dumps: DumpSettings = dumpSettingsFromEnv(),
): NodeJS.Timeout | null {
  const dir = backup.dir;
  if (dumps.enabled) {
    console.log(`dumps: nightly at ${settings.at} into ${dumps.dir}`);
    if (!dumps.origin) console.warn("dumps: APP_ORIGIN is not set — the links in the dumps are relative and carry no source");
    void ensureTodaysDump(db, dumps.dir, new Date(), dumps.origin).then((result) => {
      if (result) (result.ok ? console.log : console.error)(describeDumps(result));
    });
  }
  if (!settings.enabled && dir === null && !dumps.enabled) return null;
  const scheduler = eventsRefreshScheduler(db, settings, {
    ...(dir !== null ? { backup: (now: Date) => runBackup(db, { dir, keep: backup.keep }, now) } : {}),
    ...(dumps.enabled ? { dumps: (now: Date) => runDumps(db, dumps, now) } : {}),
    ...(alert ? { alert } : {}),
  });
  if (settings.enabled) warnOfMissedNights(db, alert);
  scheduler.tick(new Date());
  const timer = setInterval(() => scheduler.tick(new Date()), TICK_MS);
  timer.unref();
  return timer;
}
