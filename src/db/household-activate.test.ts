import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "./index.ts";
import { installSeal } from "./seal.ts";
import { assistScope, createHouseholdOfOne, householdOf, members } from "../core/household.ts";
import { activate } from "./household-activate.ts";

/**
 * The one-off script that puts the family's two accounts into one household. It runs once,
 * against the only copy of the family's history, so what matters is: a dry run changes nothing,
 * the real run does what the dry run said, a second run is harmless, and nothing it prints
 * carries an e-mail address, a name or (outside stdout in key mode) the key.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const NOW = "2026-11-26T10:00:00.000Z";
const HH = "(SELECT household_id FROM household_member WHERE user_id = ?)";

function migrated(db: DatabaseSync): DatabaseSync {
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  for (let id = 1; id <= 4; id++) {
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                           discovery, drive_minutes, municipality, field_layers, created_at, updated_at)
       VALUES (?, ?, ?, ?, 's', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, 'Eningen', '{}',
               '2026-01-01', '2026-01-01')`,
    ).run(id, `outing-${id}`, `Ort ${id}`, `ort ${id}`);
  }
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, family_verdict, first_seen_at, last_seen_at)
     VALUES (1, 'jsonld', 'e1', 'Eningen', 'Fest', 'fest', '2026-12-01T17:00:00', 1, 'kids keyword',
             '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  ).run();
  return db;
}

function user(db: DatabaseSync, name: string): number {
  const id = Number(
    db.prepare(
      `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(`sub-${name}`, `${name.toLowerCase()}@example.org`, `${name} Muster`, NOW, NOW).lastInsertRowid,
  );
  createHouseholdOfOne(db, id, `${name} Muster`, NOW);
  return id;
}

const ins = (db: DatabaseSync, sql: string, ...args: Array<number | string>): number =>
  Number(db.prepare(sql).run(...args).lastInsertRowid);

/** Owner Jens and member Anna, each with some of everything; the sentinel holds a visit and a favourite. */
function family(db: DatabaseSync): { jens: number; anna: number } {
  const jens = user(db, "Jens");
  const anna = user(db, "Anna");
  for (const [u, outing] of [[jens, 1], [anna, 2]] as const) {
    ins(db, `INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (?, ${HH}, ?, '2026-10-01', ?)`, u, u, outing, NOW);
    ins(db, `INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (?, ${HH}, ?, '2027-01-01', ?)`, u, u, outing, NOW);
    ins(db, `INSERT INTO interaction (user_id, household_id, kind, outing_id, at) VALUES (?, ${HH}, 'opened', ?, ?)`, u, u, outing, NOW);
    ins(db, `INSERT INTO person (user_id, household_id, name, role, created_at, updated_at) VALUES (?, ${HH}, ?, 'kid', ?, ?)`, u, u, `Kind ${u}`, NOW, NOW);
  }
  const list = ins(db, `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ${HH}, 'Sommer', 'sommer', 'list', ?)`, anna, anna, NOW);
  ins(db, "INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, 3, ?)", list, NOW);
  ins(db, `INSERT INTO event_bookmark (user_id, household_id, event_id, created_at) VALUES (?, ${HH}, 1, ?)`, anna, anna, NOW);
  ins(
    db,
    `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
     VALUES (?, ${HH}, 'outing_id', '4', 'dull_for_kids', 0, 'g', ?, 'human')`,
    anna, anna, NOW,
  );
  ins(db, `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at) VALUES (?, ${HH}, 1, 'stroller', 'yes', ?)`, anna, anna, NOW);

  const S = HOUSEHOLD_USER_ID;
  ins(db, `INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (?, ${HH}, 3, '2026-09-01', ?)`, S, S, NOW);
  const fav = ins(db, `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ${HH}, 'Favoriten', 'favoriten', 'favourites', ?)`, S, S, NOW);
  ins(db, "INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, 4, ?)", fav, NOW);
  return { jens, anna };
}

