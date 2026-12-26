import type { Db } from "../db/index.ts";
import type { VapidKeys } from "../push/crypto.ts";
import { fanOut } from "../push/send.ts";
import { listSubscriptions } from "../push/subscriptions.ts";
import type { BackupResult } from "./backup.ts";
import type { RefreshSummary } from "./events-refresh.ts";
import type { TownResult } from "./stages/harvest-events.ts";
import { resultOf, USUAL_NIGHTS, usualCount } from "./town-history.ts";
import { localNow } from "../core/time.ts";

/**
 * After each nightly run: does anything need a person?
 *
 * Before this a failed or crashed run wrote one log line nobody reads, and a town whose
 * calendar returned nothing counted as a success. One town was silent from 2026-09-02 with
 * nobody noticing. So the night ends with ONE decision and at most one notice:
 *
 *   - a stage failed, or the refresh crashed;
 *   - the backup failed;
 *   - a calendar that delivered events now delivered none for the SECOND night in a row. Two,
 *     because one empty night is a town between seasons or a server down for an hour, and a
 *     notice that cries wolf gets ignored. Said once, on the night it becomes two; a town that
 *     never delivered anything is not news;
 *   - a calendar that still answers but lost most of its events, by the same two-night rule. A
 *     broken pager or a page of last year's dates parses perfectly, so only the count shows it.
 *
 * All of that is said from inside the night, so a night that never came says nothing. The one
 * place left to notice it is the next start of the server: `missedNightsText`.
 *
 * The notice goes by web push to the admins' phones — the sentinel owner row and the accounts
 * named in `WASGEHT_ADMIN_EMAILS` — and nowhere else: the family does not need to read about
 * a calendar parser. Without push it is logged as a warning, with the same text.
 */

export type NightResult = {
  /** Null when the refresh is switched off or crashed before returning. */
  summary: RefreshSummary | null;
  /** The crash message, when the refresh threw. */
  crashed: string | null;
  /** Null when the backup is switched off. */
  backup: BackupResult | null;
  /** From `silentTowns`. */
  silent: string[];
  /** From `collapsedTowns`. */
  collapsed: string[];
};

/**
 * Towns that delivered events, then nothing two nights running — tonight being the second.
 * `history` is newest first. A town missing from a night (not configured, `--only` run) is
 * not counted as silent on it.
 */
export function silentTowns(history: readonly TownResult[][]): string[] {
  const [tonight, lastNight, before] = history;
  if (!tonight || !lastNight || !before) return [];
  return tonight.map((t) => t.town).filter((town) => {
    const nights = [tonight, lastNight, before].map((night) => resultOf(night, town));
    // Termine still to come where all three nights counted them, so that a page of nothing but
    // past dates is silence too. A night that failed has none of either.
    const counted = nights.every((r) => r === undefined || r.upcoming !== undefined || r.events === 0);
    const [now, last, then] = nights.map((r) => (counted ? (r?.upcoming ?? r?.events) : r?.events));
    return now === 0 && last === 0 && (then ?? 0) > 0;
  });
}

/** A calendar is only watched for a collapse when it usually has this many events. */
const COLLAPSE_FROM = 10;
/** Below this share of its usual count, a calendar has collapsed. */
const COLLAPSE_SHARE = 0.4;

/** How many nights `collapsedTowns` wants: three to judge, and a usual before the oldest. */
export const COLLAPSE_NIGHTS = 3 + USUAL_NIGHTS;

/**
 * Towns that still deliver something, but for the second night running under 40% of the median of
 * the nights before. Said once, like `silentTowns`, which owns the calendars at zero.
 */
export function collapsedTowns(history: readonly TownResult[][]): string[] {
  const low = (i: number, town: string): boolean => {
    const r = resultOf(history[i], town);
    // A night the town was not read is not a low one; two of those are `silentTowns`' business.
    if (!r || (r.outcome !== "ok" && r.outcome !== "cached")) return false;
    const before = history.slice(i + 1);
    // Like with like: runs from before `upcoming` existed are compared by `events`.
    const usualUpcoming = r.upcoming === undefined ? null : usualCount(before, town, "upcoming");
    const usual = usualUpcoming ?? usualCount(before, town);
    const count = usualUpcoming === null ? r.events : r.upcoming!;
    return usual !== null && usual >= COLLAPSE_FROM && count < usual * COLLAPSE_SHARE;
  };
  return (history[0] ?? [])
    .filter((t) => (t.upcoming ?? t.events) > 0)
    .map((t) => t.town)
    .filter((town) => low(0, town) && low(1, town) && !low(2, town));
}

/** How old the last finished night may be when the server starts. One night late is an outage. */
const NIGHT_MISSED_MS = 36 * 60 * 60 * 1000;

/**
 * The notice for a server that starts after its nightly refresh has not finished for 36 hours, or
 * null. A database that never had a nightly run is a new install and says nothing.
 */
export function missedNightsText(db: Db, now: Date): string | null {
  const last = (db
    .prepare(
      `SELECT max(finished_at) AS at FROM pipeline_run
        WHERE stage = 'events-refresh' AND finished_at IS NOT NULL AND json_valid(stats)
          AND json_extract(stats, '$.trigger') = 'nightly'`,
    )
    .get() as { at: string | null }).at;
  if (last === null || now.getTime() - Date.parse(last) <= NIGHT_MISSED_MS) return null;
  const at = localNow(new Date(last));
  return `Wohin: Der nächtliche Abgleich ist zuletzt am ${at.slice(8, 10)}.${at.slice(5, 7)}. um ` +
    `${at.slice(11, 16)} Uhr durchgelaufen. Die Termine können veraltet sein.`;
}

