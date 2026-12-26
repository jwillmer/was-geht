import { test } from "node:test";
import assert from "node:assert/strict";
import { createHouseholdOfOne, createInvite, join } from "../core/household.ts";
import { GOOGLE, openTestDb, sessionCookieFor, startApp } from "./test-server.ts";

/**
 * Taking something back: a visit, a list's name, a whole list. Who may at all (a person, never a
 * tablet or a token) is in `gate-table.test.ts`; this is whose rows, and what stays.
 */

const NOW = "2026-09-02T00:00:00Z";

/** Anna (1) and Ben (2) share a household, Clara (3) has his own; places 9001 and 9002. */
async function setUp() {
  const app = await startApp(GOOGLE);
  const db = openTestDb(app.dbPath);
  const account = db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  );
  for (const [id, name] of [[2, "Ben"], [3, "Clara"]] as const) {
    account.run(id, `sub-${id}`, `u${id}@example.com`, name, NOW, NOW);
    createHouseholdOfOne(db, id, name, NOW);
  }
  join(db, 2, createInvite(db, 1, NOW).code, NOW);
  const place = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  for (const id of [9001, 9002]) place.run(id, `o-${id}`, `Ort ${id}`, `ort ${id}`, NOW, NOW);
  db.close();

  const as = (userId: number) => {
    const cookie = sessionCookieFor(app.dbPath, userId);
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${app.origin}${path}`, {
        method,
        headers: { cookie, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
  };
  return { app, anna: as(1), ben: as(2), carl: as(3) };
}

type Call = Awaited<ReturnType<typeof setUp>>["anna"];
const visitsOf = async (who: Call, place = 9001) =>
  ((await who("GET", `/api/outings/${place}`)).body["visitLog"] as Array<{ id: number }>).map((v) => v.id);
const listsOf = async (who: Call) =>
  ((await who("GET", "/api/collections")).body["collections"] as Array<{ id: number; name: string; count: number }>);

test("a visit is taken back by anybody in the household and by nobody else", async () => {
  const { anna, ben, carl } = await setUp();
  const made = await anna("POST", "/api/visits", { outingId: 9001, rating: 4 });
  const id = made.body["id"] as number;
  assert.deepEqual(await visitsOf(ben), [id], "the page knows which one to take back");

  assert.equal((await carl("DELETE", `/api/visits/${id}`)).status, 404);
  assert.deepEqual(await visitsOf(anna), [id]);

  assert.deepEqual(await ben("DELETE", `/api/visits/${id}`), { status: 200, body: { ok: true } });
  assert.deepEqual(await visitsOf(anna), []);
  assert.equal((await anna("DELETE", `/api/visits/${id}`)).status, 404);
  assert.equal((await anna("DELETE", "/api/visits/99999999999999999999")).status, 404);
});

test("a visit taken back does not come back when the phone sends it again", async () => {
  const { app, anna, ben } = await setUp();
  const tap = { outingId: 9001, clientRef: "phone-1", visitedOn: "2026-09-01" };
  const first = (await anna("POST", "/api/visits", tap)).body["id"] as number;
  assert.deepEqual(await anna("POST", "/api/visits", tap), { status: 200, body: { id: first, duplicate: true } });

  // Ben takes it back; the replay comes from Anna's phone, whose tap it was.
  await ben("DELETE", `/api/visits/${first}`);
  assert.deepEqual(await anna("POST", "/api/visits", tap), { status: 200, body: { id: null, duplicate: true } });
  assert.deepEqual(await visitsOf(anna), []);

  // The next visit gets a number of its own: a repeated "delete the first" must not reach it.
  const second = (await anna("POST", "/api/visits", { ...tap, clientRef: "phone-2" })).body["id"] as number;
  assert.equal((await anna("DELETE", `/api/visits/${first}`)).status, 404);
  assert.deepEqual(await visitsOf(anna), [second]);

  // Nothing about the visit is kept beside the mark.
  const db = openTestDb(app.dbPath);
  assert.deepEqual(Object.keys(db.prepare("SELECT * FROM deleted_visit").get() as object).sort(),
    ["client_ref", "deleted_at", "household_id", "user_id", "visit_id"]);
  db.close();
});

test("a number the previous release gave out a second time can be taken back too", async () => {
  const { app, anna } = await setUp();
  const tap = (clientRef: string) => ({ outingId: 9001, clientRef, visitedOn: "2026-09-01" });
  const id = (await anna("POST", "/api/visits", tap("before"))).body["id"] as number;
  await anna("DELETE", `/api/visits/${id}`);
  // After going back to the previous image: it knows nothing of `deleted_visit`.
  const db = openTestDb(app.dbPath);
  db.prepare(
    `INSERT INTO visit (id, user_id, household_id, outing_id, visited_on, client_ref, created_at)
     SELECT ?, 1, household_id, 9001, '2026-09-02', 'meanwhile', ? FROM household_member WHERE user_id = 1`,
  ).run(id, NOW);
  db.close();

  assert.deepEqual(await anna("DELETE", `/api/visits/${id}`), { status: 200, body: { ok: true } });
  // Both stay taken back.
  for (const ref of ["before", "meanwhile"]) {
    assert.deepEqual(await anna("POST", "/api/visits", tap(ref)), { status: 200, body: { id: null, duplicate: true } }, ref);
  }
});

test("a visit the assistant recorded can be taken back and said again", async () => {
  const { app, anna } = await setUp();
  const { key } = (await anna("POST", "/api/household/assist-keys", { name: "Küche" })).body as { key: string };
  const say = (what = "") => fetch(`${app.origin}/api/assist/visit${what}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ outingId: 9001 }),
  });
  assert.equal((await say()).status, 201);
  const [id] = await visitsOf(anna);
  assert.equal((await anna("DELETE", `/api/visits/${id}`)).status, 200);
  assert.equal((await say()).status, 201);
  const [again] = await visitsOf(anna);
  assert.ok(again !== undefined && again !== id);

  // Taken back by voice, its number is not given to the next visit either.
  assert.equal((await say("/undo")).status, 200);
  const next = (await anna("POST", "/api/visits", { outingId: 9002 })).body["id"];
  assert.ok(next !== again);
});