type Run = { code: number; out: string; err: string };
function run(db: DatabaseSync, ...argv: Array<string | number>): Run {
  let out = "";
  let err = "";
  const code = activate(argv.map(String), { db, now: NOW, out: (s) => (out += s), err: (s) => (err += s) });
  return { code, out, err };
}

/** Every row of every table, so "changes nothing" means nothing. */
function snapshot(db: DatabaseSync): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  // Sorted in JS: some tables are WITHOUT ROWID, so there is no one column to order by.
  return JSON.stringify(
    tables.map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}"`).all().map((r) => JSON.stringify(r)).sort()]),
  );
}

const noPersonalData = (r: Run): void => {
  for (const text of [r.out, r.err]) {
    assert.doesNotMatch(text, /@|example\.org|Jens|Anna|Muster|Kind /, "no e-mail or name in any output");
  }
};

test("a dry run reports counts and changes nothing, down to the file's bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "wasgeht-activate-"));
  try {
    const path = join(dir, "t.db");
    const db = migrated(new DatabaseSync(path));
    const { jens, anna } = family(db);
    db.close();
    const bytes = readFileSync(path);

    const again = new DatabaseSync(path);
    installSeal(again);
    again.exec("PRAGMA foreign_keys = ON");
    const before = snapshot(again);
    const r = run(again, "--owner-id", jens, "--member-id", anna, "--adopt-from-id", HOUSEHOLD_USER_ID);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /dry run/i);
    for (const table of ["visits", "lists", "list items", "snoozes", "bookmarks", "roster", "discards", "answers", "interactions"]) {
      assert.match(r.out, new RegExp(`^${table}\\b`, "m"), `a line for ${table}`);
    }
    assert.equal(snapshot(again), before);
    again.close();
    assert.deepEqual(readFileSync(path), bytes, "file unchanged");
    noPersonalData(r);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply merges the member's household into the owner's, as the dry run predicted", () => {
  const db = migrated(new DatabaseSync(":memory:"));
  const { jens, anna } = family(db);
  const ownerHousehold = householdOf(db, jens);

  const dry = run(db, "--owner-id", jens, "--member-id", anna);
  const applied = run(db, "--owner-id", jens, "--member-id", anna, "--apply");
  assert.equal(applied.code, 0, applied.err);
  noPersonalData(applied);

  assert.equal(householdOf(db, anna), ownerHousehold);
  assert.deepEqual(
    members(db, ownerHousehold).map((m) => [m.userId, m.role]),
    [[jens, "owner"], [anna, "member"]],
  );
  const count = (sql: string): number => (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(ownerHousehold) as { n: number }).n;
  assert.equal(count("visit WHERE household_id = ?"), 2);
  assert.equal(count("snooze WHERE household_id = ?"), 2);
  assert.equal(count("interaction WHERE household_id = ?"), 2);
  assert.equal(count("person WHERE household_id = ?"), 2);
  assert.equal(count("event_bookmark WHERE household_id = ?"), 1);

  const after = (r: Run): string[] => r.out.split("\n").filter((l) => /^(visits|lists|list items|snoozes|bookmarks|roster|discards|answers|interactions)\b/.test(l)).map((l) => l.trim().split(/\s+/).at(-1)!);
  assert.deepEqual(after(applied), after(dry), "the dry run's 'after' column is what apply produced");
  assert.equal(after(applied)[0], "2");
});

