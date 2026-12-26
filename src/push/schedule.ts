import type { Db } from "../db/index.ts";
import { tx } from "../db/index.ts";
import { listEvents } from "../core/events.ts";
import { listBookmarks, usersWithBookmarks } from "../core/bookmarks.ts";
import { dayOfStamp, instantOf, localDay, localTime } from "../core/time.ts";
import type { VapidKeys } from "./crypto.ts";
import { fanOut, type PushPayload } from "./send.ts";
import { isKind, type Kind, subscribersFor } from "./subscriptions.ts";

/**
 * When notifications are due, and the guarantee that a restart does not disturb that.
 *
 * THE IDEMPOTENCY RULE, because it is the thing most easily broken by a later edit:
 * a notification is identified by what it IS, not by when it was computed. The dedupe key
 * for the reminder about event 412 on the 12th is `vorgemerkt:412:2026-09-12` whether it is
 * derived at 18:00:00 or at 18:04:59 after a container restart. Claiming that key is a
 * UNIQUE insert, so exactly one attempt wins and every later one sends nothing. Skipping is
 * prevented by the other half: a notification stays due for a window after its moment, so a
 * container that was down at 18:00 and came back at 18:05 still finds it due.
 *
 * Do not make a dedupe key contain a timestamp, a tick number, or anything else that varies
 * between two computations of the same notification. That single change would turn a restart
 * into a duplicate.
 */

/**
 * Everything is scheduled in the household's wall-clock time, not the server's.
 *
 * `localDay` and `localTime` used to be written out here as well as in `core/events.ts`.
 * They now live in `core/time.ts` and are re-exported so this module's callers and tests are
 * unaffected — `push` may import from `core` (it already imports `listEvents`), and it is
 * the other direction that is impossible.
 */
export { localDay, localTime };

/** "18:00 the evening before" — the headline behaviour, in one constant. */
const REMINDER_HOUR = 18;

/** The morning Tagesüberblick. */
const OVERVIEW_HOUR = 8;

/**
 * How long after its moment a notification is still worth sending.
 *
 * This is the "must not skip" half. Six hours means a container restarted at 18:05, or at
 * 21:00 after an evening of downtime, still delivers the reminder; and a container that was
 * off all night does NOT deliver a "tomorrow evening" reminder at seven the next morning,
 * when it would be describing today and would read as simply wrong.
 */
const CATCH_UP_MS = 6 * 60 * 60 * 1000;

const DAY_MS = 86_400_000;

/** `2026-09-12` -> `2026-09-11`. */
const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

/**
 * A notification that has been decided on but not yet claimed or sent.
 *
 * `userId` is who it is FOR, and null means the whole house. Reminders exist because one
 * account put a bell on a Termin, so they are addressed and go only to that account's phones;
 * the Tagesüberblick and "neue Termine" are read off the global event corpus, say nothing
 * about anybody's own data, and are therefore computed once and shown to everyone.
 */
export type Pending = {
  dedupeKey: string;
  kind: Kind;
  userId: number | null;
  eventId: number | null;
  title: string;
  body: string;
  /** A path, never an absolute URL — see PushPayload.path. */
  path: string;
  tag: string;
  /** Events to mark announced when this is claimed. Only "neu" uses it. */
  announces?: number[];
};

/**
 * Keeps a notification inside the payload budget.
 *
 * RFC 8291 allows at most 3993 octets of plaintext, and a push service may accept less. Real
 * event titles run long — "Vorlesen und Basteln to go: Paul bekommt kein Kätzchen (Bernhard
 * Hoëcker, Eva von Mühlenfels & Angela Glökler)" is one row in this database — and a phone
 * truncates them on screen regardless. Clipping is not inventing: it shortens what the source
 * said, it does not add anything the source did not say.
 */
const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const TITLE_MAX = 120;
const BODY_MAX = 200;

const inWindow = (now: Date, due: Date): boolean => {
  const delta = now.getTime() - due.getTime();
  return delta >= 0 && delta < CATCH_UP_MS;
};

/**
 * Reminders for bookmarked events: 18:00 the evening before.
 *
 * Scheduled against the event's START day rather than its "next occurrence". For the 36 of 37
 * recurring feeds that are a run of consecutive days, `next_occurrence` is today once the run
 * has begun, and "the evening before today" is a moment in the past that would either fire
 * immediately on bookmarking or not at all. A Termin has one evening before it, and that is
 * the evening before it starts. A run already under way therefore produces no reminder, which
 * is the honest answer rather than an invented one.
 */