/** The notice, in German for the phone, or null when the night was fine. */
export function attentionText(night: NightResult): string | null {
  const parts: string[] = [];
  if (night.crashed !== null) parts.push("Nächtlicher Abgleich abgebrochen");
  const failed = night.summary?.stages.filter((s) => s.status === "failed").map((s) => s.command) ?? [];
  if (failed.length > 0) parts.push(`Schritt fehlgeschlagen: ${failed.join(", ")}`);
  if (night.backup && !night.backup.ok) parts.push("Datenbank-Sicherung fehlgeschlagen");
  if (night.silent.length === 1) parts.push(`1 Kalender liefert nichts mehr: ${night.silent[0]}`);
  if (night.silent.length > 1) {
    parts.push(`${night.silent.length} Kalender liefern nichts mehr: ${night.silent.join(", ")}`);
  }
  if (night.collapsed.length === 1) parts.push(`1 Kalender liefert viel weniger als sonst: ${night.collapsed[0]}`);
  if (night.collapsed.length > 1) {
    parts.push(`${night.collapsed.length} Kalender liefern viel weniger als sonst: ${night.collapsed.join(", ")}`);
  }
  return parts.length > 0 ? `Wohin: ${parts.join("; ")}` : null;
}

/** `WASGEHT_ADMIN_EMAILS`, lowercased. */
export function adminEmailsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  return (env["WASGEHT_ADMIN_EMAILS"] ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);
}

/**
 * `WASGEHT_ATTENTION_WEBHOOK`: a URL that also gets each notice, as `{"message": "<text>"}`.
 *
 * For a chat the admins already read — a Home Assistant webhook that forwards to Telegram, ntfy,
 * a Matrix bridge — so a notice reaches somebody even with no phone subscribed to push. The URL
 * usually carries its own secret (a webhook id), so it is never logged: a bad value is reported
 * with its length only, and the webhook stays off.
 */
export function attentionWebhookFromEnv(
  env: Record<string, string | undefined> = process.env,
): { url: string | null; error: string | null } {
  const raw = (env["WASGEHT_ATTENTION_WEBHOOK"] ?? "").trim();
  if (raw === "") return { url: null, error: null };
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") return { url: raw, error: null };
  } catch {
    // Falls through to the same error as a URL with the wrong scheme.
  }
  return { url: null, error: `WASGEHT_ATTENTION_WEBHOOK is not an http(s) URL (${raw.length} characters); no webhook` };
}

/** POST the notice to the webhook. Never throws; the log names the status, never the URL. */
async function postWebhook(
  url: string,
  text: string,
  fetchImpl: typeof fetch,
  warn: (line: string) => void,
): Promise<boolean> {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      console.log("attention: sent to the webhook");
      return true;
    }
    warn(`attention (webhook answered HTTP ${res.status}): ${text}`);
  } catch (err) {
    warn(`attention (webhook failed: ${(err as Error).name}): ${text}`);
  }
  return false;
}

/**
 * Send the notice to the admins' phones, or log it when that is not possible.
 *
 * Never throws: a push service that is down must not turn a finished night into a crash. The
 * log carries counts only, never a subscription.
 */
export async function notifyAdmins(
  db: Db,
  text: string,
  opts: {
    vapid: VapidKeys | null;
    adminEmails: readonly string[];
    warn?: (line: string) => void;
    fetchImpl?: typeof fetch;
    /** Where a tap on the notice opens; the app's start page by default. */
    path?: string;
    title?: string;
    /** `WASGEHT_ATTENTION_WEBHOOK`: also sent there, whatever push does. */
    webhook?: string | null;
  },
): Promise<void> {
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const hooked = opts.webhook
    ? await postWebhook(opts.webhook, text, opts.fetchImpl ?? fetch, warn)
    : false;
  if (!opts.vapid) {
    if (!hooked) warn(`attention (push not configured): ${text}`);
    return;
  }
  try {
    const holes = opts.adminEmails.map(() => "?").join(", ");
    const admins = db
      .prepare(
        `SELECT id FROM app_user
          WHERE is_owner = 1 ${opts.adminEmails.length > 0 ? `OR lower(email) IN (${holes})` : ""}`,
      )
      .all(...opts.adminEmails) as Array<{ id: number }>;
    const phones = admins.flatMap((a) => listSubscriptions(db, a.id));
    if (phones.length === 0) {
      if (hooked) return;
      warn(`attention (no admin phone subscribed, set WASGEHT_ADMIN_EMAILS): ${text}`);
      return;
    }
    const result = await fanOut(
      db,
      phones,
      { title: opts.title ?? "Wohin braucht einen Blick", body: text, path: opts.path ?? "/", tag: "wohin-betrieb", kind: "betrieb" },
      opts.vapid,
      opts.fetchImpl,
    );
    if (result.sent === 0) warn(`attention (push reached no phone, ${result.failed} failed): ${text}`);
    else console.log(`attention: sent to ${result.sent} phone(s)`);
  } catch (err) {
    warn(`attention (push failed: ${(err as Error).message}): ${text}`);
  }
}