test("--adopt-from-id moves the sentinel's visit and favourite to the owner's household", () => {
  const db = migrated(new DatabaseSync(":memory:"));
  const { jens, anna } = family(db);
  const r = run(db, "--owner-id", jens, "--member-id", anna, "--adopt-from-id", HOUSEHOLD_USER_ID, "--apply");
  assert.equal(r.code, 0, r.err);
  const home = householdOf(db, jens);
  assert.equal((db.prepare("SELECT count(*) AS n FROM visit WHERE household_id = ? AND outing_id = 3 AND user_id = ?").get(home, jens) as { n: number }).n, 1);
  assert.equal(
    (db.prepare(
      `SELECT count(*) AS n FROM collection_item ci JOIN collection c ON c.id = ci.collection_id
        WHERE c.household_id = ? AND c.kind = 'favourites' AND ci.outing_id = 4`,
    ).get(home) as { n: number }).n,
    1,
  );
  assert.notEqual(householdOf(db, HOUSEHOLD_USER_ID), home, "the sentinel keeps its own household");
  assert.match(r.out, /adopt.*visits 1.*favourites 1/i);
  noPersonalData(r);
});

test("a second run is a no-op that says so", () => {
  const db = migrated(new DatabaseSync(":memory:"));
  const { jens, anna } = family(db);
  assert.equal(run(db, "--owner-id", jens, "--member-id", anna, "--adopt-from-id", HOUSEHOLD_USER_ID, "--apply").code, 0);
  const before = snapshot(db);
  const r = run(db, "--owner-id", jens, "--member-id", anna, "--adopt-from-id", HOUSEHOLD_USER_ID, "--apply");
  assert.equal(r.code, 0);
  assert.match(r.out + r.err, /already in one household/);
  assert.equal(snapshot(db), before);
});

test("refuses an unknown id and a household of two, with exit 2 and no change", () => {
  const db = migrated(new DatabaseSync(":memory:"));
  const { jens, anna } = family(db);
  const before = snapshot(db);

  const unknown = run(db, "--owner-id", jens, "--member-id", 999, "--apply");
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /999/);
  assert.doesNotMatch(unknown.err, /\n\s+at /, "no stack trace");

  assert.equal(run(db, "--owner-id", jens, "--member-id", anna, "--apply").code, 0);
  const third = user(db, "Lena");
  const crowded = run(db, "--owner-id", third, "--member-id", anna, "--apply");
  assert.equal(crowded.code, 2);
  assert.match(crowded.err, /household of 2/);
  noPersonalData(crowded);
  assert.notEqual(snapshot(db), before); // the one merge above, nothing from the refusals
  assert.equal(householdOf(db, third) !== householdOf(db, anna), true);

  assert.equal(run(db, "--owner-id", jens).code, 2, "missing argument");
});

test("key mode: stdout is exactly the key, refused twice, --replace revokes the old one", () => {
  const db = migrated(new DatabaseSync(":memory:"));
  const { jens, anna } = family(db);
  run(db, "--owner-id", jens, "--member-id", anna, "--apply");

  const dry = run(db, "--assist-key-for-id", anna, "--name", "Sprachassistent");
  assert.equal(dry.code, 0);
  assert.equal(dry.out, "");
  assert.match(dry.err, /would create/);
  assert.equal((db.prepare("SELECT count(*) AS n FROM assist_key").get() as { n: number }).n, 0);

  const first = run(db, "--assist-key-for-id", anna, "--name", "Sprachassistent", "--apply");
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /^[A-Za-z0-9_-]{40,}\n$/);
  const key = first.out.trim();
  assert.equal(first.err.includes(key), false, "the key never on stderr");
  assert.deepEqual(assistScope(db, key, NOW), { userId: anna, householdId: householdOf(db, jens) });
  noPersonalData(first);

  const twice = run(db, "--assist-key-for-id", anna, "--name", "Sprachassistent", "--apply");
  assert.equal(twice.code, 2);
  assert.equal(twice.out, "");

  const replaced = run(db, "--assist-key-for-id", anna, "--name", "Sprachassistent", "--apply", "--replace");
  assert.equal(replaced.code, 0, replaced.err);
  const second = replaced.out.trim();
  assert.notEqual(second, key);
  assert.equal(assistScope(db, key, NOW), null, "old key revoked");
  assert.notEqual(assistScope(db, second, NOW), null);
});
