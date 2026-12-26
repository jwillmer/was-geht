import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOUSEHOLD_USER_ID, openDb, type Db } from "../db/index.ts";
import { listOutings, SNOOZE_DAYS } from "../core/outings.ts";
import { assistWrite, isAssistWrite, keyedRateLimiter, MAX_SNOOZE_DAYS, rateLimiter, visitDay, visitRef } from "./assist.ts";
import { createHouseholdOfOne, createInvite, householdOf, join as joinHousehold, leave } from "../core/household.ts";

/**
 * The voice assistant's writes, below HTTP: the date rules, idempotency, undo and the rate
 * limit, all on an injected clock. `gate.test.ts` drives the same thing through a real server
 * and proves who may reach it.
 */

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// Midday in Berlin on 2026-10-10, so neither midnight is near.
const NOW = new Date("2026-10-10T10:00:00Z");
const U = HOUSEHOLD_USER_ID;

function fresh(): Db {
  const dir = mkdtempSync(join(tmpdir(), "wg-assist-"));
  dirs.push(dir);
  const db = openDb(join(dir, "was-geht.db"));
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, municipality, lat, lon, geohash7, status,
                         discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', ?, '2026-09-02', '2026-09-02')`,
  );
  add.run(1, "achalm", "Achalm", "achalm", "Reutlingen", 10);
  add.run(2, "baerenhoehle", "Bärenhöhle", "baerenhoehle", "Sonnenbühl", 30);
  add.run(3, "nebelhoehle", "Nebelhöhle", "nebelhoehle", "Sonnenbühl", 20);
  return db;
}

const write = (db: Db, path: string, body: Record<string, unknown>, now = NOW) =>
  assistWrite(db, U, path, body, now);

const count = (db: Db, sql: string, ...args: Array<string | number>): number =>
  (db.prepare(sql).get(...args) as { n: number }).n;

test("a visit said by voice is stored once per place and day, marked as the assistant's", () => {
  const db = fresh();
  const first = write(db, "/api/assist/visit", { outingId: 1 });
  assert.equal(first.status, 201);
  assert.deepEqual(first.body, { outingId: 1, visitedOn: "2026-10-10", rating: null, duplicate: false });

  const again = write(db, "/api/assist/visit", { outingId: 1, rating: 5 });
  assert.equal(again.status, 200, "said twice is the same visit");
  assert.deepEqual(again.body, { outingId: 1, visitedOn: "2026-10-10", rating: 5, duplicate: true });

  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE user_id = ? AND outing_id = 1", U), 1);
  assert.equal(
    count(db, "SELECT count(*) AS n FROM visit WHERE client_ref = ? AND rating = 5", visitRef(1, "2026-10-10")),
    1,
  );
});

test("the day defaults to Berlin's today, and a future or too-old day is refused", () => {
  // 23:30 UTC on the 10th is already the 11th in Berlin.
  assert.equal(visitDay(undefined, new Date("2026-10-10T23:30:00Z")), "2026-10-11");
  assert.equal(visitDay("2026-10-10", NOW), "2026-10-10");
  assert.equal(visitDay("2026-08-11", NOW), "2026-08-11", "60 days back is still fine");
  for (const raw of ["2026-10-11", "2026-08-10", "2026-02-30", "10.10.2026", 20261010]) {
    assert.equal(typeof visitDay(raw, NOW), "object", String(raw));
  }

  const db = fresh();
  for (const visitedOn of ["2026-10-11", "2026-08-10"]) {
    assert.equal(write(db, "/api/assist/visit", { outingId: 1, visitedOn }).status, 400, visitedOn);
  }
  assert.equal(write(db, "/api/assist/visit", { outingId: 1, rating: 6 }).status, 400);
  assert.equal(write(db, "/api/assist/visit", { outingId: 1, rating: 0 }).status, 400);
  assert.equal(write(db, "/api/assist/visit", { outingId: "1" }).status, 400);
  assert.equal(write(db, "/api/assist/visit", { outingId: 999 }).status, 404);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit"), 0, "nothing refused was stored");
});

