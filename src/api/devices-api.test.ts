import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHouseholdOfOne } from "../core/household.ts";
import {
  ASSIST_TOKEN,
  deviceCookieFor,
  GOOGLE,
  type Instance,
  openTestDb,
  READ_TOKEN,
  sessionCookieFor,
  startApp,
  startServer,
} from "./test-server.ts";

/**
 * `/api/devices`: a signed-in person manages the tablets that browse as them.
 *
 * Driven through a real server, the way `gate.test.ts` drives the gate: who may reach these
 * routes is decided by the gate, the device allow-list and the handler together, and only a
 * running server asks all three at once. Only a signed-in PERSON gets through; a device, a
 * bearer token and nobody at all are each refused at their own layer.
 */

/** The public address the link must carry: deliberately NOT the address the test talks to. */
const ADDRESS = "https://wohin.example.de";

const SIGNED_IN = {
  ...GOOGLE,
  APP_ORIGIN: ADDRESS,
  WASGEHT_ALLOWED_EMAILS: "owner@example.com, user2@example.com",
};

function openDb(dbPath: string): DatabaseSync {
  const db = openTestDb(dbPath);
  // User 1 is the household until its owner signs in, which writes their address over it. A
  // session or a device only ever exists after that, and the allowed list is checked against it.
  db.prepare("UPDATE app_user SET email = 'owner@example.com' WHERE id = 1 AND unseal(email) = 'haushalt@localhost'").run();
  return db;
}

/** A live session for `userId`, minted the way `openSession` does. User 2 is created on demand. */
function signIn(dbPath: string, userId = 1): string {
  const db = openDb(dbPath);
  if (userId !== 1) {
    db.prepare(
      `INSERT OR IGNORE INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES (?, ?, ?, 'Andere', 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
    ).run(userId, `sub-${userId}`, `user${userId}@example.com`);
    createHouseholdOfOne(db, userId, "Andere", "2026-09-02T00:00:00Z");
  }
  db.close();
  return sessionCookieFor(dbPath, userId);
}

function pairDevice(dbPath: string, userId = 1): string {
  openDb(dbPath).close();
  return deviceCookieFor(dbPath, userId);
}

const asUser = (cookie: string) => ({ cookie });

async function call(
  app: Instance,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await fetch(`${app.origin}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? null : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null, headers: res.headers };
}

type Created = { id: number; name: string; code: string; link: string; expiresAt: string };

test("a signed-in person adds, lists, re-pairs and removes a device", async () => {
  const app = await startServer(SIGNED_IN);
  const me = asUser(signIn(app.dbPath));

  const empty = await call(app, "GET", "/api/devices", me);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { devices: [] });

  const made = await call(app, "POST", "/api/devices", me, { name: "  Wohnzimmer-Tablet " });
  assert.equal(made.status, 201);
  assert.equal(made.headers.get("cache-control"), "no-store");
  const c = made.body as Created;
  assert.equal(c.name, "Wohnzimmer-Tablet");
  assert.match(c.code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  assert.equal(c.link, `${ADDRESS}/koppeln#${c.code}`, "the configured public address, not the request's");
  assert.ok(Date.parse(c.expiresAt) > Date.now());

  const listed = await call(app, "GET", "/api/devices", me);
  assert.equal(listed.status, 200);
  const devices = (listed.body as { devices: Array<Record<string, unknown>> }).devices;
  assert.equal(devices.length, 1);
  assert.deepEqual(Object.keys(devices[0]!).sort(), [
    "createdAt", "id", "lastSeenAt", "name", "pairedAt", "pairingExpiresAt", "pending",
  ]);
  assert.equal(devices[0]!.pending, true);
  assert.equal(devices[0]!.pairingExpiresAt, c.expiresAt);
  const raw = JSON.stringify(listed.body);
  assert.ok(!raw.includes(c.code) && !raw.includes(c.code.replace("-", "")), "the code is never listed");
  assert.ok(!/hash/i.test(raw), "no hash is listed");

  const again = await call(app, "POST", `/api/devices/${c.id}/pairing`, me);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get("cache-control"), "no-store");
  const p = again.body as Created;
  assert.notEqual(p.code, c.code);
  assert.equal(p.link, `${ADDRESS}/koppeln#${p.code}`);
  assert.equal(p.id, c.id);

  const gone = await call(app, "DELETE", `/api/devices/${c.id}`, me);
  assert.equal(gone.status, 204);
  assert.deepEqual((await call(app, "GET", "/api/devices", me)).body, { devices: [] });
  assert.equal((await call(app, "DELETE", `/api/devices/${c.id}`, me)).status, 404, "already removed");
  assert.equal((await call(app, "POST", `/api/devices/${c.id}/pairing`, me)).status, 404, "revoked");

  assert.ok(!app.output().includes(c.code) && !app.output().includes(p.code), "no code in the log");
});

