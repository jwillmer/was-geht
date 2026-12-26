import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ASSIST_TOKEN,
  bearer,
  GOOGLE,
  openTestDb,
  READ_TOKEN,
  sessionCookieFor,
  startApp,
} from "./test-server.ts";

/**
 * The selection page's endpoint: `/api/auswahl?ids=o12,e5,o7`, the cards behind a link the
 * assistant hands out. Driven through a real server, like `gate.test.ts`, because the point
 * that matters most — who may ask — is decided by the gate and not by the handler.
 */

/**
 * Two places, one of them snoozed by the household — a snoozed place is still something the
 * assistant may point at, so it must come back — and one event far enough ahead that the
 * clock never retires it.
 */
function seed(dbPath: string): void {
  const db = openTestDb(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  add.run(9001, "offen", "Offen", "offen", now, now);
  add.run(9002, "verschoben", "Verschoben", "verschoben", now, now);
  db.prepare(
    `INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at)
     VALUES (1, 1, 9002, '2099-01-01T00:00:00Z', NULL, ?)`,
  ).run(now);
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (7001, 'test', 'x1', 'Eningen unter Achalm', 'Laternenlauf', 'laternenlauf',
             '2099-12-01T17:00:00', 1, 48.5, 9.3, 10, ?, ?)`,
  ).run(now, now);
  db.close();
}

type Item = { ref: string; kind?: string; missing?: boolean; card?: Record<string, unknown> };

test("a selection comes back in the order of the link, with the gone ones marked and repeats once", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  const cookie = sessionCookieFor(app.dbPath);

  const res = await fetch(`${app.origin}/api/auswahl?ids=o9002,e7001,o404,o9001,e7001,e999`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const { items } = (await res.json()) as { items: Item[] };
  assert.deepEqual(items.map((i) => i.ref), ["o9002", "e7001", "o404", "o9001", "e999"]);
  assert.deepEqual(items.map((i) => i.kind ?? "missing"), ["outing", "event", "missing", "outing", "missing"]);
  assert.equal(items[2]?.missing, true);
  assert.equal(items[2]?.card, undefined);

  // The cards are the ones the list endpoints hand out, so the existing renderers draw them.
  const listed = (await (await fetch(`${app.origin}/api/outings`, { headers: { cookie } })).json()) as {
    items: Array<Record<string, unknown>>;
  };
  const listCard = listed.items.find((o) => o["id"] === 9001)!;
  const card = items[3]!.card!;
  for (const key of Object.keys(listCard)) assert.ok(key in card, `outing card has ${key}`);
  assert.equal(card["slug"], "offen");
  // The snoozed place is still there: the link names it, so the link shows it.
  assert.equal(items[0]?.card?.["name"], "Verschoben");

  const events = (await (await fetch(`${app.origin}/api/events?days=40000`, { headers: { cookie } })).json()) as {
    items: Array<Record<string, unknown>>;
  };
  const listEvent = events.items.find((e) => e["id"] === 7001)!;
  for (const key of Object.keys(listEvent)) assert.ok(key in items[1]!.card!, `event card has ${key}`);
});

test("a malformed or oversized selection is refused with a plain German message", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  const cookie = sessionCookieFor(app.dbPath);

  const twentyOne = Array.from({ length: 21 }, (_, i) => `o${i + 1}`).join(",");
  const twenty = Array.from({ length: 20 }, (_, i) => `o${i + 1}`).join(",");
  assert.equal((await fetch(`${app.origin}/api/auswahl?ids=${twenty}`, { headers: { cookie } })).status, 200);

  for (const ids of [twentyOne, "x12", "o12,", "o-1", "o1.5", "O12", "o", "", "o12;e5"]) {
    const res = await fetch(`${app.origin}/api/auswahl?ids=${encodeURIComponent(ids)}`, { headers: { cookie } });
    assert.equal(res.status, 400, ids);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /Auswahl/, ids);
  }
  assert.equal((await fetch(`${app.origin}/api/auswahl`, { headers: { cookie } })).status, 400);
});

test("the selection needs a session: no cookie, the read token and the assist token all get 401", async () => {
  const app = await startApp({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seed(app.dbPath);
  const url = `${app.origin}/api/auswahl?ids=o9001`;

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: bearer(READ_TOKEN) })).status, 401);
  assert.equal((await fetch(url, { headers: bearer(ASSIST_TOKEN) })).status, 401);
  // The tokens themselves work, so the 401 above is about the route and not a dead key.
  assert.equal((await fetch(`${app.origin}/api/outings`, { headers: bearer(READ_TOKEN) })).status, 200);
  assert.equal((await fetch(`${app.origin}/api/outings`, { headers: bearer(ASSIST_TOKEN) })).status, 200);
});
