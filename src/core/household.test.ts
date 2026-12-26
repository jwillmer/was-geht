import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { adoptRows, createHouseholdOfOne, householdOf } from "./household.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = "2026-11-26T00:00:00Z";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

test("the sentinel lives in a household of its own on a fresh database", () => {
  assert.equal(householdOf(freshDb(), HOUSEHOLD_USER_ID), HOUSEHOLD_USER_ID);
});

test("a household is named by the first name only, or \"Haushalt\" without one", () => {
  const db = freshDb();
  const add = db.prepare(
    `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const name = (id: number) => (db.prepare("SELECT unseal(name) AS name FROM household WHERE id = ?").get(id) as { name: string }).name;
  const full = Number(add.run("10", "a@example.org", "Anna Maria Muster", NOW, NOW).lastInsertRowid);
  const none = Number(add.run("11", "b@example.org", null, NOW, NOW).lastInsertRowid);
  assert.equal(name(createHouseholdOfOne(db, full, "  Anna Maria Muster ", NOW)), "Anna");
  assert.equal(name(createHouseholdOfOne(db, none, "   ", NOW)), "Haushalt");
});

test("a new account gets a household of one, once, named after it", () => {
  const db = freshDb();
  const id = Number(
    db.prepare(
      `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at)
       VALUES ('9', 'x@example.org', 'Anna', ?, ?)`,
    ).run(NOW, NOW).lastInsertRowid,
  );
  assert.throws(() => householdOf(db, id), /no household/);
  const home = createHouseholdOfOne(db, id, "Anna", NOW);
  assert.equal(createHouseholdOfOne(db, id, "Anna", NOW), home, "a second call changes nothing");
  assert.equal(householdOf(db, id), home);
  assert.deepEqual(
    { ...(db.prepare("SELECT unseal(name) AS name FROM household WHERE id = ?").get(home) as object) },
    { name: "Anna" },
  );
});

test("adopting moves only the visits in the from-account's current household", () => {
  const db = freshDb();
  const add = db.prepare(
    `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const owner = Number(add.run("20", "o@example.org", "Jens", NOW, NOW).lastInsertRowid);
  const other = Number(add.run("21", "x@example.org", "Xaver", NOW, NOW).lastInsertRowid);
  const home = createHouseholdOfOne(db, owner, "Jens", NOW);
  const elsewhere = createHouseholdOfOne(db, other, "Xaver", NOW);
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, field_layers, created_at, updated_at)
     VALUES (1, 'zoo', 'Zoo', 'zoo', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, '{}', ?, ?)`,
  ).run(NOW, NOW);
  const visit = db.prepare(
    "INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (?, ?, 1, ?, ?)",
  );
  visit.run(HOUSEHOLD_USER_ID, HOUSEHOLD_USER_ID, "2026-11-01", NOW);
  // The sentinel's row that lives in somebody else's household is that household's to keep.
  visit.run(HOUSEHOLD_USER_ID, elsewhere, "2026-11-02", NOW);

  assert.equal(adoptRows(db, HOUSEHOLD_USER_ID, owner, NOW).visits, 1);
  assert.deepEqual(
    db.prepare("SELECT user_id, household_id, visited_on FROM visit ORDER BY visited_on").all().map((r) => ({ ...r })),
    [
      { user_id: owner, household_id: home, visited_on: "2026-11-01" },
      { user_id: HOUSEHOLD_USER_ID, household_id: elsewhere, visited_on: "2026-11-02" },
    ],
  );
});
