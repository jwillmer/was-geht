import assert from "node:assert/strict";

import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addToCollection,
  addVisit,
  collectionItems,
  countOutings,
  createCollection,
  favouriteIds,
  favouritesCollection,
  findFallback,
  getOuting,
  listCollections,
  listDiscarded,
  listOutings,
  metadata,
  removeFromCollection,
  snooze,
  unsnooze,
  unsnoozeAll,
} from "./outings.ts";
import { createHouseholdOfOne, householdOf, leave } from "./household.ts";
import { installSeal } from "../db/seal.ts";

/**
 * Two accounts in one household see one set of visits, lists, snoozes, discards and answers;
 * a third account, alone in its own, sees none of it.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function makeOuting(db: DatabaseSync, name: string, tags: string[] = []): number {
  const res = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, extras, created_at, updated_at)
       VALUES (?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', 20, '{}', '{}',
               '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run(name.toLowerCase(), name, name.toLowerCase());
  const id = Number(res.lastInsertRowid);
  for (const key of tags) {
    db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = ?").run(id, key);
  }
  return id;
}

function account(db: DatabaseSync, sub: string, name: string): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO app_user (google_sub, email, display_name, is_owner, created_at, last_login_at)
         VALUES (?, ?, ?, 0, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
      )
      .run(sub, `${sub}@example.invalid`, name).lastInsertRowid,
  );
  createHouseholdOfOne(db, id, name, "2026-11-01T00:00:00Z");
  return id;
}

/** A and B share a household (B moved into A's, nothing merged); C is alone. */
function family(): { db: DatabaseSync; a: number; b: number; c: number } {
  const db = freshDb();
  const a = account(db, "a", "Anna Muster");
  const b = account(db, "b", "Bert Muster");
  const c = account(db, "c", "Clara Fremd");
  const old = householdOf(db, b);
  db.prepare("UPDATE household_member SET household_id = ?, role = 'member' WHERE user_id = ?")
    .run(householdOf(db, a), b);
  db.prepare("DELETE FROM household WHERE id = ?").run(old);
  return { db, a, b, c };
}

const card = (db: DatabaseSync, user: number, id: number, filter = {}) =>
  listOutings(db, user, { includeSnoozed: true, ...filter }).find((o) => o.id === id);

test("a visit recorded by one member counts for the other, not for a stranger", () => {
  const { db, a, b, c } = family();
  const zoo = makeOuting(db, "Zoo");
  const other = makeOuting(db, "Other");
  addVisit(db, a, { outingId: zoo, visitedOn: "2026-10-03", rating: 5 }, "device:7");

  assert.equal(card(db, b, zoo)?.visits, 1);
  assert.equal(card(db, b, zoo)?.avg_rating, 5);
  assert.equal(card(db, b, zoo)?.last_visit, "2026-10-03");
  assert.equal(card(db, c, zoo)?.visits, 0);

  // The filters and the stats count the household's visits.
  assert.deepEqual(listOutings(db, b, { unvisitedOnly: true }).map((o) => o.id), [other]);
  assert.deepEqual(listOutings(db, b, { visitedOnly: true }).map((o) => o.id), [zoo]);
  assert.deepEqual(listOutings(db, b, { order: "longest_ago" }).map((o) => o.id), [zoo]);
  assert.equal(countOutings(db, b, { visitedOnly: true }), 1);
  assert.equal(countOutings(db, c, { visitedOnly: true }), 0);
  assert.equal(countOutings(db, c, { unvisitedOnly: true }), 2);
  assert.equal(metadata(db, b).totals.visited, 1);
  assert.equal(metadata(db, c).totals.visited, 0);

  // The sheet names who recorded it — nobody for the recorder, the first name for the other.
  assert.deepEqual(
    getOuting(db, b, zoo)?.visitLog.map((v) => [v.recordedBy, v.via]),
    [["Anna", "device:7"]],
  );
  assert.deepEqual(getOuting(db, a, zoo)?.visitLog.map((v) => [v.recordedBy, v.via]), [[null, "device:7"]]);
  assert.deepEqual(getOuting(db, c, zoo)?.visitLog, []);

  // And the place becomes the other member's fallback too.
  assert.equal(findFallback(db, b, { id: other, lat: 48.47, lon: 9.23 })?.slug, "zoo");
  assert.equal(findFallback(db, c, { id: other, lat: 48.47, lon: 9.23 }), null);
});

