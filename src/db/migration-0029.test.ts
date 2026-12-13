import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

/**
 * 0029 gives a list entry the account that added it. Existing entries keep NULL (nobody is
 * guessed), a new one names its writer, and removing that account keeps the entry unattributed.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

function before0029(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) {
    if (f.startsWith("0029_")) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const apply0029 = (db: DatabaseSync): void => {
  const file = files.find((f) => f.startsWith("0029_"));
  assert.ok(file, "0029 is the migration under test");
  db.exec("BEGIN");
  db.exec(readFileSync(join(migrationsDir, file), "utf8"));
  db.exec("COMMIT");
};

const NOW = "2026-11-26T00:00:00Z";

test("an existing list entry stays unattributed, a new one names its writer until the account goes", () => {
  const db = before0029();
  const outing = Number(
    db.prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, created_at, updated_at)
       VALUES ('zoo', 'Zoo', 'zoo', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, '{}', ?, ?)`,
    ).run(NOW, NOW).lastInsertRowid,
  );
  const account = db.prepare(
    `INSERT INTO app_user (google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, 0, ?, ?)`,
  );
  const anna = Number(account.run("a", "a@example.invalid", "Anna", NOW, NOW).lastInsertRowid);
  const ben = Number(account.run("b", "b@example.invalid", "Ben", NOW, NOW).lastInsertRowid);
  db.prepare("INSERT INTO household (id, name, created_at, created_by) VALUES (?, 'Anna', ?, ?)").run(anna, NOW, anna);
  const member = db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (?, ?, ?, ?)");
  member.run(anna, anna, "owner", NOW);
  member.run(ben, anna, "member", NOW);
  const list = Number(
    db.prepare(
      "INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ?, 'Herbst', 'herbst', 'list', ?)",
    ).run(anna, anna, NOW).lastInsertRowid,
  );
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, ?, ?)").run(list, outing, NOW);

  apply0029(db);

  const addedBy = () =>
    (db.prepare("SELECT added_by FROM collection_item").all() as Array<{ added_by: number | null }>).map((r) => r.added_by);
  assert.deepEqual(addedBy(), [null], "no backfill");

  db.prepare("DELETE FROM collection_item").run();
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at, added_by) VALUES (?, ?, ?, ?)")
    .run(list, outing, NOW, ben);
  assert.deepEqual(addedBy(), [ben]);

  // Ben's account goes; the household's entry stays, unattributed.
  db.prepare("DELETE FROM app_user WHERE id = ?").run(ben);
  assert.deepEqual(addedBy(), [null]);
});
