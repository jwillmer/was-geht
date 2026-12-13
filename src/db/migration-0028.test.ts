import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DROPPED_TABLES } from "./export.ts";
import { USER_TABLES } from "../sync/tables.ts";

/**
 * 0028 applied to a database that already holds three accounts' data next to the sentinel's.
 *
 * Every account becomes the owner of a household of one whose id is its own, every shared row
 * lands in its writer's household, nothing is lost, and the per-household keys and the backstop
 * triggers hold from the first insert on.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

function before0028(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) {
    if (f.startsWith("0028_")) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const apply0028 = (db: DatabaseSync): void => {
  const file = files.find((f) => f.startsWith("0028_"));
  assert.ok(file, "0028 is the migration under test");
  db.exec("BEGIN");
  db.exec(readFileSync(join(migrationsDir, file), "utf8"));
  db.exec("COMMIT");
};

const NOW = "2026-11-26T00:00:00Z";
const SHARED = [
  "visit", "collection", "exclusion", "interaction", "person",
  "snooze", "event_bookmark", "user_outing_facts",
] as const;

const count = (db: DatabaseSync, table: string): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Three accounts beside the sentinel (id 1), each with a row in every shared table. */
function withThreeUsers(db: DatabaseSync): { outingId: number; eventId: number } {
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
  const addUser = db.prepare(
    `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  addUser.run("101", "a@example.org", "Anna", NOW, NOW);
  addUser.run("102", "b@example.org", "Ben Muster", NOW, NOW);
  addUser.run("103", "c@example.org", null, NOW, NOW);
  // A corpus exclusion (nobody's) that must stay without a household.
  db.prepare(
    `INSERT INTO exclusion (user_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
     VALUES (NULL, 'osm_id', 'n1', 'gone', 1, 'g0', ?, 'pipeline')`,
  ).run(NOW);
  for (const u of [1, 2, 3, 4]) {
    db.prepare("INSERT INTO visit (user_id, outing_id, visited_on, created_at) VALUES (?, ?, '2026-11-01', ?)")
      .run(u, outingId, NOW);
    db.prepare("INSERT INTO collection (user_id, name, slug, kind, created_at) VALUES (?, 'Favoriten', 'favoriten', 'favourites', ?)")
      .run(u, NOW);
    db.prepare(
      `INSERT INTO exclusion (user_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
       VALUES (?, 'outing_id', ?, 'dull_for_kids', 1, ?, ?, 'human')`,
    ).run(u, String(outingId), `g${u}`, NOW);
    db.prepare("INSERT INTO interaction (user_id, kind, outing_id, at) VALUES (?, 'opened', ?, ?)")
      .run(u, outingId, NOW);
    db.prepare("INSERT INTO person (user_id, name, role, created_at, updated_at) VALUES (?, 'Carla', 'kid', ?, ?)")
      .run(u, NOW, NOW);
    db.prepare("INSERT INTO snooze (user_id, outing_id, until, created_at) VALUES (?, ?, '2026-12-01', ?)")
      .run(u, outingId, NOW);
    db.prepare("INSERT INTO event_bookmark (user_id, event_id, created_at) VALUES (?, ?, ?)")
      .run(u, eventId, NOW);
    db.prepare(
      "INSERT INTO user_outing_facts (user_id, outing_id, field, value, answered_at) VALUES (?, ?, 'toilets', '1', ?)",
    ).run(u, outingId, NOW);
  }
  return { outingId, eventId };
}

test("every account becomes the owner of its own household, and no row is lost", () => {
  const db = before0028();
  withThreeUsers(db);
  const before = Object.fromEntries(SHARED.map((t) => [t, count(db, t)]));
  apply0028(db);

  assert.deepEqual(Object.fromEntries(SHARED.map((t) => [t, count(db, t)])), before);
  const homes = db
    .prepare(
      `SELECT u.id AS user_id, m.household_id, m.role, h.name
         FROM app_user u JOIN household_member m ON m.user_id = u.id
         JOIN household h ON h.id = m.household_id ORDER BY u.id`,
    )
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(homes, [
    { user_id: 1, household_id: 1, role: "owner", name: "Haushalt" },
    { user_id: 2, household_id: 2, role: "owner", name: "Anna" },
    { user_id: 3, household_id: 3, role: "owner", name: "Ben" },
    { user_id: 4, household_id: 4, role: "owner", name: "Haushalt" },
  ]);
  for (const t of SHARED) {
    const stray = db
      .prepare(
        `SELECT count(*) AS n FROM ${t} x
          WHERE x.user_id IS NOT NULL
            AND x.household_id IS NOT (SELECT household_id FROM household_member WHERE user_id = x.user_id)`,
      )
      .get() as { n: number };
    assert.equal(stray.n, 0, `${t}: every row sits in its writer's household`);
  }
  assert.deepEqual(
    { ...(db.prepare("SELECT count(*) AS n, count(household_id) AS homed FROM exclusion WHERE user_id IS NULL").get() as object) },
    { n: 1, homed: 0 },
    "corpus exclusions stay nobody's",
  );
});

test("keys hold per household: one favourites list, one slug, one snooze, one bookmark, one answer, one discard", () => {
  const db = before0028();
  const { outingId, eventId } = withThreeUsers(db);
  apply0028(db);
  // Ben (user 3) is put into Anna's household (2) to show the keys are the household's now.
  db.prepare("UPDATE household_member SET household_id = 2, role = 'member' WHERE user_id = 3").run();
  const tries: Array<[string, () => unknown]> = [
    ["favourites", () => db.prepare("INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (3, 2, 'F', 'f2', 'favourites', ?)").run(NOW)],
    ["slug", () => db.prepare("INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (3, 2, 'F', 'favoriten', 'list', ?)").run(NOW)],
    ["snooze", () => db.prepare("INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (3, 2, ?, '2026-12-02', ?)").run(outingId, NOW)],
    ["bookmark", () => db.prepare("INSERT INTO event_bookmark (user_id, household_id, event_id, created_at) VALUES (3, 2, ?, ?)").run(eventId, NOW)],
    ["facts", () => db.prepare("INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at) VALUES (3, 2, ?, 'toilets', '0', ?)").run(outingId, NOW)],
    ["discard", () => db.prepare(
      `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
       VALUES (3, 2, 'outing_id', ?, 'gone', 1, 'gx', ?, 'human')`,
    ).run(String(outingId), NOW)],
  ];
  for (const [what, run] of tries) assert.throws(run, /UNIQUE/, what);
  // A list under a fresh slug in the same household is fine.
  db.prepare("INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (3, 2, 'R', 'regen', 'list', ?)").run(NOW);
});

test("an insert without a household is refused on every shared table, except a corpus exclusion", () => {
  const db = before0028();
  const { outingId, eventId } = withThreeUsers(db);
  apply0028(db);
  const tries: Array<[string, () => unknown]> = [
    ["visit", () => db.prepare("INSERT INTO visit (user_id, outing_id, visited_on, created_at) VALUES (2, ?, '2026-11-02', ?)").run(outingId, NOW)],
    ["collection", () => db.prepare("INSERT INTO collection (user_id, name, slug, created_at) VALUES (2, 'x', 'x', ?)").run(NOW)],
    ["interaction", () => db.prepare("INSERT INTO interaction (user_id, kind, outing_id, at) VALUES (2, 'shown', ?, ?)").run(outingId, NOW)],
    ["person", () => db.prepare("INSERT INTO person (user_id, name, role, created_at, updated_at) VALUES (2, 'Max', 'kid', ?, ?)").run(NOW, NOW)],
    ["snooze", () => db.prepare("INSERT INTO snooze (user_id, outing_id, until, created_at) VALUES (5, ?, '2026-12-01', ?)").run(outingId, NOW)],
    ["event_bookmark", () => db.prepare("INSERT INTO event_bookmark (user_id, event_id, created_at) VALUES (2, ?, ?)").run(eventId, NOW)],
    ["user_outing_facts", () => db.prepare("INSERT INTO user_outing_facts (user_id, outing_id, field, value, answered_at) VALUES (2, ?, 'shade', '1', ?)").run(outingId, NOW)],
    ["exclusion", () => db.prepare(
      `INSERT INTO exclusion (user_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
       VALUES (2, 'osm_id', 'n9', 'gone', 1, 'g9', ?, 'human')`,
    ).run(NOW)],
  ];
  for (const [what, run] of tries) assert.throws(run, /household_id/, what);
  db.prepare(
    `INSERT INTO exclusion (user_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
     VALUES (NULL, 'osm_id', 'n2', 'gone', 1, 'g8', ?, 'pipeline')`,
  ).run(NOW);
});

test("0028 is safe on an empty database: the sentinel gets its household, nothing else appears", () => {
  const db = before0028();
  apply0028(db);
  assert.deepEqual(
    db.prepare("SELECT user_id, household_id, role FROM household_member").all().map((r) => ({ ...r })),
    [{ user_id: 1, household_id: 1, role: "owner" }],
  );
  for (const t of ["household_invite", "assist_key", ...SHARED.filter((t) => t !== "person")]) {
    assert.equal(count(db, t), 0, t);
  }
  // 0024's starter roster belongs to the sentinel, so it lands in the sentinel's household.
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM person WHERE household_id IS NOT 1").get() as { n: number }).n,
    0,
  );
});

