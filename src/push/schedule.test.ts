import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addBookmark, listBookmarks, removeBookmark } from "../core/bookmarks.ts";
import { subscribe } from "./subscriptions.ts";
import {
  claim,
  dueNewEvents,
  dueOverview,
  dueReminders,
  localDay,
  localTime,
  pruneLog,
  pushScheduler,
  tick,
  todaysNotifications,
} from "./schedule.ts";
import type { VapidKeys } from "./crypto.ts";
import { unb64u } from "./crypto.ts";
import { createHouseholdOfOne } from "../core/household.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

/** The RFC 8291 example keypair, reused here purely as a well-formed P-256 pair. */
const VAPID: VapidKeys = {
  publicKey: unb64u(
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ),
  privateKey: unb64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
  subject: "mailto:jan@example.invalid",
};

const UA_PUBLIC =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const UA_AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

let nextExternal = 0;

function addEvent(
  db: Db,
  startsAt: string,
  overrides: { title?: string; familyOk?: number; endsAt?: string | null } = {},
): number {
  const external = `e${nextExternal++}`;
  const now = "2026-09-01T00:00:00Z";
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, venue_text,
                        starts_at, ends_at, all_day, lat, lon, coord_precision, drive_minutes,
                        family_ok, first_seen_at, last_seen_at)
     VALUES ('kommone_ics', ?, 'Eningen', ?, ?, 'Waldfreibad Eningen', ?, ?, 0,
             48.5, 9.2, 'municipality', 10, ?, ?, ?)`,
  ).run(
    external,
    overrides.title ?? "Mittelaltermarkt",
    (overrides.title ?? "Mittelaltermarkt").toLowerCase(),
    startsAt,
    overrides.endsAt ?? null,
    overrides.familyOk ?? 1,
    now,
    now,
  );
  return Number(
    (db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id,
  );
}

function addPhone(db: Db, toggles: Record<string, boolean>, endpoint = "https://fcm.googleapis.com/fcm/send/1") {
  return subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint,
    p256dh: UA_PUBLIC,
    auth: UA_AUTH,
    deviceLabel: "Jans Handy",
    toggles: toggles as never,
  });
}

/** A push service that accepts everything, and records what it was asked to deliver. */
function acceptingFetch(): { fetch: typeof fetch; calls: Request[] } {
  const calls: Request[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(new Request(String(url), init as RequestInit));
    return new Response(null, { status: 201 });
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

// ── the clock ─────────────────────────────────────────────────────────────────────

test("localTime resolves the household's 18:00 through both halves of the year", () => {
  // CEST (UTC+2) in September.
  assert.equal(localTime("2026-09-11", 18).toISOString(), "2026-09-11T16:00:00.000Z");
  // CET (UTC+1) in January. Getting this wrong moves every winter reminder by an hour.
  assert.equal(localTime("2026-01-11", 18).toISOString(), "2026-01-11T17:00:00.000Z");
  // The day either side of the October change.
  assert.equal(localTime("2026-10-24", 18).toISOString(), "2026-10-24T16:00:00.000Z");
  assert.equal(localTime("2026-10-26", 18).toISOString(), "2026-10-26T17:00:00.000Z");
});

test("localDay is the household's date, not UTC's", () => {
  // 23:30 UTC on the 11th is already the 12th in Berlin.
  assert.equal(localDay(new Date("2026-09-11T23:30:00Z")), "2026-09-12");
  assert.equal(localDay(new Date("2026-09-11T21:30:00Z")), "2026-09-11");
});

// ── the headline behaviour ────────────────────────────────────────────────────────

test("a bookmarked event is due at 18:00 the evening before, and not before", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));

  // 17:59 Berlin the evening before: nothing yet.
  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T15:59:00Z")).length, 0);

  const due = dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:00:00Z"));
  assert.equal(due.length, 1);
  assert.equal(due[0]?.dedupeKey, `vorgemerkt:${HOUSEHOLD_USER_ID}:${id}:2026-09-12`);
  assert.equal(due[0]?.kind, "vorgemerkt");
  assert.equal(due[0]?.title, "Mittelaltermarkt");
  assert.equal(due[0]?.body, "morgen um 15:00 · Waldfreibad Eningen");
  assert.equal(due[0]?.path, `/termine/${id}`);
});

test("a restart at 18:05 neither re-sends nor skips", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));

  // Must not skip: still due five minutes late.
  const late = dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:05:00Z"));
  assert.equal(late.length, 1);

  // Must not re-send: the key is identical whenever it is computed, so the second claim loses.
  const atEighteen = dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:00:00Z"))[0]!;
  assert.equal(atEighteen.dedupeKey, late[0]?.dedupeKey, "the key must not depend on the clock");

  assert.equal(claim(db, atEighteen, new Date("2026-09-11T16:00:00Z")), true, "first claim wins");
  assert.equal(
    claim(db, late[0]!, new Date("2026-09-11T16:05:00Z")),
    false,
    "the restart's claim loses",
  );
});

test("the reminder stops being due once the catch-up window has passed", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));

  // Five hours late, on an evening the container was down: still worth sending.
  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T21:00:00Z")).length, 1);
  // Seven hours late — one in the morning — is no longer "the evening before".
  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T23:00:00Z")).length, 0);
});

test("no reminder is invented for a run of days already under way", () => {
  const db = freshDb();
  // An exhibition that opened in June and closes in February: `next_occurrence` is today,
  // but its one evening before was in June.
  const id = addEvent(db, "2026-06-18T09:00:00+02:00", { endsAt: "2027-02-01T17:00:00+01:00" });
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));

  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:00:00Z")).length, 0);
  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-06-17T16:00:00Z")).length, 1, "its real evening");
});

test("removing the bell removes the reminder", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  assert.equal(removeBookmark(db, HOUSEHOLD_USER_ID, id), true);
  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:00:00Z")).length, 0);
});

test("a bookmark cannot be made for an event that has already finished", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-08-01T15:00:00+02:00");
  assert.equal(addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z")), null);
  assert.equal(listBookmarks(db, HOUSEHOLD_USER_ID, new Date("2026-09-10T12:00:00Z")).length, 0);
});

test("a bookmarked event that has since finished drops out of the list", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  assert.equal(listBookmarks(db, HOUSEHOLD_USER_ID, new Date("2026-09-10T12:00:00Z")).length, 1);
  assert.equal(listBookmarks(db, HOUSEHOLD_USER_ID, new Date("2026-09-20T12:00:00Z")).length, 0);
});

// ── the other three kinds ─────────────────────────────────────────────────────────

test("the Tagesüberblick says nothing when there is nothing on", () => {
  const db = freshDb();
  // 08:00 Berlin, empty calendar. Silence, not "keine Termine heute".
  assert.equal(dueOverview(db, new Date("2026-09-12T06:00:00Z")).length, 0);
});

test("the Tagesüberblick names what is on today", () => {
  const db = freshDb();
  addEvent(db, "2026-09-12T10:00:00+02:00", { title: "Flohmarkt" });
  addEvent(db, "2026-09-12T14:00:00+02:00", { title: "Kinderfest" });

  const due = dueOverview(db, new Date("2026-09-12T06:00:00Z"));
  assert.equal(due.length, 1);
  assert.equal(due[0]?.dedupeKey, "tagesueberblick:2026-09-12");
  assert.equal(due[0]?.title, "Heute 2 Termine");
  assert.equal(due[0]?.body, "Flohmarkt, Kinderfest");
  // Not due at nine in the evening.
  assert.equal(dueOverview(db, new Date("2026-09-12T19:00:00Z")).length, 0);
});


test("the first run announces nothing and marks the existing corpus as known", () => {
  const db = freshDb();
  addEvent(db, "2026-09-12T10:00:00+02:00");
  addEvent(db, "2026-09-13T10:00:00+02:00");

  const now = new Date("2026-09-10T09:00:00Z");
  assert.deepEqual(dueNewEvents(db, now), [], "no 'two new Termine' on the very first tick");
  assert.equal(
    (db.prepare("SELECT count(*) n FROM event_announced").get() as { n: number }).n,
    2,
  );
});

test("events arriving after the backfill are announced once, batched", () => {
  const db = freshDb();
  addEvent(db, "2026-09-12T10:00:00+02:00");
  const now = new Date("2026-09-10T09:00:00Z");
  dueNewEvents(db, now); // backfill

  addEvent(db, "2026-09-14T10:00:00+02:00", { title: "Kasperletheater" });
  addEvent(db, "2026-09-15T10:00:00+02:00", { title: "Ponyreiten" });

  const due = dueNewEvents(db, now);
  assert.equal(due.length, 1, "two new events are one notification, not two");
  assert.equal(due[0]?.title, "2 neue Termine");
  assert.equal(due[0]?.body, "Kasperletheater, Ponyreiten");

  // Claiming records them as announced, so the next tick is quiet.
  assert.equal(claim(db, due[0]!, now), true);
  assert.deepEqual(dueNewEvents(db, now), []);
});

test("an event nobody has judged is never announced or reminded about", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T10:00:00+02:00", { familyOk: 0 });
  const now = new Date("2026-09-10T09:00:00Z");
  assert.deepEqual(dueNewEvents(db, now), []);
  assert.equal(addBookmark(db, HOUSEHOLD_USER_ID, id, now), null);
});

// ── delivery ──────────────────────────────────────────────────────────────────────

test("a tick delivers to subscribed phones and stays quiet on the next one", async () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  addPhone(db, { vorgemerkt: true });
  // Suppress the "new events" backfill so this test sees only the reminder.
  dueNewEvents(db, new Date("2026-09-10T12:00:00Z"));

  const service = acceptingFetch();
  const at = new Date("2026-09-11T16:00:00Z");

  const first = await tick(db, VAPID, at, service.fetch);
  assert.equal(first.claimed, 1);
  assert.equal(first.sent, 1);
  assert.equal(service.calls.length, 1);

  const request = service.calls[0]!;
  assert.equal(request.url, "https://fcm.googleapis.com/fcm/send/1");
  assert.equal(request.headers.get("content-encoding"), "aes128gcm");
  assert.match(request.headers.get("authorization") ?? "", /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);

  // The restart case, end to end.
  const second = await tick(db, VAPID, new Date("2026-09-11T16:05:00Z"), service.fetch);
  assert.equal(second.claimed, 0);
  assert.equal(second.sent, 0);
  assert.equal(service.calls.length, 1, "no second push for the same reminder");
});

test("a phone with the toggle off is not sent to", async () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  addPhone(db, { vorgemerkt: false });
  dueNewEvents(db, new Date("2026-09-10T12:00:00Z"));

  const service = acceptingFetch();
  const result = await tick(db, VAPID, new Date("2026-09-11T16:00:00Z"), service.fetch);
  assert.equal(result.sent, 0);
  assert.equal(service.calls.length, 0);
});

test("a 410 from the push service removes the subscription for good", async () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  addPhone(db, { vorgemerkt: true });
  dueNewEvents(db, new Date("2026-09-10T12:00:00Z"));

  const gone = (async () => new Response(null, { status: 410 })) as unknown as typeof fetch;
  const result = await tick(db, VAPID, new Date("2026-09-11T16:00:00Z"), gone);

  assert.equal(result.removed, 1);
  assert.equal(
    (db.prepare("SELECT count(*) n FROM push_subscription").get() as { n: number }).n,
    0,
    "a dead endpoint must not be retried forever",
  );
});

test("a notification that could not be delivered is retried, then given up on", async () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  addPhone(db, { vorgemerkt: true });
  dueNewEvents(db, new Date("2026-09-10T12:00:00Z"));

  const failing = (async () => new Response("upstream sad", { status: 500 })) as unknown as typeof fetch;
  const first = await tick(db, VAPID, new Date("2026-09-11T16:00:00Z"), failing);
  assert.equal(first.claimed, 1);
  assert.equal(first.sent, 0);
  assert.equal(first.failed, 1);

  // Claimed but unsent, so a later tick tries again rather than losing it.
  const service = acceptingFetch();
  const retry = await tick(db, VAPID, new Date("2026-09-11T16:10:00Z"), service.fetch);
  assert.equal(retry.claimed, 0, "not re-claimed");
  assert.equal(retry.sent, 1, "but re-sent");
  assert.equal(service.calls.length, 1);

  // And now that it has gone out, it is not sent a third time.
  const after = await tick(db, VAPID, new Date("2026-09-11T16:20:00Z"), service.fetch);
  assert.equal(after.sent, 0);
});

test("a tick that outlasts the minute does not make the next one send again", async () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  addPhone(db, { vorgemerkt: true }, "https://fcm.googleapis.com/fcm/send/good");
  addPhone(db, { vorgemerkt: true }, "https://fcm.googleapis.com/fcm/send/slow");
  dueNewEvents(db, new Date("2026-09-10T12:00:00Z"));

  // The slow phone answers only when the test lets it.
  let answer = (): void => {};
  const slow = new Promise<void>((resolve) => (answer = resolve));
  const calls: string[] = [];
  const service = (async (url: string | URL) => {
    calls.push(String(url).split("/").at(-1)!);
    if (String(url).endsWith("slow")) await slow;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const scheduler = pushScheduler(db, VAPID, service);
  assert.equal(scheduler.tick(new Date("2026-09-11T16:00:00Z")), "started");
  assert.equal(scheduler.tick(new Date("2026-09-11T16:01:00Z")), "skipped");
  answer();
  await scheduler.idle();
  assert.equal(scheduler.tick(new Date("2026-09-11T16:02:00Z")), "started", "the next minute runs again");
  await scheduler.idle();

  assert.deepEqual(calls.sort(), ["good", "slow"], "one reminder per phone");
});

// ── the tray ──────────────────────────────────────────────────────────────────────

test("the tray shows today's delivered notifications only", async () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  addPhone(db, { vorgemerkt: true });
  dueNewEvents(db, new Date("2026-09-10T12:00:00Z"));

  await tick(db, VAPID, new Date("2026-09-11T16:00:00Z"), acceptingFetch().fetch);

  const today = todaysNotifications(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T20:00:00Z"));
  assert.equal(today.length, 1);
  assert.equal(today[0]?.kind, "vorgemerkt");
  assert.equal(today[0]?.url, `/termine/${id}`);

  // A different day sees nothing, which is the mock's rule.
  assert.equal(todaysNotifications(db, HOUSEHOLD_USER_ID, new Date("2027-01-01T12:00:00Z")).length, 0);
});

test("the log outlives the tray, so a pruned key cannot fire a second time", () => {
  const db = freshDb();
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));
  const claimedAt = new Date("2026-09-11T16:00:00Z");
  const pending = dueReminders(db, HOUSEHOLD_USER_ID, claimedAt)[0]!;
  assert.equal(claim(db, pending, claimedAt), true);

  // The day after: the tray no longer shows it, but the row is still there to block a resend.
  const nextDay = new Date("2026-09-12T09:00:00Z");
  assert.equal(todaysNotifications(db, HOUSEHOLD_USER_ID, nextDay).length, 0, "not in today's tray any more");
  assert.equal(pruneLog(db, nextDay), 0, "nothing is 30 days old yet");
  assert.equal(claim(db, pending, nextDay), false, "still deduplicated");

  // Only well beyond the event does the row go.
  assert.equal(pruneLog(db, new Date("2026-10-25T09:00:00Z")), 1);
});

test("a very long event title is clipped, not left to blow the payload budget", () => {
  const db = freshDb();
  // A real row in this database is 108 characters; nothing stops a source publishing more.
  const long = "Vorlesen und Basteln to go: ".repeat(12);
  const id = addEvent(db, "2026-09-12T15:00:00+02:00", { title: long });
  addBookmark(db, HOUSEHOLD_USER_ID, id, new Date("2026-09-10T12:00:00Z"));

  const due = dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:00:00Z"))[0]!;
  assert.ok(due.title.length <= 120, `title was ${due.title.length}`);
  assert.ok(due.title.endsWith("…"), "clipped, and visibly so");
  // A title that fits is untouched — clipping must not creep into the normal case.
  const short = addEvent(db, "2026-09-13T15:00:00+02:00", { title: "Kinderfest" });
  addBookmark(db, HOUSEHOLD_USER_ID, short, new Date("2026-09-10T12:00:00Z"));
  const fine = dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-12T16:00:00Z"))[0]!;
  assert.equal(fine.title, "Kinderfest");
});

test("an unrecognised kind in the log is skipped rather than reaching a column name", async () => {
  const db = freshDb();
  addPhone(db, { vorgemerkt: true });
  db.prepare(
    `INSERT INTO notification_log (dedupe_key, kind, title, body, url, created_at)
     VALUES ('x:1', 'wetter_von_1998', 'alt', 'alt', '/', ?)`,
  ).run(new Date("2026-09-11T16:00:00Z").toISOString());

  // Must not throw, and must not try `WHERE undefined = 1`.
  const result = await tick(db, VAPID, new Date("2026-09-11T16:10:00Z"), acceptingFetch().fetch);
  assert.equal(result.sent, 0);
});

// ── one account's bell is not another's ───────────────────────────────────────────

/** A second signed-in account, with a phone of its own. */
function secondAccount(db: Db): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO app_user (google_sub, email, display_name, is_owner,
                               created_at, last_login_at)
         VALUES ('108000000000000000002', 'test@example.invalid', 'Testkonto', 0,
                 '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  createHouseholdOfOne(db, id, "Testkonto", "2026-09-02T00:00:00Z");
  return id;
}

test("a reminder goes to the account that set the bell, and to nobody else", async () => {
  const db = freshDb();
  const other = secondAccount(db);
  const id = addEvent(db, "2026-09-12T15:00:00+02:00");
  addBookmark(db, other, id, new Date("2026-09-10T12:00:00Z"));

  // The household did not mark it, so nothing is due for the household.
  assert.equal(dueReminders(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T16:00:00Z")).length, 0);

  const due = dueReminders(db, other, new Date("2026-09-11T16:00:00Z"));
  assert.equal(due.length, 1);
  assert.equal(due[0]?.userId, other);
  assert.equal(due[0]?.dedupeKey, `vorgemerkt:${other}:${id}:2026-09-12`);

  // Two phones, one per account. Only the test account's is asked to buzz.
  addPhone(db, { vorgemerkt: true }, "https://fcm.googleapis.com/fcm/send/haushalt");
  subscribe(db, other, {
    endpoint: "https://fcm.googleapis.com/fcm/send/testkonto",
    p256dh: UA_PUBLIC,
    auth: UA_AUTH,
    deviceLabel: "Testhandy",
    toggles: { vorgemerkt: true } as never,
  });

  const server = acceptingFetch();
  const result = await tick(db, VAPID, new Date("2026-09-11T16:00:00Z"), server.fetch);
  assert.equal(result.sent, 1, "one reminder, one phone");
  assert.equal(
    server.calls[0]?.url,
    "https://fcm.googleapis.com/fcm/send/testkonto",
    "and it is the account's own",
  );

  // The tray is scoped the same way.
  assert.equal(todaysNotifications(db, other, new Date("2026-09-11T18:00:00Z")).length, 1);
  assert.equal(
    todaysNotifications(db, HOUSEHOLD_USER_ID, new Date("2026-09-11T18:00:00Z")).length,
    0,
  );
});