export function dueReminders(db: Db, userId: number, now: Date): Pending[] {
  const pending: Pending[] = [];

  for (const event of listBookmarks(db, userId, now)) {
    // Berlin's start day, not the stamp's leading ten characters. An all-day Termin stored as
    // `2026-09-26T22:00:00.000Z` starts on the 27th here, and the sliced version put its
    // "evening before" reminder out on the 25th — a day early, for the 10 of 282 deck rows
    // whose zoned stamp crosses midnight. The slice remains as the fallback for a stamp that
    // cannot be read at all, where a reminder on a plausible evening beats none.
    const startDay = dayOfStamp(event.starts_at) ?? event.starts_at.slice(0, 10);
    const due = localTime(dayBefore(startDay), REMINDER_HOUR);
    if (!inWindow(now, due)) continue;
    // Never remind about something that has already begun.
    if ((instantOf(event.starts_at)?.getTime() ?? 0) <= now.getTime()) continue;

    const when = event.time_label ? `morgen um ${event.time_label}` : "morgen";
    const where = event.venue_text ?? event.municipality;
    // Still sent when the Termin is off: this household is counting on it, and tonight is the
    // last moment to say so. It must only never read like an invitation.
    const body = event.cancelled
      ? "Fällt aus, sagt der Veranstalter."
      : event.withdrawn
        ? "Steht nicht mehr im Kalender des Veranstalters. Bitte vorher nachfragen."
        : event.postponed
          ? "Verschoben, sagt der Veranstalter. Bitte vorher nach dem neuen Termin sehen."
          : `${when} · ${where}`;

    pending.push({
      // The account is part of what this notification IS: two people who both marked the
      // same Termin are owed one reminder each, on their own phones, and a shared key would
      // let whichever tick ran first silence the other.
      dedupeKey: `vorgemerkt:${userId}:${event.id}:${startDay}`,
      kind: "vorgemerkt",
      userId,
      eventId: event.id,
      title: clip(event.title, TITLE_MAX),
      body: clip(body, BODY_MAX),
      path: `/termine/${event.id}`,
      tag: `event-${event.id}`,
    });
  }
  return pending;
}

/**
 * The morning Tagesüberblick: what is on today.
 *
 * Sends NOTHING when nothing is on. Not "keine Termine heute" — a notification that says
 * there is nothing to say is worse than silence, and a phone that buzzes every morning to
 * report an empty calendar gets its notifications switched off within a week.
 */
export function dueOverview(db: Db, now: Date): Pending[] {
  const today = localDay(now);
  if (!inWindow(now, localTime(today, OVERVIEW_HOUR))) return [];

  const events = listEvents(db, { withinDays: 0, limit: 20 }, now);
  if (events.length === 0) return [];

  const names = events.slice(0, 3).map((e) => e.title);
  const rest = events.length - names.length;

  return [
    {
      dedupeKey: `tagesueberblick:${today}`,
      kind: "tagesueberblick",
      userId: null,
      eventId: null,
      title: events.length === 1 ? "Heute ein Termin" : `Heute ${events.length} Termine`,
      body: clip(rest > 0 ? `${names.join(", ")} und ${rest} weitere` : names.join(", "), BODY_MAX),
      path: "/termine",
      tag: "tagesueberblick",
    },
  ];
}

/**
 * New Termine since the family was last told.
 *
 * Batched into one notification. A pipeline run adds events in the hundreds, and one push per
 * event would be a punishment rather than a feature.
 *
 * THE FIRST RUN ANNOUNCES NOTHING. When `event_announced` is empty the whole existing corpus
 * would otherwise be "new", and the household's first ever notification would report two and
 * a half thousand Termine. The backfill marks everything as already known and stays quiet;
 * only what arrives afterwards is genuinely new.
 */
