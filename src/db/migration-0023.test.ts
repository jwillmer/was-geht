import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

/**
 * 0023 applied to a database that already holds the household's history.
 *
 * Every other test in the suite runs the migrations end to end against an empty file, which
 * never exercises the two things this one is about: what happens to rows that were written
 * before accounts existed, and what happens when 0022 has already been used to sign in.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

/** Everything up to but not including 0023 — the world as the container found it. */
function before0023(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) {
    if (f.startsWith("0023_")) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const apply0023 = (db: DatabaseSync): void => {
  const file = files.find((f) => f.startsWith("0023_"));
  assert.ok(file, "0023 is the migration under test");
  db.exec(readFileSync(join(migrationsDir, file), "utf8"));
};

test("a reminder already sent is not sent again by the change of dedupe key", () => {
  const db = before0023();
  db.prepare(
    `INSERT INTO notification_log (dedupe_key, kind, title, body, created_at, sent_at)
     VALUES ('vorgemerkt:412:2026-09-05', 'vorgemerkt', 'Termin', 'heute', ?, ?)`,
  ).run("2026-09-02T06:00:00Z", "2026-09-02T06:00:01Z");
  // A household-wide one, which never carried a user and must not gain one.
  db.prepare(
    `INSERT INTO notification_log (dedupe_key, kind, title, body, created_at)
     VALUES ('tagesueberblick:2026-09-02', 'tagesueberblick', 'Heute', 'kühl', ?)`,
  ).run("2026-09-02T06:00:00Z");

  apply0023(db);

  const rows = db
    .prepare("SELECT dedupe_key, user_id FROM notification_log ORDER BY id")
    .all() as Array<{ dedupe_key: string; user_id: number | null }>;
  assert.deepEqual(
    rows.map((r) => [r.dedupe_key, r.user_id]),
    [
      // `src/push/schedule.ts` will now claim exactly this key, so the claim collides and the
      // phone stays quiet.
      ["vorgemerkt:1:412:2026-09-05", 1],
      ["tagesueberblick:2026-09-02", null],
    ],
  );
});

test("the household row is created whenever there is no id 1, not only when nobody signed in", () => {
  const db = before0023();
  // 0022 shipped before this migration did. A first account signing in and then being deleted
  // leaves `app_user` non-empty with no id 1 — and every backfill below writes the literal 1.
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (7, '99', 'zweite@example.com', 'Zweite', 0, ?, ?)`,
  ).run("2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z");
  db.prepare(
    `INSERT INTO person (name, role, born_year, sort_order, created_at, updated_at)
     VALUES ('Paul', 'kid', 2019, 0, ?, ?)`,
  ).run("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");

  apply0023(db); // would have thrown a foreign key error before

  const household = db
    .prepare("SELECT id, google_sub, is_owner FROM app_user WHERE id = 1")
    .get() as { id: number; google_sub: string; is_owner: number };
  assert.equal(household.google_sub, "local:household");
  assert.equal(household.is_owner, 1);
  assert.equal(
    (db.prepare("SELECT user_id FROM person WHERE name = 'Paul'").get() as { user_id: number })
      .user_id,
    1,
    "the roster that predates accounts is the household's",
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("an account that already signed in keeps id 1 and the history that was written under it", () => {
  const db = before0023();
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (1, '99', 'ich@example.com', 'Ich', 1, ?, ?)`,
  ).run("2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z");

  apply0023(db);

  const rows = db.prepare("SELECT google_sub FROM app_user").all() as Array<{ google_sub: string }>;
  assert.deepEqual(
    rows.map((r) => r.google_sub),
    ["99"],
    "no sentinel is invented beside them",
  );
});
