import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

/**
 * Migration 0025's two triggers keep event pictures and every other picture in separate id
 * ranges. A later migration that rebuilds `image` (this repository has done it four times) drops
 * them silently, and nothing else would notice until a place picture stopped arriving. So this
 * runs EVERY migration, not just 0025, and asks for both triggers and what they do.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

function migrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

test("after every migration, image still has both id-range triggers, and they still work", () => {
  const db = migrated();
  const triggers = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'image' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((t) => t.name);
  assert.deepEqual(triggers, ["image_event_id_high", "image_other_id_low"]);

  const now = "2026-11-25T00:00:00Z";
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        first_seen_at, last_seen_at)
     VALUES (1, 'hw_typo3', 'a', 'Eningen unter Achalm', 'T', 't', '2026-12-01', ?, ?)`,
  ).run(now, now);
  db.prepare(
    "INSERT INTO image (event_id, tier, url, source_url, rights, created_at) VALUES (1, 'web', 'u1', 'u1', 'unverified', ?)",
  ).run(now);
  db.prepare(
    "INSERT INTO image (host_key, tier, url, rights, created_at) VALUES ('gemeinde:x', 'wikimedia', 'u2', 'free', ?)",
  ).run(now);
  const ids = db.prepare("SELECT url, id FROM image ORDER BY url").all().map((r) => ({ ...r }));
  assert.deepEqual(ids, [{ url: "u1", id: 1_000_000_000 }, { url: "u2", id: 1 }]);
});