export function dueNewEvents(db: Db, now: Date): Pending[] {
  const events = listEvents(db, { withinDays: 30, limit: 500 }, now);

  // One query for the whole announced set, not one per event. This runs on every tick for as
  // long as the container is up, and the per-event form was 500 statements a minute to answer
  // a question that is almost always "nothing new".
  const announced = new Set(
    (db.prepare("SELECT event_id FROM event_announced").all() as Array<{ event_id: number }>).map(
      (r) => r.event_id,
    ),
  );
  const fresh = events.filter((e) => !announced.has(e.id));
  if (fresh.length === 0) return [];

  if (announced.size === 0) {
    const at = now.toISOString();
    tx(db, () => {
      for (const e of fresh) {
        db.prepare(
          "INSERT INTO event_announced (event_id, announced_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
        ).run(e.id, at);
      }
    });
    console.log(`push: marked ${fresh.length} existing events as known; announcing none`);
    return [];
  }

  const ids = fresh.map((e) => e.id);
  const names = fresh.slice(0, 3).map((e) => e.title);
  const rest = fresh.length - names.length;

  return [
    {
      // Keyed by the set of events, so recomputing the same batch collides and a genuinely
      // different batch does not.
      dedupeKey: `neu:${ids[0]}:${ids[ids.length - 1]}:${ids.length}`,
      kind: "neu",
      userId: null,
      eventId: null,
      title: fresh.length === 1 ? "Ein neuer Termin" : `${fresh.length} neue Termine`,
      body: clip(rest > 0 ? `${names.join(", ")} und ${rest} weitere` : names.join(", "), BODY_MAX),
      path: "/termine",
      tag: "neue-termine",
      announces: ids,
    },
  ];
}

/**
 * Everything due at this instant, across all three kinds.
 *
 * Reminders are asked per account, and only of accounts that have a bell set at all — the
 * usual answer on a household database is one account, so this is the same single pass it
 * always was, and it stays correct when a second one appears.
 */
export function dueNotifications(db: Db, now: Date): Pending[] {
  return [
    ...usersWithBookmarks(db).flatMap((userId) => dueReminders(db, userId, now)),
    ...dueOverview(db, now),
    ...dueNewEvents(db, now),
  ];
}

/**
 * Takes ownership of a notification, or reports that somebody already has.
 *
 * The UNIQUE constraint on `dedupe_key` is the lock. Whatever bookkeeping the kind needs
 * happens in the same transaction, so a claimed "neu" batch and the events it announced can
 * never disagree.
 */
export function claim(db: Db, pending: Pending, now: Date = new Date()): boolean {
  // Stamped from the scheduler's clock, not the wall clock. Everything else here is a
  // function of the `now` it is handed, and a `created_at` that came from somewhere else
  // would put the retry window on a different timeline from the due window.
  const at = now.toISOString();

  return tx(db, () => {
    const info = db
      .prepare(
        `INSERT INTO notification_log (dedupe_key, kind, user_id, event_id, title, body, url,
                                       created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (dedupe_key) DO NOTHING`,
      )
      .run(
        pending.dedupeKey,
        pending.kind,
        pending.userId,
        pending.eventId,
        pending.title,
        pending.body,
        pending.path,
        at,
      );

    if (Number(info.changes) === 0) return false;

    for (const eventId of pending.announces ?? []) {
      db.prepare(
        "INSERT INTO event_announced (event_id, announced_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
      ).run(eventId, at);
    }
    return true;
  });
}

/**
 * A notification claimed but never delivered, and still worth delivering.
 *
 * The other half of claim-first: if every subscription failed, the row stays unsent and this
 * brings it back on the next tick rather than losing it. Bounded by the same catch-up window,
 * so a reminder does not resurface the following week.
 */
