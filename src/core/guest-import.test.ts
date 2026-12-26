import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { GuestImportError, importGuest } from "./guest-import.ts";
import { GUEST_IMPORT_MAX_ROWS } from "./guest-types.ts";
import { createHouseholdOfOne, householdOf } from "./household.ts";
import { installSeal } from "../db/seal.ts";

const migrationsDir = joinPath(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = "2026-11-26T10:00:00.000Z";
const later = (days: number): string => new Date(Date.parse(NOW) + days * 86_400_000).toISOString();

/** Outings 1–6 published, 7 a candidate; events 1–6 live, 7 over. */
function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(joinPath(migrationsDir, f), "utf8"));
  }
  for (let id = 1; id <= 7; id++) {
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                           discovery, drive_minutes, municipality, field_layers, created_at, updated_at)
       VALUES (?, ?, ?, ?, 's', 48.47, 9.23, 'u0v9xyz', ?, 'anchor', 20, 'Eningen', '{}',
               '2026-01-01', '2026-01-01')`,
    ).run(id, `outing-${id}`, `Ort ${id}`, `ort ${id}`, id === 7 ? "candidate" : "published");
    db.prepare(
      `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                          family_ok, family_verdict, first_seen_at, last_seen_at)
       VALUES (?, 'jsonld', ?, 'Eningen', 'Fest', 'fest', ?, 1, 'kids keyword',
               '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
    ).run(id, `e${id}`, id === 7 ? "2026-10-01T17:00:00" : "2026-12-01T17:00:00");
  }
  return db;
}

