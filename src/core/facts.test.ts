import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { getOuting } from "./outings.ts";
import { setFacts, userFacts } from "./facts.ts";
import { deriveFacts, parseCharge } from "../pipeline/stages/facts.ts";
import { createHouseholdOfOne } from "./household.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function makeOuting(db: DatabaseSync, name = "Testburg"): number {
  const res = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           field_layers, extras, created_at, updated_at)
       VALUES (?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', '{}', '{}',
               '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run(name.toLowerCase(), name, name.toLowerCase());
  return Number(res.lastInsertRowid);
}

/** A second signed-in account, to prove an answer never travels to one. */
function otherUser(db: DatabaseSync): number {
  const res = db
    .prepare(
      `INSERT INTO app_user (google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES ('108000000000000000002', 'test@example.invalid', 'Testkonto', 0,
               '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
    )
    .run();
  const id = Number(res.lastInsertRowid);
  createHouseholdOfOne(db, id, "Testkonto", "2026-09-02T00:00:00Z");
  return id;
}

function addPoi(db: DatabaseSync, outingId: number, tags: object, role = "anchor"): void {
  const res = db
    .prepare(
      `INSERT INTO poi (source_kind, external_id, kind, lat, lon, geohash7, is_anchor, tags,
                        licence, attribution, first_seen_at, last_seen_at)
       VALUES ('osm', ?, 'castle', 48.47, 9.23, 'u0v9abc', 1, ?,
               'ODbL', 'OpenStreetMap contributors', '2026-01-01', '2026-01-01')`,
    )
    .run(`node/${Math.random()}`, JSON.stringify(tags));
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, ?, 0)",
  ).run(outingId, Number(res.lastInsertRowid), role);
}

test("a hand-answered fact belongs to the answerer, and reads back as a human layer", () => {
  const db = freshDb();
  const id = makeOuting(db);

  const result = setFacts(db, HOUSEHOLD_USER_ID, id, { stroller_ok: true, duration_minutes: 90 });
  assert.deepEqual(result.updated.sort(), ["duration_minutes", "stroller_ok"]);

  const mine = getOuting(db, HOUSEHOLD_USER_ID, id)!;
  assert.equal(mine.facts!["stroller_ok"], 1);
  assert.equal(mine.field_layers["stroller_ok"], "human", "the sheet can still say who answered");

  // The corpus row is evidence about the place and stays as it was: an answer is an overlay,
  // not an edit of what everybody else sees.
  const corpus = db
    .prepare("SELECT count(*) AS n FROM outing_facts WHERE outing_id = ?")
    .get(id) as { n: number };
  assert.equal(corpus.n, 0, "answering does not write the shared row");

  const theirs = getOuting(db, otherUser(db), id)!;
  assert.equal(theirs.facts, null, "a second account sees no answer, because it has none");
  assert.equal(theirs.field_layers["stroller_ok"], undefined);
});

test("a re-derive cannot take away the answer of the person who stood there", () => {
  const db = freshDb();
  const id = makeOuting(db);
  // OSM says the path is not wheelchair-passable, which would normally mean stroller_ok = 0.
  addPoi(db, id, { wheelchair: "no", historic: "castle" });

  // The family went and found it is fine with the pushchair.
  setFacts(db, HOUSEHOLD_USER_ID, id, { stroller_ok: true });
  deriveFacts(db, { discardPrivate: false });

  // The pipeline is free to write whatever the source says into the shared row, because it
  // can no longer reach the family's answer at all — a stronger guarantee than the layer
  // stamp it used to have to remember to respect.
  assert.equal(
    getOuting(db, HOUSEHOLD_USER_ID, id)!.facts!["stroller_ok"],
    1,
    "the human answer must survive a re-derive",
  );
  assert.equal(
    getOuting(db, otherUser(db), id)!.facts!["stroller_ok"],
    0,
    "somebody who has not answered sees what the source asserts",
  );
});

test("clearing a fact hands the viewer back to what the source says", () => {
  const db = freshDb();
  const id = makeOuting(db);
  db.prepare("INSERT INTO outing_facts (outing_id, toilets) VALUES (?, 0)").run(id);

  setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: true });
  assert.equal(getOuting(db, HOUSEHOLD_USER_ID, id)!.facts!["toilets"], 1);

  setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: null });
  const after = getOuting(db, HOUSEHOLD_USER_ID, id)!;
  assert.equal(after.facts!["toilets"], 0, "no answer of our own means the corpus answers");
  assert.equal(after.field_layers["toilets"], undefined, "and it is no longer a human layer");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM user_outing_facts").get() as { n: number }).n,
    0,
    "clearing deletes the overlay row rather than storing an empty one",
  );
});

test("an answer that arrives late counts from when it was given, and never from the future", () => {
  const db = freshDb();
  const id = makeOuting(db);
  const read = () => userFacts(db, HOUSEHOLD_USER_ID, id)["toilets"];
  const answeredAt = () => (db.prepare("SELECT answered_at AS at FROM user_outing_facts WHERE outing_id = ?").get(id) as { at: string }).at;

  const DAY = 86_400_000;
  setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: true }, DAY);
  assert.ok(answeredAt() < new Date(Date.now() - DAY / 2).toISOString());
  setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: false }, 2 * DAY);
  assert.equal(read(), 1, "an older one does not replace it");
  setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: null }, 2 * DAY);
  assert.equal(read(), 1, "nor take it back");
  for (const wrong of [-DAY, "gestern", null]) {
    setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: false }, wrong);
    assert.ok(answeredAt() <= new Date().toISOString(), String(wrong));
    assert.equal(read(), 0);
  }
  setFacts(db, HOUSEHOLD_USER_ID, id, { toilets: true });
  assert.equal(read(), 1);
});

test("unknown and malformed fields are rejected, not silently stored", () => {
  const db = freshDb();
  const id = makeOuting(db);
  // Cast: the point of the test is that the runtime guard holds when the caller is not
  // typed at all, which is exactly the case for a JSON request body.
  const patch: Record<string, unknown> = {
    name: "hacked",
    age_min: "sehr jung",
    toilets: true,
  };
  const result = setFacts(db, HOUSEHOLD_USER_ID, id, patch);

  assert.deepEqual(result.updated, ["toilets"]);
  assert.deepEqual(
    result.rejected.map((r) => r.field).sort(),
    ["age_min", "name"],
    "a non-fact column and an unparseable number both refuse",
  );
});

test("wheelchair access derives pushchair access, but only when OSM is definite", () => {
  const db = freshDb();
  const yes = makeOuting(db, "Ja");
  const no = makeOuting(db, "Nein");
  const limited = makeOuting(db, "Eingeschraenkt");
  addPoi(db, yes, { wheelchair: "yes" });
  addPoi(db, no, { wheelchair: "no" });
  addPoi(db, limited, { wheelchair: "limited" });

  deriveFacts(db, { discardPrivate: false });

  const get = (id: number): number | null =>
    (db.prepare("SELECT stroller_ok FROM outing_facts WHERE outing_id = ?").get(id) as
      | { stroller_ok: number | null }
      | undefined)?.stroller_ok ?? null;

  assert.equal(get(yes), 1);
  assert.equal(get(no), 0);
  assert.equal(get(limited), null, "'limited' does not settle the pushchair question");
});

test("a place OSM marks as inaccessible is discarded, not shown", () => {
  const db = freshDb();
  const id = makeOuting(db, "Privatgrundstueck");
  addPoi(db, id, { access: "private", historic: "castle" });

  const stats = deriveFacts(db);
  assert.equal(stats.noAccessDiscarded, 1);

  const status = (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as {
    status: string;
  }).status;
  assert.equal(status, "rejected");
});

test("charge tags are parsed when unambiguous and kept verbatim when not", () => {
  assert.deepEqual(parseCharge("7.00 EUR"), { cents: 700, note: "7.00 EUR" });
  assert.deepEqual(parseCharge("3,50 €"), { cents: 350, note: "3,50 €" });
  assert.equal(parseCharge("1 EUR / person;2 EUR / family").cents, 100);
  // No amount we can trust: the note is shown to the family instead of a made-up number.
  assert.deepEqual(parseCharge("nach Vereinbarung"), {
    cents: null,
    note: "nach Vereinbarung",
  });
});
