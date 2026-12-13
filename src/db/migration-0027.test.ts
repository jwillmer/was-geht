import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DROPPED_TABLES } from "./export.ts";
import { USER_TABLES } from "../sync/tables.ts";

/**
 * 0027 applied to a database that already holds the household's visits and bookmarks.
 *
 * Additive only: the two new columns arrive NULL on every existing row (NULL is "the app on a
 * phone"), and the two new tables refuse the rows their CHECKs exist to refuse.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

function before0027(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) {
    if (f.startsWith("0027_")) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const apply0027 = (db: DatabaseSync): void => {
  const file = files.find((f) => f.startsWith("0027_"));
  assert.ok(file, "0027 is the migration under test");
  db.exec(readFileSync(join(migrationsDir, file), "utf8"));
};

const NOW = "2026-11-26T00:00:00Z";

function withHouseholdData(db: DatabaseSync): { outingId: number; eventId: number } {
  const outingId = Number(
    db.prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, created_at, updated_at)
       VALUES ('spielplatz', 'Spielplatz', 'spielplatz', 48.47, 9.23, 'u0v9xyz', 'published',
               'anchor', 20, '{}', ?, ?)`,
    ).run(NOW, NOW).lastInsertRowid,
  );
  const eventId = Number(
    db.prepare(
      `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at,
                          first_seen_at, last_seen_at)
       VALUES ('hw_typo3', 'a', 'Eningen unter Achalm', 'T', 't', '2026-12-01', ?, ?)`,
    ).run(NOW, NOW).lastInsertRowid,
  );
  db.prepare("INSERT INTO visit (user_id, outing_id, visited_on, created_at) VALUES (1, ?, '2026-11-01', ?)")
    .run(outingId, NOW);
  db.prepare("INSERT INTO event_bookmark (event_id, created_at) VALUES (?, ?)").run(eventId, NOW);
  return { outingId, eventId };
}

test("existing visits and bookmarks survive 0027 untouched, with via NULL", () => {
  const db = before0027();
  withHouseholdData(db);
  apply0027(db);
  assert.deepEqual(
    { ...(db.prepare("SELECT count(*) AS n, count(via) AS marked FROM visit").get() as object) },
    { n: 1, marked: 0 },
  );
  assert.deepEqual(
    { ...(db.prepare("SELECT count(*) AS n, count(via) AS marked FROM event_bookmark").get() as object) },
    { n: 1, marked: 0 },
  );
  assert.equal((db.prepare("SELECT count(*) AS n FROM device").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM interaction").get() as { n: number }).n, 0);
});

test("an interaction names exactly one of a place or an event, and only a known kind", () => {
  const db = before0027();
  const { outingId, eventId } = withHouseholdData(db);
  apply0027(db);
  const insert = db.prepare(
    "INSERT INTO interaction (user_id, kind, outing_id, event_id, at) VALUES (1, ?, ?, ?, ?)",
  );
  insert.run("opened", outingId, null, NOW);
  insert.run("shown", null, eventId, NOW);
  assert.throws(() => insert.run("opened", outingId, eventId, NOW), /CHECK/);
  assert.throws(() => insert.run("opened", null, null, NOW), /CHECK/);
  assert.throws(() => insert.run("clicked", outingId, null, NOW), /CHECK/);
});

test("a device's hashes are unique, and removing a device keeps its history unattributed", () => {
  const db = before0027();
  const { outingId } = withHouseholdData(db);
  apply0027(db);
  const add = db.prepare(
    "INSERT INTO device (user_id, name, token_hash, created_at) VALUES (1, 'Tablet', ?, ?)",
  );
  const id = Number(add.run("h1", NOW).lastInsertRowid);
  assert.throws(() => add.run("h1", NOW), /UNIQUE/);
  add.run(null, NOW); // unpaired devices all hold NULL, which UNIQUE allows
  add.run(null, NOW);
  db.prepare("INSERT INTO interaction (user_id, device_id, kind, outing_id, at) VALUES (1, ?, 'opened', ?, ?)")
    .run(id, outingId, NOW);
  db.prepare("DELETE FROM device WHERE id = ?").run(id);
  assert.deepEqual(
    { ...(db.prepare("SELECT count(*) AS n, count(device_id) AS attributed FROM interaction").get() as object) },
    { n: 1, attributed: 0 },
  );
});

test("devices and interactions are the family's own: never synced, never in a seed", () => {
  for (const t of ["device", "interaction"]) {
    assert.ok((USER_TABLES as readonly string[]).includes(t), `${t} must be a USER table`);
    assert.ok((DROPPED_TABLES as readonly string[]).includes(t), `${t} must not ship in a seed`);
  }
});