test("a list is renamed and deleted by its household only, and no place goes with it", async () => {
  const { anna, ben, carl } = await setUp();
  const id = (await anna("POST", "/api/collections", { name: "Somer" })).body["id"] as number;
  await anna("POST", "/api/collections", { name: "Winter" });
  await anna("POST", `/api/collections/${id}/items`, { outingId: 9001 });

  assert.equal((await carl("PATCH", `/api/collections/${id}`, { name: "Meins" })).status, 404);
  assert.equal((await carl("DELETE", `/api/collections/${id}`)).status, 404);

  assert.deepEqual(await ben("PATCH", `/api/collections/${id}`, { name: "  Sommer " }), { status: 200, body: { id, name: "Sommer" } });
  assert.equal((await ben("PATCH", `/api/collections/${id}`, { name: "SOMMER" })).status, 200, "its own name is not in the way");
  for (const [name, status] of [["Winter", 409], ["Favoriten", 409], ["favoriten", 409], ["", 400], ["   ", 400], [7, 400], ["x".repeat(101), 400]] as const) {
    const refused = await anna("PATCH", `/api/collections/${id}`, { name });
    assert.equal(refused.status, status, String(name));
    assert.ok(refused.body["error"]);
  }
  assert.equal((await anna("POST", "/api/collections", { name: "FAVORITEN" })).status, 409, "it would block the star");
  assert.deepEqual((await listsOf(anna)).map((l) => [l.name, l.count]), [["SOMMER", 1], ["Winter", 0]]);

  assert.deepEqual(await ben("DELETE", `/api/collections/${id}`), { status: 200, body: { ok: true } });
  assert.deepEqual((await listsOf(anna)).map((l) => l.name), ["Winter"]);
  assert.equal((await anna("DELETE", `/api/collections/${id}`)).status, 404);
  assert.equal((await anna("GET", "/api/outings/9001")).status, 200);
});

test("the favourites stay, also a list from before they had a kind", async () => {
  const { app, anna, carl } = await setUp();
  const star = (await anna("POST", "/api/favourites", {})).body["id"] as number;
  const db = openTestDb(app.dbPath);
  const named = Number(db.prepare(
    `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at)
     VALUES (3, (SELECT household_id FROM household_member WHERE user_id = 3), 'Favoriten', 'favoriten', 'list', ?)`,
  ).run(NOW).lastInsertRowid);
  db.close();
  for (const [who, id] of [[anna, star], [carl, named]] as const) {
    assert.equal((await who("PATCH", `/api/collections/${id}`, { name: "Anders" })).status, 400);
    assert.equal((await who("DELETE", `/api/collections/${id}`)).status, 400);
    assert.deepEqual((await listsOf(who)).map((l) => l.id), [id]);
  }
});
