import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import {
  HouseholdError,
  adoptRows,
  assistScope,
  cancelInvite,
  createAssistKey,
  MAX_ASSIST_KEYS,
  createHouseholdOfOne,
  createInvite,
  householdOf,
  join,
  leave,
  listAssistKeys,
  listInvites,
  members,
  previewJoin,
  removeMember,
  revokeAssistKey,
} from "./household.ts";

const migrationsDir = joinPath(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = "2026-11-26T10:00:00.000Z";
const later = (ms: number): string => new Date(Date.parse(NOW) + ms).toISOString();
const HOUR = 3_600_000;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(joinPath(migrationsDir, f), "utf8"));
  }
  for (let id = 1; id <= 6; id++) {
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                           discovery, drive_minutes, municipality, field_layers, created_at, updated_at)
       VALUES (?, ?, ?, ?, 's', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, 'Eningen', '{}',
               '2026-01-01', '2026-01-01')`,
    ).run(id, `outing-${id}`, `Ort ${id}`, `ort ${id}`);
    db.prepare(
      `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                          family_ok, family_verdict, first_seen_at, last_seen_at)
       VALUES (?, 'jsonld', ?, 'Eningen', 'Fest', 'fest', '2026-12-01T17:00:00', 1, 'kids keyword',
               '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
    ).run(id, `e${id}`);
  }
  return db;
}