test("a retried visit is deduplicated per member, not across the household", () => {
  const { db, a, b } = family();
  const zoo = makeOuting(db, "Zoo");
  const first = addVisit(db, a, { outingId: zoo, clientRef: "tap-1" });
  assert.equal(addVisit(db, a, { outingId: zoo, clientRef: "tap-1" }).duplicate, true);
  const second = addVisit(db, b, { outingId: zoo, clientRef: "tap-1" });
  assert.equal(second.duplicate, false);
  assert.notEqual(second.id, first.id);
});

test("a retried tap after leaving is recorded in the new household; the old visit stays put", () => {
  const { db, a, b } = family();
  const zoo = makeOuting(db, "Zoo");
  const shared = householdOf(db, a);
  const first = addVisit(db, b, { outingId: zoo, clientRef: "tap-1" });
  const mine = leave(db, b, "2026-11-02T00:00:00Z");

  const again = addVisit(db, b, { outingId: zoo, clientRef: "tap-1" });
  assert.equal(again.duplicate, false);
  assert.notEqual(again.id, first.id);
  assert.deepEqual(
    db.prepare("SELECT id, household_id FROM visit ORDER BY id").all().map((r) => ({ ...r })),
    [{ id: first.id, household_id: shared }, { id: again.id, household_id: mine }],
  );
  assert.equal(addVisit(db, b, { outingId: zoo, clientRef: "tap-1" }).duplicate, true, "a retry in the new one still folds");
});