test("undo takes back only the assistant's own visit for that place and day", () => {
  const db = fresh();
  // A visit the family logged on a phone, same place and day: not the assistant's to remove.
  db.prepare(
    `INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at, client_ref)
     VALUES (?, 1, 1, '2026-10-10', '2026-10-10T08:00:00Z', 'phone-uuid')`,
  ).run(U);
  write(db, "/api/assist/visit", { outingId: 1 });
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE outing_id = 1"), 2);

  const undone = write(db, "/api/assist/visit/undo", { outingId: 1 });
  assert.equal(undone.status, 200);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE outing_id = 1"), 1);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE client_ref = 'phone-uuid'"), 1);

  assert.equal(write(db, "/api/assist/visit/undo", { outingId: 1 }).status, 404, "nothing left to undo");
});

test("favourite, snooze and unsnooze use the app's own list and snooze, marked as the assistant's", () => {
  const db = fresh();
  assert.equal(write(db, "/api/assist/favourite", { outingId: 2, favourite: true }).status, 200);
  const list = db.prepare("SELECT id, unseal(name) AS name, kind FROM collection WHERE user_id = ?").all(U);
  assert.deepEqual(list.map((c) => ({ ...c })), [{ id: 1, name: "Favoriten", kind: "favourites" }]);
  assert.equal(count(db, "SELECT count(*) AS n FROM collection_item WHERE outing_id = 2 AND via = 'assist'"), 1);
  write(db, "/api/assist/favourite", { outingId: 2, favourite: true });
  assert.equal(count(db, "SELECT count(*) AS n FROM collection"), 1, "the list is made once");
  assert.equal(write(db, "/api/assist/favourite", { outingId: 2 }).status, 400);
  write(db, "/api/assist/favourite", { outingId: 2, favourite: false });
  assert.equal(count(db, "SELECT count(*) AS n FROM collection_item"), 0);

  assert.equal(write(db, "/api/assist/snooze", { outingId: 3 }).status, 200);
  assert.equal(count(db, "SELECT count(*) AS n FROM snooze WHERE outing_id = 3 AND via = 'assist'"), 1);
  const until = (db.prepare("SELECT until FROM snooze").get() as { until: string }).until;
  const days = (Date.parse(until) - Date.now()) / 86_400_000;
  assert.ok(days > 59 && days <= 60, "the app's default 60 days");
  write(db, "/api/assist/unsnooze", { outingId: 3 });
  assert.equal(count(db, "SELECT count(*) AS n FROM snooze"), 0);
});