test("households are the family's own: never synced; invites and assistant keys never in a seed", () => {
  for (const t of ["household", "household_member", "household_invite", "assist_key"]) {
    assert.ok((USER_TABLES as readonly string[]).includes(t), `${t} must be a USER table`);
  }
  for (const t of ["household_invite", "assist_key"]) {
    assert.ok((DROPPED_TABLES as readonly string[]).includes(t), `${t} must not ship in a seed`);
  }
});

test("an account with two favourites lists keeps the oldest; the other becomes a normal list", () => {
  const db = before0028();
  withThreeUsers(db);
  // Anna (2) already has 'favoriten' from the fixture; a later second one used to abort 0028.
  const second = Number(
    db.prepare(
      "INSERT INTO collection (user_id, name, slug, kind, created_at) VALUES (2, 'Favoriten', 'favoriten-2', 'favourites', '2026-11-27T00:00:00Z')",
    ).run().lastInsertRowid,
  );
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) SELECT ?, id, ? FROM outing").run(second, NOW);
  apply0028(db);

  const anna = db
    .prepare("SELECT id, name, slug, kind FROM collection WHERE household_id = 2 ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(anna.map((r) => r["kind"]), ["favourites", "list"]);
  assert.deepEqual(anna[1], { id: second, name: "Favoriten", slug: "favoriten-2", kind: "list" });
  assert.equal(count(db, "collection_item"), 1, "the demoted list keeps its places");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM collection WHERE kind = 'favourites'").get() as { n: number }).n,
    4,
    "one favourites list per household",
  );
});

test("a household that still holds visits cannot be deleted: visits are never taken along", () => {
  const db = before0028();
  withThreeUsers(db);
  apply0028(db);
  assert.throws(() => db.prepare("DELETE FROM household WHERE id = 2").run(), /FOREIGN KEY/);
  assert.equal(count(db, "visit"), 4);
  db.prepare("DELETE FROM visit WHERE household_id = 2").run();
  db.prepare("DELETE FROM household WHERE id = 2").run();
  assert.equal(count(db, "collection"), 3, "the rest still goes with it");
});