test("a snooze by one member hides the place for both, and either can take it back", () => {
  const { db, a, b, c } = family();
  const zoo = makeOuting(db, "Zoo");
  const park = makeOuting(db, "Park");
  snooze(db, a, zoo, 60, undefined, "assist");

  assert.deepEqual(listOutings(db, b).map((o) => o.id), [park]);
  assert.equal(listOutings(db, c).length, 2);
  const seen = card(db, b, zoo);
  assert.ok(seen?.snoozed_until);
  assert.equal(seen?.snoozed_by, "Anna");
  assert.equal(seen?.snoozed_via, "assist");
  assert.equal(card(db, a, zoo)?.snoozed_by, null);

  // B snoozes it again: the household's one row now says B did it last.
  snooze(db, b, zoo, 30);
  assert.equal(card(db, a, zoo)?.snoozed_by, "Bert");
  assert.equal(card(db, a, zoo)?.snoozed_via, null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM snooze").get()?.n, 1);

  unsnooze(db, a, zoo);
  assert.equal(listOutings(db, b).length, 2);

  snooze(db, a, zoo);
  snooze(db, a, park);
  snooze(db, c, park);
  assert.equal(unsnoozeAll(db, b), 2);
  assert.equal(listOutings(db, a).length, 2);
  assert.equal(listOutings(db, c).length, 1, "a stranger's snooze is untouched");
});

test("a stranger cannot take back a household's snooze", () => {
  const { db, a, c } = family();
  const zoo = makeOuting(db, "Zoo");
  snooze(db, a, zoo);
  unsnooze(db, c, zoo);
  assert.equal(unsnoozeAll(db, c), 0);
  assert.equal(listOutings(db, a).length, 0);
});

test("lists and favourites are the household's", () => {
  const { db, a, b, c } = family();
  const zoo = makeOuting(db, "Zoo");
  const park = makeOuting(db, "Park");
  const list = createCollection(db, a, "Herbst");
  assert.equal(addToCollection(db, a, list, zoo, "assist"), true);

  assert.deepEqual(listCollections(db, b).map((l) => [l.name, l.count]), [["Herbst", 1]]);
  assert.deepEqual(listCollections(db, c), []);
  assert.deepEqual(
    collectionItems(db, b, list).map((o) => [o.id, o.recordedBy, o.via]),
    [[zoo, "Anna", "assist"]],
  );
  assert.deepEqual(collectionItems(db, c, list), []);

  // B adds to it; a stranger cannot.
  assert.equal(addToCollection(db, b, list, park), true);
  assert.equal(addToCollection(db, c, list, zoo), false);
  assert.equal(collectionItems(db, a, list).length, 2);

  // A stranger's remove writes nothing; B's removes it for A as well.
  removeFromCollection(db, c, list, zoo);
  assert.equal(collectionItems(db, a, list).length, 2);
  removeFromCollection(db, b, list, zoo);
  assert.deepEqual(collectionItems(db, a, list).map((o) => o.id), [park]);

  // One favourites list for the household: B's star lands on the list A started.
  const fav = favouritesCollection(db, a, true);
  assert.equal(favouritesCollection(db, b, true), fav);
  assert.equal(favouritesCollection(db, c, false), null);
  addToCollection(db, b, fav!, zoo);
  assert.deepEqual([...favouriteIds(db, a)], [zoo]);
  assert.deepEqual(listOutings(db, a, { favouritesOnly: true }).map((o) => o.id), [zoo]);
  assert.deepEqual(listOutings(db, c, { favouritesOnly: true }), []);
});

test("a member's private discard is gone for the household, not for a stranger", () => {
  const { db, a, b, c } = family();
  const zoo = makeOuting(db, "Zoo");
  makeOuting(db, "Park");
  db.prepare(
    `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id,
                            decided_at, decided_by)
     VALUES (?, ?, 'outing_id', ?, 'dull_for_kids', 0, 'g', '2026-11-01T00:00:00Z', 'human')`,
  ).run(a, householdOf(db, a), String(zoo));

  assert.equal(listOutings(db, b).length, 1);
  assert.equal(listOutings(db, c).length, 2);
  assert.deepEqual(listDiscarded(db, b).map((d) => [d.id, d.own]), [[zoo, true]]);
  assert.deepEqual(listDiscarded(db, c), []);

  // The operator takes it out for everybody: the stranger sees it gone, and not by their own hand.
  db.prepare("UPDATE outing SET status = 'rejected' WHERE id = ?").run(zoo);
  assert.deepEqual(listDiscarded(db, c).map((d) => [d.id, d.own]), [[zoo, false]]);
  assert.deepEqual(listDiscarded(db, b).map((d) => [d.id, d.own]), [[zoo, true]]);
});

test("„Bei Regen“ finds what the search word finds: recorded as indoors, the household's answer first", () => {
  const { db, b, c, a } = family();
  const [mill, barn, field] = ["Mill", "Barn", "Field"].map((name) => makeOuting(db, name)) as [number, number, number];
  makeOuting(db, "Nobody knows");
  const corpus = db.prepare("INSERT INTO outing_facts (outing_id, indoor) VALUES (?, ?)");
  for (const [id, indoor] of [[mill, 1], [barn, 1], [field, 0]] as const) corpus.run(id, indoor);
  const answer = db.prepare(
    `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at)
     VALUES (?, ?, ?, 'indoor', ?, '2026-11-01T00:00:00Z')`,
  );
  answer.run(a, householdOf(db, a), barn, "0");
  answer.run(a, householdOf(db, a), field, "1");

  for (const [viewer, found] of [[b, [mill, field]], [c, [mill, barn]]] as const) {
    const ids = (filter: Parameters<typeof listOutings>[2]) => listOutings(db, viewer, filter).map((o) => o.id).sort((x, y) => x - y);
    assert.deepEqual(ids({ indoor: true }), found);
    assert.deepEqual(ids({ q: "Regen" }), found, "the same rule as the search");
  }
});

test("an answer one member gave about a place is the household's answer", () => {
  const { db, a, b, c } = family();
  const meadow = makeOuting(db, "Meadow");
  db.prepare(
    `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at)
     VALUES (?, ?, ?, 'shade', '1', '2026-11-01T00:00:00Z'),
            (?, ?, ?, 'cost_adult_cents', '300', '2026-11-01T00:00:00Z')`,
  ).run(a, householdOf(db, a), meadow, a, householdOf(db, a), meadow);

  assert.deepEqual(listOutings(db, b, { cool: true }).map((o) => o.id), [meadow]);
  assert.deepEqual(listOutings(db, c, { cool: true }), []);
  assert.equal(card(db, b, meadow)?.cost_adult_cents, 300);
  assert.equal(card(db, c, meadow)?.cost_adult_cents, null);
});
