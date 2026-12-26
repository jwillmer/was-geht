import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHouseholdOfOne } from "./household.ts";
import { createPerson, deletePerson, listPeople } from "./people.ts";
import { addBookmark, bookmarkedIds, listBookmarks, removeBookmark } from "./bookmarks.ts";
import { setFacts, userFacts } from "./facts.ts";
import { recentOpened, recordInteractions } from "./interactions.ts";
import { discard, reopen } from "../pipeline/exclusions.ts";
import {
  addToCollection, addVisit, collectionItems, createCollection, getOuting, listOutings, snooze,
} from "./outings.ts";
import { dueNotifications } from "../push/schedule.ts";
import { installSeal } from "../db/seal.ts";

/**
 * Two accounts in one household share the roster, bookmarks, answers, "Zuletzt angesehen" and
 * private discards; an account in another household sees none of it. A and B live together,
 * C alone. B is moved into A's household directly, as joining will do later.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = "2026-09-02T00:00:00Z";
const A = 2;
const B = 3;
const C = 4;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  const user = db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  );
  user.run(A, "a", "a@example.invalid", "Anna Muster", NOW, NOW);
  user.run(B, "b", "b@example.invalid", "Ben", NOW, NOW);
  user.run(C, "c", "c@example.invalid", "Cleo", NOW, NOW);
  const home = createHouseholdOfOne(db, A, "Anna Muster", NOW);
  const old = createHouseholdOfOne(db, B, "Ben", NOW);
  createHouseholdOfOne(db, C, "Cleo", NOW);
  db.prepare("UPDATE household_member SET household_id = ?, role = 'member' WHERE user_id = ?").run(home, B);
  db.prepare("DELETE FROM household WHERE id = ?").run(old);

  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (12, 'a', 'A', 'a', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (5, 'test', 'x1', 'Eningen unter Achalm', 'Lauf', 'lauf', '2099-12-01T17:00:00', 1,
             48.5, 9.3, 10, ?, ?)`,
  ).run(NOW, NOW);
  return db;
}

test("a roster entry written by A is B's too, marked as A's, and not C's", () => {
  const db = freshDb();
  const mia = createPerson(db, A, { name: "Mia", role: "kid", bornYear: 2019 });
  assert.equal(mia.recordedBy, null, "the writer sees no mark on their own entry");

  const forB = listPeople(db, B).find((p) => p.name === "Mia");
  assert.ok(forB, "B sees the entry A made");
  assert.equal(forB.recordedBy, "Anna", "first name only, never the address");
  assert.equal(listPeople(db, C).find((p) => p.name === "Mia"), undefined);

  createPerson(db, B, { name: "Oma", role: "adult" });
  deletePerson(db, B, mia.id);
  assert.deepEqual(listPeople(db, A).map((p) => p.name), ["Oma"], "B may change the shared roster");
});

test("a bookmark set by A is B's, B can remove it, C never sees it", () => {
  const db = freshDb();
  addBookmark(db, A, 5);
  assert.deepEqual(bookmarkedIds(db, B), [5]);
  const card = listBookmarks(db, B)[0] as { recordedBy?: string | null };
  assert.equal(card.recordedBy, "Anna");
  assert.equal((listBookmarks(db, A)[0] as { recordedBy?: string | null }).recordedBy, null);
  assert.deepEqual(bookmarkedIds(db, C), []);
  assert.equal(removeBookmark(db, C, 5), false, "C cannot reach it");

  // B setting the same bell again is one bell, now recorded as B's.
  addBookmark(db, B, 5);
  assert.equal((listBookmarks(db, A)[0] as { recordedBy?: string | null }).recordedBy, "Ben");

  assert.equal(removeBookmark(db, B, 5), true);
  assert.deepEqual(bookmarkedIds(db, A), []);
});

test("a bookmark reminds every member of the household on their own key, and nobody else", () => {
  const db = freshDb();
  addBookmark(db, A, 5);
  const due = dueNotifications(db, new Date("2099-11-30T17:00:00Z")).filter((p) => p.kind === "vorgemerkt");
  assert.deepEqual(due.map((p) => p.userId), [A, B]);
  assert.equal(new Set(due.map((p) => p.dedupeKey)).size, 2, "one reminder per phone owner");
});

test("an answer given by A is B's, B's later answer replaces it, C keeps the corpus's", () => {
  const db = freshDb();
  setFacts(db, A, 12, { toilets: true });
  assert.deepEqual(userFacts(db, B, 12), { toilets: 1 });
  assert.deepEqual(userFacts(db, C, 12), {});

  setFacts(db, B, 12, { toilets: false });
  assert.deepEqual(userFacts(db, A, 12), { toilets: 0 });
  assert.equal(
    (db.prepare("SELECT user_id FROM user_outing_facts WHERE outing_id = 12").get() as { user_id: number }).user_id,
    B,
    "the last writer is who recorded it",
  );
  setFacts(db, B, 12, { toilets: null });
  assert.deepEqual(userFacts(db, A, 12), {}, "any member can clear it");
});

test("what A opened is on B's recently viewed list, marked as A's; C's list stays empty", () => {
  const db = freshDb();
  recordInteractions(db, { userId: A, deviceId: null, kind: "opened", items: [{ kind: "outing", id: 12, ref: "o12" }] }, new Date(NOW));
  assert.deepEqual(
    recentOpened(db, B).map((r) => [r.ref, r.recordedBy]),
    [["o12", "Anna"]],
  );
  assert.deepEqual(recentOpened(db, A).map((r) => [r.ref, r.recordedBy]), [["o12", null]]);
  assert.deepEqual(recentOpened(db, C), []);
});

test("a discard by A is the household's: C cannot lift it, B can", () => {
  const db = freshDb();
  discard(db, { outingId: 12, osmId: "node/12" }, "too_far", { userId: A });
  const keys = [{ kind: "osm_id" as const, key: "node/12" }];
  assert.deepEqual(reopen(db, keys, C), { removed: 0, permanent: 0 });
  assert.deepEqual(reopen(db, keys, B), { removed: 1, permanent: 0 });
});

test("a device's writes are named for the household, an unknown or outside device is not", () => {
  const db = freshDb();
  const device = db.prepare(
    "INSERT INTO device (user_id, name, created_at) VALUES (?, ?, ?)",
  );
  const wall = Number(device.run(A, "Tablet Wohnzimmer", NOW).lastInsertRowid);
  const outside = Number(device.run(C, "Cleos Tablet", NOW).lastInsertRowid);

  addVisit(db, A, { outingId: 12, visitedOn: "2026-09-01" }, `device:${wall}`);
  addVisit(db, A, { outingId: 12, visitedOn: "2026-08-31" }, `device:${outside}`);
  addVisit(db, A, { outingId: 12, visitedOn: "2026-08-30" }, "device:999");
  addVisit(db, A, { outingId: 12, visitedOn: "2026-08-29" }, "assist");
  assert.deepEqual(
    getOuting(db, B, 12)?.visitLog.map((v) => [v.recordedBy, v.via, v.viaName]),
    [
      ["Anna", `device:${wall}`, "Tablet Wohnzimmer"],
      ["Anna", `device:${outside}`, null],
      ["Anna", "device:999", null],
      ["Anna", "assist", null],
    ],
  );

  snooze(db, A, 12, 60, undefined, `device:${wall}`);
  const card = listOutings(db, B, { includeSnoozed: true }).find((o) => o.id === 12);
  assert.equal(card?.snoozed_via_name, "Tablet Wohnzimmer");

  const list = createCollection(db, A, "Herbst");
  addToCollection(db, A, list, 12, `device:${wall}`);
  assert.deepEqual(
    collectionItems(db, B, list).map((o) => [o.recordedBy, o.via, o.viaName]),
    [["Anna", `device:${wall}`, "Tablet Wohnzimmer"]],
  );
  assert.deepEqual(collectionItems(db, A, list).map((o) => o.recordedBy), [null], "no mark for the writer");

  addBookmark(db, A, 5, new Date(NOW), `device:${wall}`);
  const bell = listBookmarks(db, B, new Date(NOW))[0] as { via?: string | null; viaName?: string | null };
  assert.deepEqual([bell.via, bell.viaName], [`device:${wall}`, "Tablet Wohnzimmer"]);

  // C's own device is named for C, never for the household it is not in.
  addBookmark(db, C, 5, new Date(NOW), `device:${outside}`);
  assert.equal((listBookmarks(db, C, new Date(NOW))[0] as { viaName?: string | null }).viaName, "Cleos Tablet");
});
