import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

/**
 * 0024 applied to a database where somebody has already signed in.
 *
 * The end-to-end runs never reach this case: on an empty file the only account is the
 * sentinel, and migration 0006 has already given it four people, so 0024 correctly does
 * nothing and proves nothing. The account this is for is the one that was created by a real
 * Google sign-in after adoption was dropped and before `seedRoster` existed.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

/** Everything up to but not including 0024 — the world as the container found it. */
function before0024(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) {
    if (f.startsWith("0024_")) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const apply0024 = (db: DatabaseSync): void => {
  const file = files.find((f) => f.startsWith("0024_"));
  assert.ok(file, "0024 is the migration under test");
  db.exec(readFileSync(join(migrationsDir, file), "utf8"));
};

const addAccount = (db: DatabaseSync, sub: string): number => {
  const info = db
    .prepare(
      `INSERT INTO app_user (google_sub, email, display_name, is_owner, created_at,
                             last_login_at)
       VALUES (?, ?, 'Jan', 0, '2026-09-03T00:00:00Z', '2026-09-03T00:00:00Z')`,
    )
    .run(sub, `${sub}@example.com`);
  return Number(info.lastInsertRowid);
};

const names = (db: DatabaseSync, userId: number): string[] =>
  (db.prepare("SELECT name FROM person WHERE user_id = ? ORDER BY sort_order").all(userId) as {
    name: string;
  }[]).map((r) => r.name);

test("an account left with nobody in it is given the household, once", () => {
  const db = before0024();
  const jan = addAccount(db, "11223344");
  assert.deepEqual(names(db, jan), [], "the state the bug left behind");

  apply0024(db);

  assert.deepEqual(names(db, jan), ["Erwachsene", "Emma", "Ben", "Paul"]);
  const rows = db
    .prepare("SELECT born_year, guest, likes, role FROM person WHERE user_id = ? ORDER BY sort_order")
    .all(jan) as Array<{ born_year: number | null; guest: number; likes: string; role: string }>;
  assert.deepEqual(rows.map((r) => r.born_year), [null, 2024, 2022, 2019], "years, not ages");
  assert.deepEqual(rows.map((r) => r.role), ["adult", "kid", "kid", "kid"]);
  assert.ok(rows.every((r) => r.guest === 0 && r.likes === "[]"), "household, no wishes yet");

  // Running it twice is what a re-applied migration would do. It must not double the family.
  apply0024(db);
  assert.equal(names(db, jan).length, 4);
  db.close();
});

test("a roster somebody has edited is left exactly as it is", () => {
  const db = before0024();
  const jan = addAccount(db, "11223344");
  db.prepare(
    `INSERT INTO person (user_id, name, role, born_year, guest, likes, note, sort_order,
                         created_at, updated_at)
     VALUES (?, 'Oma', 'adult', NULL, 1, '[]', NULL, 0, '2026-09-03T00:00:00Z',
             '2026-09-03T00:00:00Z')`,
  ).run(jan);

  apply0024(db);

  assert.deepEqual(names(db, jan), ["Oma"], "one guest is not an empty roster");
  db.close();
});

test("the sentinel keeps the roster migration 0006 gave it, and gains no second one", () => {
  const db = before0024();
  const before = names(db, 1);
  assert.deepEqual(before, ["Erwachsene", "Emma", "Ben", "Paul"]);

  apply0024(db);

  assert.deepEqual(names(db, 1), before, "already had people, so nothing was added");
  db.close();
});

test("two empty accounts each get their own copy, sharing no row", () => {
  const db = before0024();
  const jan = addAccount(db, "11223344");
  const test2 = addAccount(db, "55667788");

  apply0024(db);

  const ids = (u: number) =>
    (db.prepare("SELECT id FROM person WHERE user_id = ?").all(u) as { id: number }[])
      .map((r) => r.id);
  assert.equal(ids(jan).length, 4);
  assert.equal(ids(test2).length, 4);
  const mine = new Set(ids(jan));
  assert.ok(ids(test2).every((id) => !mine.has(id)), "separate rows, not a shared roster");
  db.close();
});