function user(db: DatabaseSync, name: string | null, at = NOW): number {
  const id = Number(
    db.prepare(
      `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(`sub-${name}-${Math.random()}`, `${name}@example.org`, name, at, at).lastInsertRowid,
  );
  createHouseholdOfOne(db, id, name, at);
  return id;
}

const HH = "(SELECT household_id FROM household_member WHERE user_id = ?)";
const n = (db: DatabaseSync, sql: string, ...args: Array<number | string>): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...args) as { n: number }).n;

function visit(db: DatabaseSync, u: number, outing: number): void {
  db.prepare(`INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (?, ${HH}, ?, '2026-10-01', ?)`)
    .run(u, u, outing, NOW);
}
function list(db: DatabaseSync, u: number, name: string, slug: string, kind = "list"): number {
  return Number(
    db.prepare(`INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ${HH}, ?, seal_same(?), ?, ?)`)
      .run(u, u, name, slug, kind, NOW).lastInsertRowid,
  );
}
function item(db: DatabaseSync, collection: number, outing: number): void {
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, ?, ?)").run(collection, outing, NOW);
}
function snooze(db: DatabaseSync, u: number, outing: number, until: string): void {
  db.prepare(`INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (?, ${HH}, ?, ?, ?)`)
    .run(u, u, outing, until, NOW);
}
function fact(db: DatabaseSync, u: number, outing: number, value: string, at: string): void {
  db.prepare(`INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at) VALUES (?, ${HH}, ?, 'stroller', ?, ?)`)
    .run(u, u, outing, value, at);
}
function bookmark(db: DatabaseSync, u: number, event: number): void {
  db.prepare(`INSERT INTO event_bookmark (user_id, household_id, event_id, created_at) VALUES (?, ${HH}, ?, ?)`).run(u, u, event, NOW);
}
function discard(db: DatabaseSync, u: number, key: string): void {
  db.prepare(
    `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
     VALUES (?, ${HH}, 'outing_id', ?, 'dull_for_kids', 0, 'g', ?, 'human')`,
  ).run(u, u, key, NOW);
}
function person(db: DatabaseSync, u: number, name: string, role: "kid" | "adult"): void {
  db.prepare(`INSERT INTO person (user_id, household_id, name, role, created_at, updated_at) VALUES (?, ${HH}, ?, ?, ?, ?)`)
    .run(u, u, name, role, NOW, NOW);
}
function interaction(db: DatabaseSync, u: number, outing: number): void {
  db.prepare(`INSERT INTO interaction (user_id, household_id, kind, outing_id, at) VALUES (?, ${HH}, 'opened', ?, ?)`)
    .run(u, u, outing, NOW);
}

const refused = (reason: string) => (err: unknown) => err instanceof HouseholdError && err.reason === reason;

// ---------------------------------------------------------------- invites

test("an invite is shown once, stored as a hash, valid 24 hours, at most 3 open", () => {
  const db = freshDb();
  const anna = user(db, "Anna Muster");
  const inv = createInvite(db, anna, NOW);
  assert.match(inv.code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  assert.equal(inv.expiresAt, later(24 * HOUR));
  const stored = db.prepare("SELECT code_hash FROM household_invite").get() as { code_hash: string };
  assert.ok(!stored.code_hash.includes(inv.code.replace("-", "")), "never the code itself");

  createInvite(db, anna, NOW);
  createInvite(db, anna, NOW);
  assert.throws(() => createInvite(db, anna, NOW), refused("invite_limit"));
  const open = listInvites(db, anna, NOW);
  assert.equal(open.length, 3);
  assert.deepEqual(Object.keys(open[0]!).sort(), ["createdAt", "createdBy", "expiresAt", "id"]);
  assert.equal(open[0]!.createdBy, "Anna");
  assert.equal(JSON.stringify(open).includes(inv.code), false);

  // An expired invite no longer counts against the cap; a cancelled one is gone.
  assert.equal(listInvites(db, anna, later(24 * HOUR)).length, 0);
  assert.ok(cancelInvite(db, anna, open[0]!.id));
  createInvite(db, anna, NOW);
});

test("only a member of that household can cancel its invite", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const eve = user(db, "Eve");
  createInvite(db, anna, NOW);
  const id = listInvites(db, anna, NOW)[0]!.id;
  assert.equal(cancelInvite(db, eve, id), false);
  assert.equal(listInvites(db, anna, NOW).length, 1);
});

test("an invite expires after 24 hours", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben");
  const { code } = createInvite(db, anna, NOW);
  assert.throws(() => join(db, ben, code, later(24 * HOUR)), refused("code"));
  assert.throws(() => previewJoin(db, ben, code, later(24 * HOUR)), refused("code"));
  join(db, ben, code, later(24 * HOUR - 1000));
  assert.equal(householdOf(db, ben), householdOf(db, anna));
});

test("unknown, malformed and used codes are refused alike", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben");
  const cleo = user(db, "Cleo");
  assert.throws(() => previewJoin(db, ben, "AAAAA-AAAAA", NOW), refused("code"));
  assert.throws(() => previewJoin(db, ben, 42, NOW), refused("code"));
  const { code } = createInvite(db, anna, NOW);
  join(db, ben, code.toLowerCase(), NOW);
  // The second join with the same code loses: single use.
  assert.throws(() => join(db, cleo, code, NOW), refused("code"));
  assert.equal(householdOf(db, cleo) === householdOf(db, anna), false);
  assert.equal(members(db, householdOf(db, anna)).length, 2);
});

test("joining is refused for a member already there and from a household of two", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben");
  const cleo = user(db, "Cleo");
  join(db, ben, createInvite(db, anna, NOW).code, NOW);
  const again = createInvite(db, anna, NOW).code;
  assert.throws(() => previewJoin(db, ben, again, NOW), refused("already_member"));
  assert.throws(() => join(db, ben, again, NOW), refused("already_member"));

  // Anna and Ben are two: Ben must leave first before joining Cleo.
  const toCleo = createInvite(db, cleo, NOW).code;
  assert.throws(() => previewJoin(db, ben, toCleo, NOW), refused("not_alone"));
  assert.throws(() => join(db, ben, toCleo, NOW), refused("not_alone"));
  // A refused join does not use the code up.
  assert.equal(previewJoin(db, user(db, "Dora"), toCleo, NOW).householdName, "Cleo");
});

// ---------------------------------------------------------------- preview + merge

test("preview names the household and counts what the joiner brings, without using the code", () => {
  const db = freshDb();
  const anna = user(db, "Anna Muster");
  const ben = user(db, "Ben Beispiel");
  const before = (t: string) => n(db, `${t} WHERE household_id = ?`, householdOf(db, anna));
  visit(db, ben, 1);
  visit(db, ben, 2);
  const benFav = list(db, ben, "Favoriten", "favoriten", "favourites");
  item(db, benFav, 3);
  const regen = list(db, ben, "Regentage", "regentage");
  item(db, regen, 4);
  item(db, regen, 5);
  snooze(db, ben, 1, "2026-12-01");
  bookmark(db, ben, 1);
  person(db, ben, "Carla", "kid");
  discard(db, ben, "6");
  fact(db, ben, 2, "yes", NOW);

  const { code } = createInvite(db, anna, NOW);
  const p = previewJoin(db, ben, code, NOW);
  assert.deepEqual(p, {
    householdName: "Anna",
    owner: "Anna",
    members: ["Anna"],
    inviter: "Anna",
    brings: { visits: 2, lists: 1, listItems: 3, snoozes: 1, bookmarks: 1, roster: 1, discards: 1, answers: 1 },
  });
  assert.equal(JSON.stringify(p).includes("@"), false, "no e-mail");
  assert.equal(previewJoin(db, ben, code, NOW).householdName, "Anna", "preview did not consume");

  const target = householdOf(db, anna);
  const grown = {
    visits: before("visit"),
    snoozes: before("snooze"),
    bookmarks: before("event_bookmark"),
    roster: before("person"),
    discards: before("exclusion"),
    answers: before("user_outing_facts"),
  };
  join(db, ben, code, NOW);
  assert.equal(householdOf(db, ben), target);
  assert.equal(before("visit") - grown.visits, p.brings.visits);
  assert.equal(before("snooze") - grown.snoozes, p.brings.snoozes);
  assert.equal(before("event_bookmark") - grown.bookmarks, p.brings.bookmarks);
  assert.equal(before("person") - grown.roster, p.brings.roster);
  assert.equal(before("exclusion") - grown.discards, p.brings.discards);
  assert.equal(before("user_outing_facts") - grown.answers, p.brings.answers);
  assert.equal(n(db, "collection WHERE household_id = ? AND kind = 'list'", target), p.brings.lists);
  assert.equal(
    n(db, "collection_item ci JOIN collection c ON c.id = ci.collection_id WHERE c.household_id = ?", target),
    p.brings.listItems,
  );
});

test("join merges both sides by the plan's rules and deletes the joiner's old household", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben Beispiel");
  const target = householdOf(db, anna);
  const benHome = householdOf(db, ben);

  // Visits and interactions: all kept.
  visit(db, anna, 1);
  visit(db, ben, 1);
  interaction(db, anna, 1);
  interaction(db, ben, 2);
  // Favourites: union, the joiner's list goes.
  const annaFav = list(db, anna, "Favoriten", "favoriten", "favourites");
  item(db, annaFav, 1);
  item(db, annaFav, 2);
  const benFav = list(db, ben, "Favoriten", "favoriten", "favourites");
  item(db, benFav, 2);
  item(db, benFav, 3);
  // Lists: a clashing slug is renamed, another moves as it is.
  const annaRegen = list(db, anna, "Regentage", "regentage");
  item(db, annaRegen, 1);
  const benRegen = list(db, ben, "Regentage", "regentage");
  item(db, benRegen, 4);
  list(db, ben, "Sommer", "sommer");
  // Snooze: later wins, both ways.
  snooze(db, anna, 1, "2026-12-10");
  snooze(db, ben, 1, "2026-12-01");
  snooze(db, anna, 2, "2026-12-01");
  snooze(db, ben, 2, "2026-12-20");
  snooze(db, ben, 3, "2026-12-05");
  // Facts: newer answer wins.
  fact(db, anna, 1, "anna-new", later(2 * HOUR));
  fact(db, ben, 1, "ben-old", later(HOUR));
  fact(db, anna, 2, "anna-old", later(HOUR));
  fact(db, ben, 2, "ben-new", later(2 * HOUR));
  // Bookmarks and discards: duplicates fold.
  bookmark(db, anna, 1);
  bookmark(db, ben, 1);
  bookmark(db, ben, 2);
  discard(db, anna, "5");
  discard(db, ben, "5");
  discard(db, ben, "6");
  // Roster: append, skip same name and role.
  person(db, anna, "Carla", "kid");
  person(db, ben, "Carla", "kid");
  person(db, ben, "Carla", "adult");
  person(db, ben, "Tom", "kid");

  join(db, ben, createInvite(db, anna, NOW).code, later(3 * HOUR));

  assert.equal(n(db, "household WHERE id = ?", benHome), 0, "old household deleted");
  assert.deepEqual(
    members(db, target).map((m) => [m.name, m.role]),
    [["Anna", "owner"], ["Ben", "member"]],
  );
  assert.equal(n(db, "visit WHERE household_id = ?", target), 2);
  assert.equal(n(db, "visit WHERE household_id = ? AND user_id = ?", target, ben), 1, "still attributed");
  assert.equal(n(db, "interaction WHERE household_id = ?", target), 2);

  const favs = db.prepare("SELECT id FROM collection WHERE household_id = ? AND kind = 'favourites'").all(target) as Array<{ id: number }>;
  assert.deepEqual(favs.map((f) => f.id), [annaFav]);
  const favItems = (db.prepare("SELECT outing_id FROM collection_item WHERE collection_id = ? ORDER BY outing_id").all(annaFav) as Array<{ outing_id: number }>).map((r) => r.outing_id);
  assert.deepEqual(favItems, [1, 2, 3]);
  assert.equal(n(db, "collection WHERE id = ?", benFav), 0);

  const lists = (db.prepare("SELECT id, unseal(name) AS name, unseal(slug) AS slug FROM collection WHERE household_id = ? AND kind = 'list' ORDER BY id").all(target) as Array<{ id: number; name: string; slug: string }>).map((r) => ({ ...r }));
  assert.deepEqual(lists, [
    { id: annaRegen, name: "Regentage", slug: "regentage" },
    { id: benRegen, name: "Regentage (Ben)", slug: "regentage-ben" },
    { id: benRegen + 1, name: "Sommer", slug: "sommer" },
  ]);
  assert.equal(n(db, "collection_item WHERE collection_id = ?", benRegen), 1);

  const snoozes = (db.prepare("SELECT outing_id, until, user_id FROM snooze WHERE household_id = ? ORDER BY outing_id").all(target) as Array<Record<string, unknown>>).map((r) => ({ ...r }));
  assert.deepEqual(snoozes, [
    { outing_id: 1, until: "2026-12-10", user_id: anna },
    { outing_id: 2, until: "2026-12-20", user_id: ben },
    { outing_id: 3, until: "2026-12-05", user_id: ben },
  ]);
  const facts = (db.prepare("SELECT outing_id, value FROM user_outing_facts WHERE household_id = ? ORDER BY outing_id").all(target) as Array<Record<string, unknown>>).map((r) => ({ ...r }));
  assert.deepEqual(facts, [{ outing_id: 1, value: "anna-new" }, { outing_id: 2, value: "ben-new" }]);
  assert.equal(n(db, "event_bookmark WHERE household_id = ?", target), 2);
  assert.equal(n(db, "exclusion WHERE household_id = ?", target), 2);
  const roster = (db.prepare("SELECT unseal(name) AS name, role FROM person WHERE household_id = ? ORDER BY sort_order, id").all(target) as Array<Record<string, unknown>>).map((r) => `${r.name}/${r.role}`);
  assert.deepEqual(roster, ["Carla/kid", "Carla/adult", "Tom/kid"]);

  // Nothing is left behind anywhere for the old household.
  for (const t of ["visit", "collection", "snooze", "user_outing_facts", "event_bookmark", "exclusion", "person", "interaction"]) {
    assert.equal(n(db, `${t} WHERE household_id = ?`, benHome), 0, t);
  }
});

test("a joiner without favourites keeps the target's; a target without them takes the joiner's", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben");
  const benFav = list(db, ben, "Favoriten", "favoriten", "favourites");
  item(db, benFav, 3);
  join(db, ben, createInvite(db, anna, NOW).code, NOW);
  const favs = db.prepare("SELECT id, unseal(slug) AS slug FROM collection WHERE household_id = ? AND kind = 'favourites'").all(householdOf(db, anna)) as Array<{ id: number; slug: string }>;
  assert.equal(favs.length, 1);
  assert.equal(n(db, "collection_item WHERE collection_id = ?", favs[0]!.id), 1);
});

// ---------------------------------------------------------------- leave, remove

test("leaving: a new empty household of one, data stays, owner handed over, keys revoked, devices kept", () => {
  const db = freshDb();
  const anna = user(db, "Anna", "2026-01-01T00:00:00.000Z");
  const ben = user(db, "Ben", "2026-02-01T00:00:00.000Z");
  const cleo = user(db, "Cleo", "2026-03-01T00:00:00.000Z");
  const home = householdOf(db, anna);
  join(db, ben, createInvite(db, anna, NOW).code, later(HOUR));
  join(db, cleo, createInvite(db, anna, NOW).code, later(2 * HOUR));
  visit(db, anna, 1);
  const key = createAssistKey(db, anna, "Küche", NOW);
  const bensKey = createAssistKey(db, ben, "Bad", NOW);
  db.prepare("INSERT INTO device (user_id, name, created_at) VALUES (?, 'Tablet', ?)").run(anna, NOW);

  const mine = leave(db, anna, later(3 * HOUR));
  assert.notEqual(mine, home);
  assert.equal(householdOf(db, anna), mine);
  assert.deepEqual(members(db, mine).map((m) => [m.name, m.role]), [["Anna", "owner"]]);
  assert.equal(n(db, "visit WHERE household_id = ?", mine), 0, "takes nothing");
  assert.equal(n(db, "visit WHERE household_id = ? AND user_id = ?", home, anna), 1, "stays, attributed");
  assert.deepEqual(
    members(db, home).map((m) => [m.name, m.role]),
    [["Ben", "owner"], ["Cleo", "member"]],
    "the longest-standing member becomes owner",
  );
  assert.equal(assistScope(db, key.key, later(3 * HOUR)), null, "the leaver's key is revoked");
  assert.deepEqual(assistScope(db, bensKey.key, later(3 * HOUR)), { userId: ben, householdId: home });
  assert.equal(n(db, "device WHERE user_id = ? AND revoked_at IS NULL", anna), 1, "devices follow the person");

  assert.throws(() => leave(db, anna, NOW), refused("sole_member"));
});

test("only the owner removes a member, never themselves; removal is leaving", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben");
  const eve = user(db, "Eve");
  const home = householdOf(db, anna);
  join(db, ben, createInvite(db, anna, NOW).code, NOW);
  const key = createAssistKey(db, ben, "Bad", NOW);
  assert.throws(() => removeMember(db, ben, anna, NOW), refused("not_owner"));
  assert.throws(() => removeMember(db, anna, anna, NOW), refused("self"));
  assert.throws(() => removeMember(db, anna, eve, NOW), refused("not_member"));
  removeMember(db, anna, ben, NOW);
  assert.notEqual(householdOf(db, ben), home);
  assert.equal(members(db, home).length, 1);
  assert.equal(assistScope(db, key.key, NOW), null);
});

// ---------------------------------------------------------------- assistant keys

test("assistant keys: shown once, hash stored, scoped to the creator and household, revocable", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const ben = user(db, "Ben");
  const eve = user(db, "Eve");
  join(db, ben, createInvite(db, anna, NOW).code, NOW);
  const k = createAssistKey(db, anna, "Küche", NOW);
  assert.ok(k.key.length >= 40);
  assert.equal(n(db, "assist_key WHERE key_hash = ?", k.key), 0);
  // A key nobody has used yet says so: "noch nie benutzt", not the time it was made.
  const used = () => (db.prepare("SELECT last_used_at FROM assist_key WHERE id = ?").get(k.id) as { last_used_at: string | null }).last_used_at;
  assert.equal(used(), null);
  assert.equal(listAssistKeys(db, anna)[0]!.lastUsedAt, null);
  assert.deepEqual(assistScope(db, k.key, NOW), { userId: anna, householdId: householdOf(db, anna) });
  assert.equal(assistScope(db, "nope", NOW), null);
  assert.equal(assistScope(db, undefined, NOW), null);

  const listed = listAssistKeys(db, ben);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.name, "Küche");
  assert.equal(listed[0]!.createdBy, "Anna");
  assert.equal(JSON.stringify(listed).includes(k.key), false);
  assert.throws(() => createAssistKey(db, anna, "  ", NOW), refused("name"));

  // The first use is stamped; after that last_used_at moves at most every few minutes.
  assert.equal(used(), NOW);
  assistScope(db, k.key, later(60_000));
  assert.equal(used(), NOW);
  assistScope(db, k.key, later(10 * 60_000));
  assert.equal(used(), later(10 * 60_000));

  assert.equal(revokeAssistKey(db, eve, k.id, NOW), false, "another household cannot");
  assert.ok(revokeAssistKey(db, ben, k.id, NOW), "any member can");
  assert.equal(assistScope(db, k.key, NOW), null);
  assert.equal(listAssistKeys(db, anna).length, 0);
});

// ---------------------------------------------------------------- adoptRows

test("adoptRows moves one account's visits and favourites into another's household", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  visit(db, HOUSEHOLD_USER_ID, 1);
  const sFav = list(db, HOUSEHOLD_USER_ID, "Favoriten", "favoriten", "favourites");
  item(db, sFav, 2);
  item(db, sFav, 3);
  const aFav = list(db, anna, "Favoriten", "favoriten", "favourites");
  item(db, aFav, 3);
  const before = members(db, householdOf(db, HOUSEHOLD_USER_ID)).length;

  assert.deepEqual(adoptRows(db, HOUSEHOLD_USER_ID, anna, NOW), { visits: 1, favourites: 1 });
  assert.equal(n(db, "visit WHERE household_id = ? AND user_id = ?", householdOf(db, anna), anna), 1);
  assert.equal(n(db, "collection_item WHERE collection_id = ?", aFav), 2);
  assert.equal(members(db, householdOf(db, HOUSEHOLD_USER_ID)).length, before, "memberships untouched");
  assert.notEqual(householdOf(db, HOUSEHOLD_USER_ID), householdOf(db, anna));

  // A target with no favourites list gets one.
  const ben = user(db, "Ben");
  item(db, sFav, 4);
  assert.deepEqual(adoptRows(db, HOUSEHOLD_USER_ID, ben, NOW), { visits: 0, favourites: 2 });
});

test("members list the owner first, then the others by when they joined", () => {
  const db = freshDb();
  const anna = user(db, "Anna", "2026-01-01T00:00:00.000Z");
  const ben = user(db, "Ben", "2026-02-01T00:00:00.000Z");
  const carla = user(db, "Carla", "2026-03-01T00:00:00.000Z");
  const home = householdOf(db, anna);
  join(db, carla, createInvite(db, anna, NOW).code, later(HOUR));
  // The owner's own row can carry a later date than a member's (a household carried over by an
  // update, or one whose owner was handed over): the owner still comes first.
  db.prepare("UPDATE household_member SET joined_at = ? WHERE user_id = ?").run(later(5 * HOUR), anna);
  assert.deepEqual(members(db, home).map((m) => m.name), ["Anna", "Carla"]);
  assert.deepEqual(previewJoin(db, ben, createInvite(db, anna, NOW).code, NOW).members, ["Anna", "Carla"]);
});

test("a household has a limited number of live assistant keys, and revoking one makes room", () => {
  const db = freshDb();
  const anna = user(db, "Anna");
  const first = createAssistKey(db, anna, "Schlüssel", NOW);
  for (let i = 1; i < MAX_ASSIST_KEYS; i++) createAssistKey(db, anna, "Schlüssel", NOW);
  assert.throws(() => createAssistKey(db, anna, "Schlüssel", NOW), { reason: "key_limit" });
  assert.equal(revokeAssistKey(db, anna, first.id, NOW), true);
  createAssistKey(db, anna, "Schlüssel", NOW);
});
