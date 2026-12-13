import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

/**
 * 0030: a visit's `client_ref` is unique per household and writer, not per writer, so a member
 * who left can record again in the new household with a ref their old one still holds.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
const NOW = "2026-11-26T00:00:00Z";

function migrated(upTo: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) {
    if (f > upTo) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

test("the same writer's ref is allowed once per household, and existing visits are kept", () => {
  const db = migrated("0029_~");
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, field_layers, created_at, updated_at)
     VALUES (1, 'zoo', 'Zoo', 'zoo', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, '{}', ?, ?)`,
  ).run(NOW, NOW);
  db.prepare("INSERT INTO household (id, name, created_at) VALUES (2, 'B', ?)").run(NOW);
  const visit = db.prepare(
    "INSERT INTO visit (user_id, household_id, outing_id, visited_on, client_ref, created_at) VALUES (1, ?, 1, '2026-11-01', 'tap-1', ?)",
  );
  visit.run(1, NOW);
  assert.throws(() => visit.run(2, NOW), /UNIQUE/, "before 0030 the ref is the writer's alone");

  const file = files.find((f) => f.startsWith("0030_"));
  assert.ok(file, "0030 is the migration under test");
  db.exec(readFileSync(join(migrationsDir, file), "utf8"));

  visit.run(2, NOW);
  assert.throws(() => visit.run(2, NOW), /UNIQUE/, "within one household it is still unique");
  assert.equal((db.prepare("SELECT count(*) AS n FROM visit").get() as { n: number }).n, 2);
});