test("a bad name is 400 and the eleventh device is 409, both in German", async () => {
  const app = await startApp(SIGNED_IN);
  const me = asUser(signIn(app.dbPath));

  for (const name of ["", "   ", "x".repeat(41), "a\nb", 7]) {
    const res = await call(app, "POST", "/api/devices", me, { name });
    assert.equal(res.status, 400, JSON.stringify(name));
    assert.match((res.body as { error: string }).error, /Name/);
  }
  const notJson = await fetch(`${app.origin}/api/devices`, {
    method: "POST",
    headers: { ...me, "content-type": "application/json" },
    body: "{nope",
  });
  assert.equal(notJson.status, 400);
  await notJson.body?.cancel();

  for (let i = 1; i <= 10; i++) {
    assert.equal((await call(app, "POST", "/api/devices", me, { name: `Gerät ${i}` })).status, 201);
  }
  const full = await call(app, "POST", "/api/devices", me, { name: "Gerät 11" });
  assert.equal(full.status, 409);
  assert.match((full.body as { error: string }).error, /Höchstens 10 Geräte/);
});

test("another person's device is 404 to every route, and stays untouched", async () => {
  const app = await startApp(SIGNED_IN);
  const owner = asUser(signIn(app.dbPath, 1));
  const other = asUser(signIn(app.dbPath, 2));
  const c = (await call(app, "POST", "/api/devices", owner, { name: "Tablet" })).body as Created;

  assert.deepEqual((await call(app, "GET", "/api/devices", other)).body, { devices: [] });
  assert.equal((await call(app, "POST", `/api/devices/${c.id}/pairing`, other)).status, 404);
  assert.equal((await call(app, "DELETE", `/api/devices/${c.id}`, other)).status, 404);
  assert.equal((await call(app, "DELETE", "/api/devices/99999", owner)).status, 404, "unknown id");

  const mine = (await call(app, "GET", "/api/devices", owner)).body as { devices: Array<{ pairingExpiresAt: string }> };
  assert.equal(mine.devices.length, 1);
  assert.equal(mine.devices[0]!.pairingExpiresAt, c.expiresAt, "the other person's re-pair did not replace the code");
});

test("a device, nobody, and the read and assist keys cannot reach device management", async () => {
  const app = await startApp({ ...SIGNED_IN, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  const device = { cookie: pairDevice(app.dbPath) };
  const routes: Array<[string, string, unknown]> = [
    ["GET", "/api/devices", undefined],
    ["POST", "/api/devices", { name: "Noch eins" }],
    ["POST", "/api/devices/1/pairing", undefined],
    ["DELETE", "/api/devices/1", undefined],
  ];
  for (const [method, path, body] of routes) {
    const label = `${method} ${path}`;
    assert.equal((await call(app, method, path, device, body)).status, 403, `device: ${label}`);
    assert.equal((await call(app, method, path, {}, body)).status, 401, `nobody: ${label}`);
    for (const token of [READ_TOKEN, ASSIST_TOKEN]) {
      const res = await call(app, method, path, { authorization: `Bearer ${token}` }, body);
      assert.equal(res.status, 401, `bearer: ${label}`);
    }
  }
  const db = openDb(app.dbPath);
  const { n } = db.prepare("SELECT count(*) AS n FROM device").get() as { n: number };
  db.close();
  assert.equal(n, 1, "only the device the test paired exists");
});

test("with sign-in off there is no person, so there are no devices to manage", async () => {
  const app = await startApp({ WASGEHT_AUTH: "off" });
  const res = await call(app, "POST", "/api/devices", {}, { name: "Tablet" });
  assert.equal(res.status, 403);
  assert.equal((await call(app, "GET", "/api/devices", {})).status, 403);
});

test("a device stars a place when there is no favourites list yet, but cannot make any other list", async () => {
  const app = await startApp(SIGNED_IN);
  const device = { cookie: pairDevice(app.dbPath) };
  const db = openDb(app.dbPath);
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, created_at, updated_at)
     VALUES (9301, 'stern', 'Stern', 'stern', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 'x', 'x')`,
  ).run();
  const deviceId = (db.prepare("SELECT id FROM device").get() as { id: number }).id;
  assert.equal((db.prepare("SELECT count(*) AS n FROM collection WHERE user_id = 1").get() as { n: number }).n, 0);
  db.close();

  // The star: make sure the favourites list exists, then put the place in it.
  const ensured = await call(app, "POST", "/api/favourites", device);
  assert.equal(ensured.status, 200);
  const { id } = ensured.body as { id: number };
  assert.deepEqual((await call(app, "POST", "/api/favourites", device)).body, { id }, "asked twice, still one list");
  const added = await call(app, "POST", `/api/collections/${id}/items`, device, { outingId: 9301 });
  assert.ok(added.status === 200 || added.status === 201, `add answered ${added.status}`);

  const check = openDb(app.dbPath);
  const lists = check.prepare("SELECT id, unseal(name) AS name, kind FROM collection WHERE user_id = 1").all();
  const item = check.prepare("SELECT via FROM collection_item WHERE collection_id = ? AND outing_id = 9301").get(id) as
    | { via: string | null }
    | undefined;
  check.close();
  assert.deepEqual(lists.map((l) => ({ ...l })), [{ id, name: "Favoriten", kind: "favourites" }]);
  assert.equal(item?.via, `device:${deviceId}`);

  // Any other list is still the person's to make.
  assert.equal((await call(app, "POST", "/api/collections", device, { name: "Meins", kind: "list" })).status, 403);
  assert.equal(
    (await call(app, "POST", "/api/collections", device, { name: "Favoriten", kind: "favourites" })).status,
    403,
  );
});
