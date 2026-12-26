import { test } from "node:test";
import assert from "node:assert/strict";
import { createHouseholdOfOne } from "../core/household.ts";
import {
  ASSIST_TOKEN,
  GOOGLE,
  openTestDb,
  pairedDevice,
  READ_TOKEN,
  sessionCookieFor,
  startApp,
} from "./test-server.ts";

/**
 * What a paired device does is recorded under its user, marked as the device's: `via` on the
 * four writes it may make, and the interaction log behind "Zuletzt angesehen". Driven through a
 * real server, like `gate.test.ts`, because who the writer is comes from the viewer the gate
 * resolved, never from the body.
 */

const NOW = "2026-09-02T00:00:00Z";

/** A session cookie for `userId`, creating that account if it is not user 1. */
function signIn(dbPath: string, userId = 1): string {
  const db = openTestDb(dbPath);
  db.prepare(
    `INSERT OR IGNORE INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, 'B', 0, ?, ?)`,
  ).run(userId, `sub-${userId}`, `u${userId}@example.com`, NOW, NOW);
  createHouseholdOfOne(db, userId, "B", NOW);
  db.close();
  return sessionCookieFor(dbPath, userId);
}

/** Places 9001..9004 and one event far enough ahead that the clock never retires it. */
function seed(dbPath: string): void {
  const db = openTestDb(dbPath);
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  for (const id of [9001, 9002, 9003, 9004]) add.run(id, `o-${id}`, `Ort ${id}`, `ort ${id}`, NOW, NOW);
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (7001, 'test', 'x1', 'Eningen unter Achalm', 'Laternenlauf', 'laternenlauf',
             '2099-12-01T17:00:00', 1, 48.5, 9.3, 10, ?, ?)`,
  ).run(NOW, NOW);
  db.close();
}

const send = (origin: string, method: string, path: string, cookie: string, body?: unknown) =>
  fetch(`${origin}${path}`, {
    method,
    headers: { cookie, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test("a device's visit, bookmark, snooze and list entry carry its mark; a person's carry none", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  const user = signIn(app.dbPath);
  const device = pairedDevice(app.dbPath, 1, "Wohnzimmer");
  const created = await send(app.origin, "POST", "/api/collections", user, { name: "Sommer" });
  assert.equal(created.status, 201);
  const list = ((await created.json()) as { id: number }).id;

  // The body tries to set `via` on every write; the server must ignore it.
  const forged = { via: "assist" };
  for (const [cookie, outing] of [[device.cookie, 9001], [user, 9002]] as const) {
    const visit = await send(app.origin, "POST", "/api/visits", cookie, { outingId: outing, ...forged });
    assert.equal(visit.status, 201);
    assert.equal((await send(app.origin, "POST", `/api/outings/${outing}/snooze`, cookie, { days: 3, ...forged })).status, 200);
    assert.equal((await send(app.origin, "POST", `/api/collections/${list}/items`, cookie, { outingId: outing, ...forged })).status, 201);
  }
  assert.equal((await send(app.origin, "POST", "/api/events/7001/bookmark", device.cookie, forged)).status, 201);

  const db = openTestDb(app.dbPath);
  const mark = `device:${device.id}`;
  const via = (sql: string, ...args: number[]) =>
    (db.prepare(sql).get(...args) as { via: string | null } | undefined)?.via;
  assert.equal(via("SELECT via FROM visit WHERE outing_id = ?", 9001), mark);
  assert.equal(via("SELECT via FROM snooze WHERE outing_id = ?", 9001), mark);
  assert.equal(via("SELECT via FROM collection_item WHERE outing_id = ?", 9001), mark);
  assert.equal(via("SELECT via FROM event_bookmark WHERE event_id = ?", 7001), mark);
  assert.equal(via("SELECT via FROM visit WHERE outing_id = ?", 9002), null);
  assert.equal(via("SELECT via FROM snooze WHERE outing_id = ?", 9002), null);
  assert.equal(via("SELECT via FROM collection_item WHERE outing_id = ?", 9002), null);
  db.close();

  // A person's bookmark of the same event: deleted and set again by the user, unmarked.
  assert.equal((await send(app.origin, "DELETE", "/api/events/7001/bookmark", user)).status, 200);
  assert.equal((await send(app.origin, "POST", "/api/events/7001/bookmark", user, forged)).status, 201);
  const again = openTestDb(app.dbPath);
  const row = again.prepare("SELECT via FROM event_bookmark WHERE event_id = ?").get(7001) as { via: string | null };
  assert.equal(row.via, null);
  again.close();
});

test("interactions are recorded once per ten minutes, with the device, and bad input is a 400", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  const user = signIn(app.dbPath);
  const device = pairedDevice(app.dbPath, 1, "Wohnzimmer");

  const post = (cookie: string, body: unknown) => send(app.origin, "POST", "/api/interactions", cookie, body);
  assert.equal((await post(device.cookie, { kind: "opened", items: ["o9001", "e7001", "o404"] })).status, 204);
  assert.equal((await post(device.cookie, { kind: "opened", items: ["o9001"] })).status, 204);
  assert.equal((await post(user, { kind: "shown", items: ["o9001", "o9002"] })).status, 204);
  for (const bad of [
    { kind: "opened", items: ["x1"] },
    { kind: "seen", items: ["o9001"] },
    { kind: "opened", items: Array.from({ length: 21 }, (_, i) => `o${i}`) },
    { kind: "opened" },
  ]) {
    assert.equal((await post(user, bad)).status, 400, JSON.stringify(bad));
  }

  const db = openTestDb(app.dbPath);
  const rows = db
    .prepare("SELECT device_id, kind, outing_id, event_id FROM interaction ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  db.close();
  assert.deepEqual(rows, [
    { device_id: device.id, kind: "opened", outing_id: 9001, event_id: null },
    { device_id: device.id, kind: "opened", outing_id: null, event_id: 7001 },
    { device_id: null, kind: "shown", outing_id: 9001, event_id: null },
    { device_id: null, kind: "shown", outing_id: 9002, event_id: null },
  ]);
});

test("recently viewed: newest first, with cards and the device's name, and only one's own", async () => {
  const app = await startApp(GOOGLE);
  seed(app.dbPath);
  const user = signIn(app.dbPath);
  const other = signIn(app.dbPath, 2);
  const device = pairedDevice(app.dbPath, 1, "Wohnzimmer");
  const db = openTestDb(app.dbPath);
  const add = db.prepare(
    "INSERT INTO interaction (user_id, household_id, device_id, kind, outing_id, event_id, at) VALUES (1, 1, ?, ?, ?, ?, ?)",
  );
  add.run(null, "opened", 9001, null, "2026-11-01T10:00:00Z");
  add.run(device.id, "opened", null, 7001, "2026-11-01T11:00:00Z");
  add.run(null, "shown", 9003, null, "2026-11-01T12:00:00Z"); // shown is not "viewed"
  add.run(device.id, "opened", 9002, null, "2026-11-01T09:00:00Z");
  add.run(null, "opened", 9002, null, "2026-11-01T13:00:00Z");
  // An event that has since finished is left out, not shown as a gap.
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (7002, 'test', 'x2', 'Eningen unter Achalm', 'Vorbei', 'vorbei',
             '2001-01-01T17:00:00', 1, 48.5, 9.3, 10, ?, ?)`,
  ).run(NOW, NOW);
  add.run(null, "opened", null, 7002, "2026-11-01T14:00:00Z");
  db.close();

  const res = await send(app.origin, "GET", "/api/interactions/recent", user);
  assert.equal(res.status, 200);
  const { items } = (await res.json()) as {
    items: Array<{ ref: string; kind: string; at: string; deviceName: string | null; card: Record<string, unknown> }>;
  };
  assert.deepEqual(items.map((i) => [i.ref, i.kind, i.at, i.deviceName]), [
    ["o9002", "outing", "2026-11-01T13:00:00Z", null],
    ["e7001", "event", "2026-11-01T11:00:00Z", "Wohnzimmer"],
    ["o9001", "outing", "2026-11-01T10:00:00Z", null],
  ]);
  assert.equal(items[0]?.card["name"], "Ort 9002");
  assert.equal(items[1]?.card["title"], "Laternenlauf");

  // The device sees its user's history; another account sees none of it.
  assert.equal(((await (await send(app.origin, "GET", "/api/interactions/recent", device.cookie)).json()) as { items: unknown[] }).items.length, 3);
  const theirs = await send(app.origin, "GET", "/api/interactions/recent", other);
  assert.equal(theirs.status, 200);
  assert.deepEqual(await theirs.json(), { items: [] });
});

test("neither the read nor the assist token reaches the browsing log", async () => {
  const app = await startApp({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seed(app.dbPath);
  for (const token of [READ_TOKEN, ASSIST_TOKEN]) {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const read = await fetch(`${app.origin}/api/interactions/recent`, { headers });
    assert.equal(read.status, 401);
    const write = await fetch(`${app.origin}/api/interactions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "opened", items: ["o9001"] }),
    });
    assert.equal(write.status, 401);
  }
  const db = openTestDb(app.dbPath);
  assert.equal((db.prepare("SELECT count(*) AS n FROM interaction").get() as { n: number }).n, 0);
  db.close();
});
