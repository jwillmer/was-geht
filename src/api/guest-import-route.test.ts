import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deviceCookieFor,
  openTestDb,
  PUBLIC,
  READ_TOKEN,
  sessionCookieFor,
  startApp,
} from "./test-server.ts";

/**
 * `POST /api/guest/import` through a real server: a signed-in person only, the usual cross-site
 * check, its own body limit, the importer's refusals as 400/413, and a replay that writes nothing.
 * The merge rules themselves are `core/guest-import.test.ts`'s.
 */

/** Account 2 in a household of its own, signed in; and two published places. */
function seed(dbPath: string): string {
  const db = openTestDb(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  add.run(9001, "eins", "Eins", "eins", now, now);
  add.run(9002, "zwei", "Zwei", "zwei", now, now);
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, 'sub-2', 'u2@example.org', 'Gast Familie', 0, ?, ?)`,
  ).run(now, now);
  const household = Number(
    db.prepare("INSERT INTO household (name, created_at, created_by) VALUES ('Gast', ?, 2)").run(now).lastInsertRowid,
  );
  db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (2, ?, 'owner', ?)").run(household, now);
  db.close();
  return sessionCookieFor(dbPath, 2);
}

const store = (over: Record<string, unknown> = {}) => ({
  version: 1,
  importId: "3f0e8c1e-0000-4000-8000-000000000001",
  favourites: [9001],
  visits: [{ clientRef: "v-1", outingId: 9001, visitedOn: "2026-10-01", rating: 5 }],
  discards: [{ outingId: 9002, reason: "too_far" }],
  ...over,
});

const post = (origin: string, headers: Record<string, string>, body: unknown) =>
  fetch(`${origin}/api/guest/import`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

function counts(dbPath: string): Record<string, number> {
  const db = openTestDb(dbPath);
  const out: Record<string, number> = {};
  for (const t of ["visit", "collection_item", "exclusion", "guest_import", "household"]) {
    out[t] = (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  }
  db.close();
  return out;
}

test("a signed-in person imports their guest store once; a replay answers the same and writes nothing", async () => {
  const app = await startApp(PUBLIC);
  const me = seed(app.dbPath);

  const first = await post(app.origin, { cookie: me }, store());
  assert.equal(first.status, 200);
  const result = (await first.json()) as { importId: string; imported: Record<string, number> };
  assert.equal(result.importId, store().importId);
  assert.equal(result.imported["visits"], 1);
  assert.equal(result.imported["discards"], 1);
  const after1 = counts(app.dbPath);
  assert.equal(after1["visit"], 1);
  assert.equal(after1["guest_import"], 1);

  const again = await post(app.origin, { cookie: me }, store());
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), result, "the stored answer");
  assert.deepEqual(counts(app.dbPath), after1, "nothing written twice");

  // The visit is the household's now.
  const list = (await (await fetch(`${app.origin}/api/outings?visited=1`, { headers: { cookie: me } })).json()) as {
    items: Array<{ id: number }>;
  };
  assert.deepEqual(list.items.map((o) => o.id), [9001]);
});

test("everybody but a signed-in person is refused, and nothing is written", async () => {
  const app = await startApp({ ...PUBLIC, WASGEHT_READ_TOKEN: READ_TOKEN });
  const me = seed(app.dbPath);
  const before = counts(app.dbPath);

  const guest = await post(app.origin, {}, store());
  assert.equal(guest.status, 401);
  assert.equal(((await guest.json()) as { reason?: string }).reason, "guest");

  const device = await post(app.origin, { cookie: deviceCookieFor(app.dbPath, 2) }, store());
  assert.equal(device.status, 403, "a paired tablet");

  const token = await post(app.origin, { authorization: `Bearer ${READ_TOKEN}` }, store());
  assert.equal(token.status, 401, "a token caller");

  const forged = await post(app.origin, { cookie: me, "sec-fetch-site": "cross-site", origin: "https://evil.example" }, store());
  assert.equal(forged.status, 403, "from another site");

  assert.equal((await fetch(`${app.origin}/api/guest/import`, { headers: { cookie: me } })).status, 405);
  assert.deepEqual(counts(app.dbPath), before);

  const off = await startApp({ WASGEHT_AUTH: "off" });
  assert.equal((await post(off.origin, {}, store())).status, 403, "sign-in off: no account to import into");
});

test("a bad payload is 400, a too large one 413, with the importer's reason", async () => {
  const app = await startApp(PUBLIC);
  const me = seed(app.dbPath);
  const before = counts(app.dbPath);

  const cases: Array<[unknown, number, string]> = [
    ["{not json", 400, "payload"],
    [store({ version: 2 }), 400, "version"],
    [store({ importId: "" }), 400, "payload"],
    [store({ visits: "lots" }), 400, "payload"],
    [store({ favourites: Array.from({ length: 2001 }, () => 9001) }), 413, "too_large"],
    // Over the body limit itself: 2.1 MB of note.
    [store({ discards: [{ outingId: 9002, reason: "too_far", note: "x".repeat(2_100_000) }] }), 413, "too_large"],
  ];
  for (const [body, status, reason] of cases) {
    const res = await post(app.origin, { cookie: me }, body);
    assert.equal(res.status, status, reason);
    assert.equal(((await res.json()) as { reason?: string }).reason, reason);
  }
  const plain = await fetch(`${app.origin}/api/guest/import`, {
    method: "POST",
    headers: { cookie: me, "content-type": "text/plain" },
    body: JSON.stringify(store()),
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(counts(app.dbPath), before);

  // A store over the usual 1 MB API limit but under its own is accepted.
  const big = await post(app.origin, { cookie: me }, store({ discards: [{ outingId: 9002, reason: "too_far", note: "y".repeat(1_200_000) }] }));
  assert.equal(big.status, 200);
});