function unsentRetries(db: Db, now: Date): Array<Pending & { id: number }> {
  const cutoff = new Date(now.getTime() - CATCH_UP_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT id, dedupe_key, kind, user_id, event_id, title, body, url
         FROM notification_log
        WHERE sent_at IS NULL AND created_at >= ?
        ORDER BY id`,
    )
    .all(cutoff) as Array<{
    id: number;
    dedupe_key: string;
    kind: string;
    user_id: number | null;
    event_id: number | null;
    title: string;
    body: string;
    url: string | null;
  }>;

  return rows
    // A row written by a version that knew a kind this one does not: skip it rather than
    // letting the name reach a column lookup.
    .filter((r) => isKind(r.kind))
    .map((r) => ({
      id: r.id,
      dedupeKey: r.dedupe_key,
      kind: r.kind as Kind,
      userId: r.user_id,
      eventId: r.event_id,
      title: r.title,
      body: r.body,
      path: r.url ?? "/",
      tag: r.event_id ? `event-${r.event_id}` : r.kind,
    }));
}

/** Rows older than this are gone. Long enough that no dedupe key is ever freed too early. */
const RETAIN_DAYS = 30;

export function pruneLog(db: Db, now: Date): number {
  const cutoff = new Date(now.getTime() - RETAIN_DAYS * DAY_MS).toISOString();
  const info = db.prepare("DELETE FROM notification_log WHERE created_at < ?").run(cutoff);
  return Number(info.changes);
}

export type TickResult = { claimed: number; sent: number; failed: number; removed: number };

/**
 * One pass: work out what is due, claim it, send it.
 *
 * Safe to call at any interval and from a cold start. Everything that decides whether to send
 * is a function of the database and the clock, never of how long the process has been up.
 */
export async function tick(
  db: Db,
  vapid: VapidKeys,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<TickResult> {
  const result: TickResult = { claimed: 0, sent: 0, failed: 0, removed: 0 };

  const toSend: Array<Pending & { id?: number }> = [];

  for (const pending of dueNotifications(db, now)) {
    if (!claim(db, pending, now)) continue;
    result.claimed++;
    toSend.push(pending);
  }
  // Retries come after, and are already claimed.
  toSend.push(...unsentRetries(db, now).filter((r) => !toSend.some((t) => t.dedupeKey === r.dedupeKey)));

  for (const pending of toSend) {
    const subscribers = subscribersFor(db, pending.kind, pending.userId);
    if (subscribers.length === 0) continue;

    const payload: PushPayload = {
      title: pending.title,
      body: pending.body,
      path: pending.path,
      tag: pending.tag,
      kind: pending.kind,
    };
    const outcome = await fanOut(db, subscribers, payload, vapid, fetchImpl);
    result.sent += outcome.sent;
    result.failed += outcome.failed;
    result.removed += outcome.removed;

    if (outcome.sent > 0) {
      db.prepare(
        `UPDATE notification_log
            SET sent_at = coalesce(sent_at, ?), sent_count = sent_count + ?,
                failed_count = failed_count + ?
          WHERE dedupe_key = ?`,
      ).run(now.toISOString(), outcome.sent, outcome.failed, pending.dedupeKey);
    }
  }

  pruneLog(db, now);
  return result;
}

/**
 * Today's notifications, for the in-app tray.
 *
 * Today only — that is the mock's rule, and the rows themselves are kept for 30 days so that
 * pruning can never free a dedupe key while its event is still ahead.
 */
export function todaysNotifications(
  db: Db,
  userId: number,
  now: Date = new Date(),
): Array<{ id: number; kind: string; title: string; body: string; url: string | null; created_at: string; event_id: number | null }> {
  // The day boundary is the household's midnight, computed the same way every other time in
  // this file is. SQLite's `localtime` would use the process's zone instead, which is a
  // different setting and can disagree with it.
  const start = localTime(localDay(now), 0).toISOString();
  const end = new Date(Date.parse(start) + DAY_MS).toISOString();

  return db
    .prepare(
      // The house's own (user_id IS NULL) plus this account's. A reminder addressed to
      // somebody else is not this tray's business.
      `SELECT id, kind, title, body, url, created_at, event_id
         FROM notification_log
        WHERE sent_at IS NOT NULL AND created_at >= ? AND created_at < ?
          AND (user_id IS NULL OR user_id = ?)
        ORDER BY created_at DESC`,
    )
    .all(start, end, userId) as Array<{
    id: number;
    kind: string;
    title: string;
    body: string;
    url: string | null;
    created_at: string;
    event_id: number | null;
  }>;
}

const TICK_MS = 60_000;

/**
 * Ticks that never overlap.
 *
 * A tick can outlast the minute: every phone waits for a push service that may be slow. A second
 * one starting meanwhile would find the first one's notifications claimed but not yet marked
 * sent, take them for undelivered, and send them again. So a tick that finds one still running
 * does nothing; what it would have found is still due a minute later.
 */
export function pushScheduler(db: Db, vapid: VapidKeys, fetchImpl: typeof fetch = fetch) {
  let running: Promise<void> | null = null;

  const run = (now: Date = new Date()): "started" | "skipped" => {
    if (running) return "skipped";
    running = tick(db, vapid, now, fetchImpl)
      .then(() => {})
      .catch((err: unknown) => {
        console.error("push scheduler tick failed", err);
      })
      .finally(() => {
        running = null;
      });
    return "started";
  };

  /** Resolves when no tick is in flight. */
  const idle = async (): Promise<void> => {
    while (running) await running;
  };

  return { tick: run, idle };
}

/**
 * Starts the timer that makes any of this happen.
 *
 * A plain interval in the always-on container. There is no browser-side alternative: the
 * Notification Triggers API, which would have let a subscription carry its own wake-up time,
 * was specified and never shipped in any browser. `unref()` so the timer never keeps the
 * process alive on its own.
 */
export function startScheduler(db: Db, vapid: VapidKeys, intervalMs: number = TICK_MS): NodeJS.Timeout {
  const scheduler = pushScheduler(db, vapid);
  scheduler.tick();
  const timer = setInterval(() => scheduler.tick(), intervalMs);
  timer.unref();
  return timer;
}