test("favourites, visited and longest_ago narrow and order the household's places", () => {
  const db = fresh();
  const visit = (outingId: number, day: string) =>
    db.prepare(
      "INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (?, 1, ?, ?, '2026-10-10T00:00:00Z')",
    ).run(U, outingId, day);
  visit(1, "2026-09-01");
  visit(2, "2026-03-01");
  visit(2, "2026-04-01");
  write(db, "/api/assist/favourite", { outingId: 3, favourite: true });
  // Another account's favourite and visit must not count for the household.
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, '42', 't@example.org', 'Test', 0, '2026-09-02', '2026-09-02')`,
  ).run();
  createHouseholdOfOne(db, 2, "Test", "2026-09-02");
  db.prepare("INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (2, 2, 3, '2026-01-01', 'x')").run();

  const ids = (f: Parameters<typeof listOutings>[2]) => listOutings(db, U, f).map((o) => o.id);
  assert.deepEqual(ids({ favouritesOnly: true }), [3]);
  assert.deepEqual(ids({ visitedOnly: true }), [1, 2], "by drive time");
  assert.deepEqual(ids({ order: "longest_ago" }), [2, 1], "last visit 2026-04-01 before 2026-09-01");
  assert.deepEqual(ids({ order: "longest_ago", town: "Reutlingen" }), [1]);
  assert.deepEqual(ids({ visitedOnly: true, q: "höhle" }), [2]);
  assert.deepEqual(ids({ unvisitedOnly: true }), [3]);
});

test("a snooze lasts the days asked for, 1 for the tablet's \"Nicht heute\", else the app's default", () => {
  const db = fresh();
  const daysLeft = () => {
    const until = (db.prepare("SELECT until FROM snooze WHERE outing_id = 3").get() as { until: string }).until;
    return (Date.parse(until) - Date.now()) / 86_400_000;
  };
  for (const [days, expected] of [[1, 1], [MAX_SNOOZE_DAYS, MAX_SNOOZE_DAYS], [undefined, SNOOZE_DAYS]] as const) {
    const res = write(db, "/api/assist/snooze", days === undefined ? { outingId: 3 } : { outingId: 3, days });
    assert.equal(res.status, 200, String(days));
    assert.ok(daysLeft() > expected - 1 && daysLeft() <= expected, `days ${String(days)}`);
  }
});

test("a snooze of no whole number of days from 1 to MAX_SNOOZE_DAYS is a 400 that says so, and stores nothing", () => {
  const db = fresh();
  for (const days of [0, MAX_SNOOZE_DAYS + 1, 1.5, "1", null, -1]) {
    const res = write(db, "/api/assist/snooze", { outingId: 3, days });
    assert.equal(res.status, 400, String(days));
    assert.match(String((res.body as { error: string }).error), /days must be a whole number/);
  }
  assert.equal(count(db, "SELECT count(*) AS n FROM snooze"), 0);
});

test("the rate limit counts writes in a sliding hour on the clock it is given", () => {
  const take = rateLimiter(3, 3_600_000);
  assert.ok(take(0).ok);
  assert.ok(take(1_000).ok);
  assert.ok(take(2_000).ok);
  const refused = take(3_000);
  assert.deepEqual(refused, { ok: false, retryAfterSeconds: 3597 });
  assert.ok(take(3_600_000).ok, "the first write has left the window");
});

test("only the five assist routes, by method and path, are assist writes", () => {
  assert.ok(isAssistWrite("POST", "/api/assist/visit"));
  assert.ok(isAssistWrite("POST", "/api/assist/visit/undo"));
  assert.equal(isAssistWrite("GET", "/api/assist/visit"), false);
  assert.equal(isAssistWrite("DELETE", "/api/assist/visit"), false);
  assert.equal(isAssistWrite("POST", "/api/assist/visit/"), false);
  assert.equal(isAssistWrite("POST", "/api/visits"), false);
});

test("a repeated visit without a rating, or with null, keeps the stored rating", () => {
  const db = fresh();
  write(db, "/api/assist/visit", { outingId: 1, rating: 4 });
  const again = write(db, "/api/assist/visit", { outingId: 1, rating: null });
  assert.equal(again.status, 200);
  assert.equal((again.body as { rating: number }).rating, 4);
  write(db, "/api/assist/visit", { outingId: 1 });
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE rating = 4"), 1);
  write(db, "/api/assist/visit", { outingId: 1, rating: 2 });
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE rating = 2"), 1, "a number replaces it");
});

/** Anna and Ben share a household (Ben joined Anna's); Cleo is a stranger in her own. */
function household(db: Db): { anna: number; ben: number; cleo: number } {
  const add = db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, ?, 0, '2026-09-02', '2026-09-02')`,
  );
  const at = "2026-09-02T00:00:00Z";
  for (const [id, name] of [[2, "Anna"], [3, "Ben"], [4, "Cleo"]] as const) {
    add.run(id, `sub-${id}`, `${name.toLowerCase()}@example.org`, name);
    createHouseholdOfOne(db, id, name, at);
  }
  joinHousehold(db, 3, createInvite(db, 2, at).code, at);
  return { anna: 2, ben: 3, cleo: 4 };
}