function user(db: DatabaseSync, name: string): number {
  const id = Number(
    db.prepare(
      `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(`sub-${name}-${Math.random()}`, `${name}@example.org`, name, NOW, NOW).lastInsertRowid,
  );
  createHouseholdOfOne(db, id, name, NOW);
  return id;
}

const n = (db: DatabaseSync, sql: string, ...args: Array<number | string>): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...args) as { n: number }).n;

/** A store with one of everything. */
function store(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    importId: "11111111-2222-3333-4444-555555555555",
    favourites: [1, 2],
    lists: [{ id: -1, name: "Wald", items: [3, 4] }],
    visits: [{ clientRef: "g-1", outingId: 1, visitedOn: "2026-10-03", rating: 4, note: "schön", weather: "sonnig", kidsAges: [2, 4, 7] }],
    snoozes: [{ outingId: 5, until: later(10) }],
    discards: [{ outingId: 6, reason: "too_far" }],
    people: [{ name: "Emma", role: "kid", bornYear: 2024 }],
    facts: [{ outingId: 1, fact: "stroller_ok", value: true, answeredAt: "2026-11-20T00:00:00.000Z" }],
    bookmarks: [1],
    recent: [{ outingId: 2, at: "2026-11-25T08:00:00.000Z" }, { eventId: 2, at: "2026-11-25T09:00:00.000Z" }],
    ...over,
  };
}

test("a first import lands every kind of row in the account's household", () => {
  const db = freshDb();
  const me = user(db, "Jens Willmer");
  const hh = householdOf(db, me);
  const r = importGuest(db, { userId: me, payload: store(), now: NOW });

  assert.equal(r.householdId, hh);
  assert.deepEqual(r.imported, {
    favourites: 2, lists: 1, listItems: 2, visits: 1, snoozes: 1, discards: 1, people: 1, facts: 1, bookmarks: 1, recent: 2,
  });
  const fav = db.prepare("SELECT id FROM collection WHERE household_id = ? AND kind = 'favourites'").get(hh) as { id: number };
  assert.equal(n(db, "collection_item WHERE collection_id = ? AND via = 'guest-import' AND added_by = ?", fav.id, me), 2);
  assert.equal(n(db, "collection c JOIN collection_item ci ON ci.collection_id = c.id WHERE c.household_id = ? AND c.slug = seal_same('wald')", hh), 2);
  const v = db.prepare("SELECT *, unseal(kids_ages) AS ages FROM visit WHERE household_id = ?").get(hh) as Record<string, unknown>;
  assert.equal(v["user_id"], me);
  assert.equal(v["client_ref"], "g-1");
  assert.equal(v["rating"], 4);
  assert.equal(v["ages"], "[2,4,7]");
  assert.equal(v["via"], "guest-import");
  assert.equal(n(db, "snooze WHERE household_id = ? AND outing_id = 5 AND via = 'guest-import'", hh), 1);
  assert.equal(n(db, "exclusion WHERE household_id = ? AND key_kind = 'outing_id' AND key = '6'", hh), 1);
  assert.equal(n(db, "person WHERE household_id = ? AND unseal(name) = 'Emma' AND user_id = ?", hh, me), 1);
  assert.deepEqual(
    { ...(db.prepare("SELECT value, answered_at FROM user_outing_facts WHERE household_id = ? AND field = 'stroller_ok'").get(hh) as object) },
    { value: "1", answered_at: "2026-11-20T00:00:00.000Z" },
  );
  assert.equal(n(db, "event_bookmark WHERE household_id = ? AND event_id = 1", hh), 1);
  assert.equal(n(db, "interaction WHERE household_id = ? AND kind = 'opened'", hh), 2);
  // The scratch household is gone; only the account's own remains.
  assert.equal(n(db, "household WHERE unseal(name) = 'guest-import'"), 0);
  assert.equal(n(db, "guest_import WHERE user_id = ? AND household_id = ?", me, hh), 1);
});

test("a replay returns the stored result and writes nothing", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const first = importGuest(db, { userId: me, payload: store(), now: NOW });
  const counts = () => ["visit", "collection_item", "snooze", "exclusion", "person", "user_outing_facts", "event_bookmark", "interaction", "household"]
    .map((t) => n(db, t));
  const before = counts();
  const again = importGuest(db, { userId: me, payload: store({ visits: [{ clientRef: "other", outingId: 2, visitedOn: "2026-10-04" }] }), now: later(1) });
  assert.deepEqual(again, first);
  assert.deepEqual(counts(), before);

  // The same id from another account is that account's own import.
  const other = user(db, "Anna");
  const theirs = importGuest(db, { userId: other, payload: store(), now: NOW });
  assert.equal(theirs.householdId, householdOf(db, other));
  assert.equal(n(db, "visit WHERE household_id = ?", householdOf(db, other)), 1);
});

test("a store that grew after an import whose answer was lost brings what is new, and nothing twice", () => {
  const db = freshDb();
  const me = user(db, "Jens Willmer");
  const hh = householdOf(db, me);
  // A list of the account's own, so the guest's is renamed on its way in.
  db.prepare("INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ?, 'Wald', seal_same('wald'), 'list', ?)").run(me, hh, later(-1));
  importGuest(db, { userId: me, payload: store(), now: NOW });
  const old = store();
  const grown = store({
    importId: `${old["importId"]}.2`,
    favourites: [...(old["favourites"] as number[]), 4],
    // Given another name since.
    lists: [{ id: -1, name: "Waldtage", items: [3, 4, 5] }, { id: -3, name: "See", items: [5] }],
    visits: [...(old["visits"] as object[]), { clientRef: "g-2", outingId: 2, visitedOn: "2026-10-10" }],
  });
  const r = importGuest(db, { userId: me, payload: grown, now: later(1) });

  assert.equal(r.imported.visits, 1);
  assert.equal(r.skipped.duplicateVisits, 1);
  assert.equal(n(db, "visit WHERE household_id = ?", hh), 2);
  assert.equal(n(db, "person WHERE household_id = ? AND unseal(name) = 'Emma'", hh), 1);
  const lists = db.prepare(
    `SELECT unseal(c.name) AS name, count(ci.outing_id) AS places FROM collection c LEFT JOIN collection_item ci ON ci.collection_id = c.id
      WHERE c.household_id = ? AND c.kind = 'list' GROUP BY c.id ORDER BY c.id`,
  ).all(hh) as Array<{ name: string; places: number }>;
  assert.deepEqual(lists.map((l) => ({ ...l })), [{ name: "Wald", places: 0 }, { name: "Wald (Jens)", places: 3 }, { name: "See", places: 1 }]);

  // Another browser's store is no continuation: its "See" is a list of its own.
  importGuest(db, { userId: me, payload: store({ importId: "another", lists: [{ id: -3, name: "See", items: [1] }] }), now: later(2) });
  assert.equal(n(db, "collection WHERE household_id = ? AND unseal(name) LIKE 'See%'", hh), 2);
});

test("merging into an existing household follows the join rules", () => {
  const db = freshDb();
  const me = user(db, "Jens Willmer");
  const hh = householdOf(db, me);
  const fav = Number(db.prepare("INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ?, 'Favoriten', seal_same('favoriten'), 'favourites', ?)")
    .run(me, hh, NOW).lastInsertRowid);
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, 1, ?)").run(fav, NOW);
  db.prepare("INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ?, 'Wald', seal_same('wald'), 'list', ?)").run(me, hh, NOW);
  db.prepare("INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (?, ?, 5, ?, ?)").run(me, hh, later(30), NOW);
  db.prepare("INSERT INTO snooze (user_id, household_id, outing_id, until, created_at) VALUES (?, ?, 4, ?, ?)").run(me, hh, later(2), NOW);
  db.prepare("INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at) VALUES (?, ?, 1, 'stroller_ok', '0', '2026-11-01T00:00:00.000Z')").run(me, hh);
  db.prepare("INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at) VALUES (?, ?, 1, 'toilets', '1', '2026-11-25T00:00:00.000Z')").run(me, hh);
  db.prepare(`INSERT INTO person (user_id, household_id, name, role, sort_order, created_at, updated_at) VALUES (?, ?, 'Paul', 'kid', 1, ?, ?)`).run(me, hh, NOW, NOW);

  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({
      favourites: [1, 2],
      snoozes: [{ outingId: 5, until: later(10) }, { outingId: 4, until: later(20) }],
      facts: [
        { outingId: 1, fact: "stroller_ok", value: 1, answeredAt: "2026-11-20T00:00:00.000Z" },
        { outingId: 1, fact: "toilets", value: 0, answeredAt: "2026-11-10T00:00:00.000Z" },
      ],
      people: [{ name: "paul", role: "kid" }, { name: "Paul", role: "adult" }],
    }),
  });

  // Favourites folded into the one list the household had.
  assert.equal(n(db, "collection WHERE household_id = ? AND kind = 'favourites'", hh), 1);
  assert.deepEqual(
    (db.prepare("SELECT outing_id FROM collection_item WHERE collection_id = ? ORDER BY outing_id").all(fav) as Array<{ outing_id: number }>).map((x) => x.outing_id),
    [1, 2],
  );
  // The guest's "Wald" clashes with the household's, so it is renamed after the account.
  const lists = db.prepare("SELECT unseal(name) AS name, unseal(slug) AS slug FROM collection WHERE household_id = ? AND kind = 'list' ORDER BY id").all(hh) as Array<{ name: string; slug: string }>;
  assert.deepEqual(lists.map((l) => ({ ...l })), [{ name: "Wald", slug: "wald" }, { name: "Wald (Jens)", slug: "wald-jens" }]);
  // The later snooze wins either way.
  const until = (o: number) => (db.prepare("SELECT until FROM snooze WHERE household_id = ? AND outing_id = ?").get(hh, o) as { until: string }).until;
  assert.equal(until(5), later(30));
  assert.equal(until(4), later(20));
  // The newer answer wins either way.
  const fact = (f: string) => (db.prepare("SELECT value FROM user_outing_facts WHERE household_id = ? AND field = ?").get(hh, f) as { value: string }).value;
  assert.equal(fact("stroller_ok"), "1");
  assert.equal(fact("toilets"), "1");
  // The roster keeps one Paul the kid, and gains Paul the adult.
  assert.equal(n(db, "person WHERE household_id = ? AND role = 'kid' AND lower(unseal(name)) = 'paul'", hh), 1);
  assert.equal(n(db, "person WHERE household_id = ? AND role = 'adult' AND unseal(name) = 'Paul'", hh), 1);
  assert.equal(r.skipped.duplicatePeople, 1);
  assert.equal(n(db, "household WHERE unseal(name) = 'guest-import'"), 0);
});

test("a visit whose clientRef the household already has is skipped, as is a repeat in the payload", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const hh = householdOf(db, me);
  db.prepare("INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at, client_ref) VALUES (?, ?, 1, '2026-10-03', ?, 'g-1')").run(me, hh, NOW);
  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({
      visits: [
        { clientRef: "g-1", outingId: 1, visitedOn: "2026-10-03" },
        { clientRef: "g-2", outingId: 2, visitedOn: "2026-10-04" },
        { clientRef: "g-2", outingId: 2, visitedOn: "2026-10-04" },
      ],
    }),
  });
  assert.equal(r.imported.visits, 1);
  assert.equal(r.skipped.duplicateVisits, 2);
  assert.equal(n(db, "visit WHERE household_id = ?", hh), 2);
});

test("a visit is taken over by the rule the visit route uses", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const hh = householdOf(db, me);
  const visit = (clientRef: string, over: Record<string, unknown>) => ({ clientRef, outingId: 1, visitedOn: "2026-10-03", ...over });
  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({
      visits: [
        // A child in the roster without a birth year.
        visit("no-year", { kidsAges: [null, 4] }),
        visit("many", { kidsAges: Array.from({ length: 21 }, () => 5) }),
        visit("long-note", { note: "x".repeat(5_001) }),
        visit("word", { kidsAges: ["vier"] }),
        visit("stars", { rating: 6 }),
        visit("number-note", { note: 12 }),
      ],
    }),
  });
  assert.equal(r.imported.visits, 2);
  assert.equal(r.skipped.invalid.visits, 4);
  assert.deepEqual(
    (db.prepare("SELECT client_ref, unseal(kids_ages) AS kids_ages FROM visit WHERE household_id = ? ORDER BY id").all(hh) as Array<Record<string, unknown>>)
      .map((v) => [v["client_ref"], JSON.parse(v["kids_ages"] as string).length]),
    [["no-year", 2], ["many", 21]],
  );
});

test("unknown, unpublished and malformed ids are skipped and counted per kind", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({
      favourites: [1, 7, 999, "x"],
      lists: [{ id: -1, name: "Wald", items: [3, 7] }, { id: -2, name: "  ", items: [] }],
      visits: [{ clientRef: "g-1", outingId: 7, visitedOn: "2026-10-03" }, { clientRef: "g-2", outingId: 1, visitedOn: "2026-02-30" }],
      snoozes: [{ outingId: 999, until: later(5) }],
      discards: [{ outingId: 7, reason: "too_far" }, { outingId: 1, reason: "boring" }],
      people: [{ name: "", role: "kid" }],
      facts: [{ outingId: 7, fact: "toilets", value: 1 }, { outingId: 1, fact: "status", value: "published" }, { outingId: 1, fact: "age_min", value: -3 }],
      bookmarks: [7, 999],
      recent: [{ outingId: 7, at: NOW }, { eventId: 999, at: NOW }, { outingId: 1, eventId: 1, at: NOW }],
    }),
  });
  assert.deepEqual(r.skipped.unknown, {
    favourites: 2, lists: 0, listItems: 1, visits: 1, snoozes: 1, discards: 1, people: 0, facts: 1, bookmarks: 2, recent: 2,
  });
  assert.deepEqual(r.skipped.invalid, {
    favourites: 1, lists: 1, listItems: 0, visits: 1, snoozes: 0, discards: 1, people: 1, facts: 2, bookmarks: 0, recent: 1,
  });
  assert.equal(r.imported.favourites, 1);
  assert.equal(r.imported.listItems, 1);
  assert.equal(n(db, "visit"), 0);
});

test("a guest list named Favoriten stays a list when the store has no favourites", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const hh = householdOf(db, me);
  importGuest(db, { userId: me, now: NOW, payload: store({ favourites: [], lists: [{ id: -1, name: "Favoriten", items: [5, 6] }] }) });
  const fav = db.prepare("SELECT id FROM collection WHERE household_id = ? AND kind = 'favourites'").get(hh) as { id: number };
  assert.equal(n(db, "collection_item WHERE collection_id = ?", fav.id), 0);
  assert.equal(n(db, "collection c JOIN collection_item ci ON ci.collection_id = c.id WHERE c.household_id = ? AND c.kind = 'list'", hh), 2);
});

test("an expired snooze is dropped", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({ snoozes: [{ outingId: 5, until: later(-1) }, { outingId: 4, until: later(3) }] }),
  });
  assert.equal(r.skipped.expiredSnoozes, 1);
  assert.equal(r.imported.snoozes, 1);
  assert.deepEqual((db.prepare("SELECT outing_id FROM snooze").all() as Array<{ outing_id: number }>).map((s) => s.outing_id), [4]);
});

test("an array over the cap, a wrong version or a missing id is refused whole", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const tooMany = Array.from({ length: GUEST_IMPORT_MAX_ROWS + 1 }, () => 1);
  const refused = (payload: unknown, reason: string) =>
    assert.throws(() => importGuest(db, { userId: me, payload, now: NOW }), (e: unknown) => e instanceof GuestImportError && e.reason === reason);
  refused(store({ favourites: tooMany }), "too_large");
  refused(store({ lists: [{ id: -1, name: "Groß", items: tooMany }] }), "too_large");
  const half = tooMany.slice(0, GUEST_IMPORT_MAX_ROWS / 2 + 1);
  refused(store({ lists: [{ id: -1, name: "A", items: half }, { id: -2, name: "B", items: half }] }), "too_large");
  refused(store({ version: 2 }), "version");
  refused(store({ importId: "" }), "payload");
  refused(store({ visits: "nope" }), "payload");
  refused(null, "payload");
  assert.equal(n(db, "guest_import"), 0);
  assert.equal(n(db, "collection"), 0);
});

test("a failure part way leaves nothing behind", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  // The last write of the import fails; everything before it must roll back.
  db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON guest_import BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const tables = ["household", "visit", "collection", "collection_item", "snooze", "exclusion", "person", "user_outing_facts", "event_bookmark", "interaction"];
  const before = tables.map((t) => n(db, t));
  assert.throws(() => importGuest(db, { userId: me, payload: store(), now: NOW }), /boom/);
  assert.deepEqual(tables.map((t) => n(db, t)), before);
  assert.equal(n(db, "visit"), 0);
});

test("discards land as private household exclusions, never the corpus's, whatever the reason", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const hh = householdOf(db, me);
  importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({ discards: [{ outingId: 6, reason: "not_an_outing" }, { outingId: 5, reason: "too_far" }] }),
  });
  assert.equal(n(db, "exclusion WHERE user_id IS NULL OR household_id IS NULL"), 0);
  assert.equal(n(db, "exclusion WHERE household_id = ? AND user_id = ? AND key_kind = 'outing_id'", hh, me), 2);
  assert.equal(n(db, "exclusion WHERE household_id = ? AND key_kind = 'geohash_name'", hh), 2);
  assert.equal(n(db, "exclusion WHERE key = '6' AND permanent = 1"), 1);
  // The corpus row is untouched: a hard reason from a guest retires nothing for anybody else.
  assert.equal(n(db, "outing WHERE status = 'published' AND id IN (5, 6)"), 2);
});

test("a discard's note lands on its exclusion rows, trimmed; an over-long one refuses the discard", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({
      discards: [
        { outingId: 6, reason: "too_far", note: "  zu weit mit dem Kinderwagen  " },
        { outingId: 5, reason: "too_far", note: "x".repeat(201) },
        { outingId: 4, reason: "too_far", note: 7 },
        { outingId: 3, reason: "too_far", note: "   " },
      ],
    }),
  });
  assert.equal(r.imported.discards, 2);
  assert.equal(r.skipped.invalid.discards, 2);
  const notes = (o: string) => (db.prepare("SELECT DISTINCT unseal(note) AS note FROM exclusion e WHERE group_id = (SELECT group_id FROM exclusion WHERE key_kind = 'outing_id' AND key = ?)").all(o) as Array<{ note: string | null }>).map((x) => x.note);
  assert.deepEqual(notes("6"), ["zu weit mit dem Kinderwagen"]);
  assert.deepEqual(notes("3"), [null]);
  assert.equal(n(db, "exclusion WHERE key_kind = 'outing_id' AND key IN ('4', '5')"), 0);
});

test("an account without a household gets one the way sign-in makes it", () => {
  const db = freshDb();
  const me = user(db, "Jens Willmer");
  db.prepare("DELETE FROM household_member WHERE user_id = ?").run(me);
  db.prepare("DELETE FROM household WHERE id NOT IN (SELECT household_id FROM household_member)").run();
  const r = importGuest(db, { userId: me, payload: store(), now: NOW });
  assert.equal(householdOf(db, me), r.householdId);
  assert.equal((db.prepare("SELECT unseal(name) AS name FROM household WHERE id = ?").get(r.householdId) as { name: string }).name, "Jens");
  assert.equal(n(db, "visit WHERE household_id = ?", r.householdId), 1);
});

test("fact answers follow the fact route's rules: ja/nein read, a yes/no outside 0/1 refused", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const r = importGuest(db, {
    userId: me,
    now: NOW,
    payload: store({
      facts: [
        { outingId: 1, fact: "stroller_ok", value: "ja" },
        { outingId: 1, fact: "carrier_needed", value: 3 },
      ],
    }),
  });
  assert.equal(r.imported.facts, 1);
  assert.equal(r.skipped.invalid.facts, 1);
  const hh = householdOf(db, me);
  const row = db.prepare("SELECT value FROM user_outing_facts WHERE household_id = ? AND field = 'stroller_ok'").get(hh) as { value: string };
  assert.equal(row.value, "1");
});

test("importing again and again cannot take an account past what it may hold", () => {
  const db = freshDb();
  const me = user(db, "Jens");
  const lists = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: -1, name: `Liste ${from + i}`, items: [] }));
  const send = (importId: string, from: number, count: number) =>
    importGuest(db, { userId: me, payload: { version: 1, importId, lists: lists(from, count) }, now: NOW });

  send("one", 0, 150);
  const before = n(db, "collection WHERE user_id = ?", me);
  assert.throws(
    () => send("two", 150, 150),
    (err: unknown) => err instanceof GuestImportError && err.reason === "too_large",
  );
  assert.equal(n(db, "collection WHERE user_id = ?", me), before, "refused whole");
});