test("a household key's visit is the household's: a member sees it, a stranger does not", () => {
  const db = fresh();
  const { anna, ben, cleo } = household(db);
  // Anna's key: the assistant acts as Anna, in the household she shares with Ben.
  assert.equal(assistWrite(db, anna, "/api/assist/visit", { outingId: 1, rating: 4 }, NOW).status, 201);

  const visited = (userId: number) => listOutings(db, userId, { visitedOnly: true }).map((o) => o.id);
  assert.deepEqual(visited(ben), [1], "Ben sees the visit the assistant recorded with Anna's key");
  assert.deepEqual(visited(cleo), [], "a stranger does not");
  const row = { ...(db.prepare("SELECT user_id, via, client_ref FROM visit").get() as object) };
  assert.deepEqual(row, { user_id: anna, via: "assist", client_ref: visitRef(1, "2026-10-10") });
});

test("any member's key corrects or takes back the household's spoken visit, and who recorded it stays", () => {
  const db = fresh();
  const { anna, ben, cleo } = household(db);
  assistWrite(db, ben, "/api/assist/visit", { outingId: 1, rating: 2 }, NOW);

  // "Es war super" said into Anna's key: the same place and day, so the same visit.
  const again = assistWrite(db, anna, "/api/assist/visit", { outingId: 1, rating: 5 }, NOW);
  assert.equal(again.status, 200);
  assert.equal((again.body as { duplicate: boolean }).duplicate, true);
  assert.deepEqual(
    db.prepare("SELECT user_id, rating FROM visit").all().map((r) => ({ ...r })),
    [{ user_id: ben, rating: 5 }],
    "one visit, Ben's still, with the new rating",
  );

  // A stranger's key reaches nothing of it.
  assert.equal(assistWrite(db, cleo, "/api/assist/visit/undo", { outingId: 1 }, NOW).status, 404);
  assistWrite(db, cleo, "/api/assist/visit", { outingId: 1, rating: 1 }, NOW);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE user_id = ? AND rating = 5", ben), 1);

  assert.equal(assistWrite(db, anna, "/api/assist/visit/undo", { outingId: 1 }, NOW).status, 200);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE user_id = ?", ben), 0);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE user_id = ?", cleo), 1, "Cleo's own stays");
});

test("after leaving, a spoken visit lands in the new household; the old one's stays as it was and out of reach", () => {
  const db = fresh();
  const { anna, ben } = household(db);
  const old = householdOf(db, anna);
  assert.equal(assistWrite(db, ben, "/api/assist/visit", { outingId: 1, rating: 2 }, NOW).status, 201);
  const mine = leave(db, ben, "2026-10-10T09:00:00Z");

  const again = assistWrite(db, ben, "/api/assist/visit", { outingId: 1, rating: 4 }, NOW);
  assert.equal(again.status, 201, "a new visit, not the old household's");
  assert.deepEqual(again.body, { outingId: 1, visitedOn: "2026-10-10", rating: 4, duplicate: false });
  assert.deepEqual(
    db.prepare("SELECT household_id, user_id, rating FROM visit ORDER BY id").all().map((r) => ({ ...r })),
    [{ household_id: old, user_id: ben, rating: 2 }, { household_id: mine, user_id: ben, rating: 4 }],
  );

  // Undo reaches only the new household's.
  assert.equal(assistWrite(db, ben, "/api/assist/visit/undo", { outingId: 1 }, NOW).status, 200);
  assert.equal(count(db, "SELECT count(*) AS n FROM visit WHERE household_id = ?", old), 1);
});

test("each key has its own rate limit", () => {
  const take = keyedRateLimiter(2, 3_600_000);
  assert.ok(take("a", 0).ok);
  assert.ok(take("a", 1).ok);
  assert.equal(take("a", 2).ok, false, "key a is spent");
  assert.ok(take("b", 3).ok, "key b is not");
  assert.ok(take("a", 3_600_000).ok, "key a's first write has left the window");
});
