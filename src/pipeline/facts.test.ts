import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { deriveFacts, nameAssertsForest, noPublicAccess } from "./stages/facts.ts";
import { restoreWronglyRefused } from "./stages/facts-repair.ts";
import { discard } from "./exclusions.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let db: Db;
let nextId = 1;

beforeEach(() => {
  db = freshDb();
  nextId = 1;
});

/** An outing with no members. Coordinates are arbitrary but must be real numbers. */
function makeOuting(name: string): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, discovery,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', 'anchor', '2026-01-01', '2026-01-01')`,
  ).run(id, `outing-${id}`, name, name.toLowerCase());
  return id;
}

/** Attach a POI carrying the given OSM tags, in the given role. */
function attach(
  outingId: number,
  tags: Record<string, string>,
  role = "supporting",
  kind = "x",
): void {
  const poiId = nextId++;
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, lat, lon, geohash7, kind, is_anchor,
                      tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, NULL, 48.47, 9.23, 'u0v9xyz', ?, 0, ?, 'ODbL', 'OSM',
             '2026-01-01', '2026-01-01')`,
  ).run(poiId, `node/${poiId}`, kind, JSON.stringify(tags));
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, ?, 100)",
  ).run(outingId, poiId, role);
}

/**
 * Reads a derived fact. "No outing_facts row at all" and "the row says NULL" are the same
 * claim — nothing is known — so both come back as null and the assertions can ignore the
 * difference.
 */
const fact = (id: number, field: string): unknown => {
  const row = db.prepare("SELECT * FROM outing_facts WHERE outing_id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row?.[field] ?? null;
};

test("a nearby picnic site asserts picnic_ok", () => {
  const id = makeOuting("Testplatz");
  attach(id, { tourism: "picnic_site" });
  deriveFacts(db);
  assert.equal(fact(id, "picnic_ok"), 1);
});

test("a firepit asserts both bbq_ok and picnic_ok", () => {
  const id = makeOuting("Testplatz");
  attach(id, { leisure: "firepit" });
  deriveFacts(db);
  assert.equal(fact(id, "bbq_ok"), 1);
  // Somewhere a fire is allowed is somewhere you can eat, so picnic follows from bbq.
  assert.equal(fact(id, "picnic_ok"), 1);
});

test("a picnic site alone does NOT assert bbq_ok — a fire is a separate permission", () => {
  const id = makeOuting("Testplatz");
  attach(id, { tourism: "picnic_site" });
  deriveFacts(db);
  assert.equal(fact(id, "bbq_ok"), null);
});

test("nothing nearby leaves picnic_ok NULL rather than 0 (ADR 0002)", () => {
  const id = makeOuting("Testplatz");
  attach(id, { amenity: "bench" });
  deriveFacts(db);
  assert.equal(fact(id, "picnic_ok"), null);
});

test("a Wanderheim tagged tourism=alpine_hut counts as food on site", () => {
  const id = makeOuting("Testplatz");
  attach(id, { tourism: "alpine_hut" });
  deriveFacts(db);
  assert.equal(fact(id, "food_onsite"), 1);
});

test("an unstaffed wilderness_hut does not feed anyone", () => {
  const id = makeOuting("Testplatz");
  attach(id, { tourism: "wilderness_hut" });
  deriveFacts(db);
  assert.equal(fact(id, "food_onsite"), null);
});

test("a forest tag is stronger shade evidence than a forest name", () => {
  const tagged = makeOuting("Irgendwas");
  attach(tagged, { natural: "wood" });
  const named = makeOuting("Waldspielplatz Hinterdorf");
  attach(named, { amenity: "bench" });
  deriveFacts(db);
  assert.equal(fact(tagged, "shade"), 2);
  assert.equal(fact(named, "shade"), 1);
});

test("shade is not inferred from a name that merely contains 'wald'", () => {
  // "Schwarzwaldhotel" is not evidence that anything is shaded; only a leading "Wald-"
  // compound asserts it.
  const id = makeOuting("Schwarzwaldhotel Aussicht");
  attach(id, { amenity: "bench" });
  deriveFacts(db);
  assert.equal(fact(id, "shade"), null);
});

test("a Wald- toponym is not evidence of trees, even though it is a prefix", () => {
  // The rule this replaced anchored on "wald" and therefore accepted every one of these.
  // A lake called Waldsee need not have a tree on it.
  for (const n of ["Waldsee", "Waldseebad", "Waldsee-Therme", "Waldenburg", "Waldshut"]) {
    assert.equal(nameAssertsForest(n), false, n);
  }
});

test("a Wald- compound with a facility head does assert trees", () => {
  for (const n of [
    "Waldspielplatz Hinterdorf",
    "Waldlehrpfad",
    "Walderlebnispfad Sonnenbühl",
    "Waldgeschichtlicher Lehrpfad",
    "Waldhöhenfreibad",
    "Waldklettergarten",
  ]) {
    assert.equal(nameAssertsForest(n), true, n);
  }
});

test("a human-set fact is never overwritten by a derivation", () => {
  const id = makeOuting("Testplatz");
  attach(id, { leisure: "firepit" });
  db.prepare("UPDATE outing SET field_layers = '{\"picnic_ok\":\"human\"}' WHERE id = ?").run(id);
  db.prepare("INSERT INTO outing_facts (outing_id, picnic_ok) VALUES (?, 0)").run(id);
  deriveFacts(db);
  assert.equal(fact(id, "picnic_ok"), 0, "the family said no; the pipeline must not argue");
  assert.equal(fact(id, "bbq_ok"), 1, "but an unclaimed field is still derived");
});

/**
 * `indoor` — the wet-Saturday fact. Every one of these tests is about the ORDER of the
 * ladder, because that is where it can go quietly wrong: get it backwards and the seven
 * Freilichtmuseen in range, which are the museums most worth taking a three-year-old to,
 * are the ones the app offers when it is pouring.
 */

test("a museum is indoors because a museum is a building", () => {
  const id = makeOuting("Stadtmuseum");
  attach(id, { tourism: "museum" }, "anchor", "museum");
  deriveFacts(db);
  assert.equal(fact(id, "indoor"), 1);
});

test("museum=open_air outranks the museum kind", () => {
  const id = makeOuting("Freilichtmuseum Beuren");
  attach(id, { tourism: "museum", museum: "open_air" }, "anchor", "museum");
  deriveFacts(db);
  assert.equal(fact(id, "indoor"), 0, "a Freilichtmuseum is not the answer to rain");
});

test("a Freilicht- name outranks the museum kind even with no subtype tag", () => {
  // Only 7 of the 900 museums here carry museum=open_air; the name is what catches the rest.
  const id = makeOuting("Bauernhausmuseum Wolfegg");
  attach(id, { tourism: "museum" }, "anchor", "museum");
  deriveFacts(db);
  assert.equal(fact(id, "indoor"), 0);
});

test("an explicit indoor tag beats everything below it", () => {
  const id = makeOuting("Freilichtmuseum mit Halle");
  attach(id, { tourism: "museum", museum: "open_air", indoor: "yes" }, "anchor", "museum");
  deriveFacts(db);
  assert.equal(fact(id, "indoor"), 1, "the mapper said so outright");
});

test("a cave entrance is open air, whatever else is true of it", () => {
  const id = makeOuting("Bazlenhöhle");
  attach(id, { natural: "cave_entrance" }, "anchor", "cave");
  deriveFacts(db);
  assert.equal(fact(id, "indoor"), 0);
});

test("a kind in neither list leaves indoor NULL rather than guessing outdoors", () => {
  // Most of the corpus lands here, and NULL is the correct value: "the corpus is mostly
  // outdoors" is a fact about the corpus, not about this castle (ADR 0002).
  const id = makeOuting("Burg Irgendwo");
  attach(id, { historic: "castle" }, "anchor", "castle");
  deriveFacts(db);
  assert.equal(fact(id, "indoor"), null);
});

/**
 * The access rule, tested from both directions with the rows that provoked the correction.
 *
 * Both failures were the same shape as the `/^wald/` one above: a rule reading one tag while
 * the object carried the tag that contradicts it. A wrong refusal here is expensive and
 * silent — the place simply never appears, and a hard exclusion means it never comes back.
 */

test("foot=yes on a path overrules access=no", () => {
  // Barfusspark Hallwangen: a barefoot park with a Kletterwald, a trampoline park and a
  // water playground, retired because its leisure=barefoot segments are closed to cars.
  assert.equal(
    noPublicAccess({ access: "no", foot: "yes", leisure: "barefoot", highway: "path" }),
    null,
  );
  assert.equal(noPublicAccess({ access: "no", foot: "designated", highway: "footway" }), null);
});

test("access=permit is a booking, not a barrier", () => {
  // Grillplatz Conweiler am Panoramaweg: reserve it with the Gemeinde and go.
  assert.equal(
    noPublicAccess({
      access: "permit",
      tourism: "picnic_site",
      reservation: "required",
      fee: "yes",
      operator: "Gemeinde Straubenhardt",
    }),
    null,
  );
});

test("an access tag with nothing contradicting it still refuses", () => {
  // The sealed caves, the mine adits and the private Burgen belong out. Silence from `foot`
  // is not a contradiction, and neither is a value that does not permit walking.
  assert.equal(noPublicAccess({ access: "private" }), "private");
  assert.equal(noPublicAccess({ access: "no", natural: "cave_entrance" }), "no");
  assert.equal(noPublicAccess({ access: "residents" }), "residents");
  assert.equal(noPublicAccess({ access: "no", foot: "no" }), "no");
  assert.equal(noPublicAccess({ access: "no", foot: "private" }), "no");
  assert.equal(noPublicAccess({}), null);
  assert.equal(noPublicAccess({ access: "yes" }), null);
});

test("deriveFacts no longer retires either class", () => {
  const park = makeOuting("Barfusspark Hallwangen");
  attach(park, { access: "no", foot: "yes", leisure: "barefoot", highway: "path" }, "anchor");
  const grill = makeOuting("Grillplatz Conweiler am Panoramaweg");
  attach(grill, { access: "permit", tourism: "picnic_site", reservation: "required" }, "anchor");
  const sealed = makeOuting("Verschlossene Hoehle");
  attach(sealed, { access: "private", natural: "cave_entrance" }, "anchor");

  const stats = deriveFacts(db);
  assert.equal(stats.noAccessDiscarded, 1);
  const status = (id: number): string =>
    (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;
  assert.notEqual(status(park), "rejected");
  assert.notEqual(status(grill), "rejected");
  assert.equal(status(sealed), "rejected");
});

test("facts:repair lets the wrongly retired back in and leaves the rest out", () => {
  // Retire all three the way the OLD rule did, then check the repair separates them.
  const park = makeOuting("Barfusspark Hallwangen");
  attach(park, { access: "no", foot: "yes", leisure: "barefoot", highway: "path" }, "anchor");
  const grill = makeOuting("Grillplatz Conweiler am Panoramaweg");
  attach(grill, { access: "permit", tourism: "picnic_site", reservation: "required" }, "anchor");
  const sealed = makeOuting("Verschlossene Hoehle");
  attach(sealed, { access: "private", natural: "cave_entrance" }, "anchor");

  for (const id of [park, grill, sealed]) {
    const o = db.prepare("SELECT lat, lon, name FROM outing WHERE id = ?").get(id) as {
      lat: number;
      lon: number;
      name: string;
    };
    discard(db, { lat: o.lat, lon: o.lon, name: o.name }, "no_public_access", {
      decidedBy: "pipeline",
    });
    db.prepare("UPDATE outing SET status = 'rejected' WHERE id = ?").run(id);
  }

  const { stats, restored } = restoreWronglyRefused(db, { apply: true });
  assert.deepEqual(
    restored.map((r) => r.name).sort(),
    ["Barfusspark Hallwangen", "Grillplatz Conweiler am Panoramaweg"],
  );
  assert.equal(stats.stillRefused, 1);

  const status = (id: number): string =>
    (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;
  assert.equal(status(park), "candidate", "restored to candidate, never straight to published");
  assert.equal(status(grill), "candidate");
  assert.equal(status(sealed), "rejected", "a sealed cave stays out");

  // The exclusion has to go too, or clustering keeps skipping the anchor.
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM exclusion").get() as { n: number }).n,
    1,
    "only the sealed cave keeps its exclusion",
  );
  // ...and re-running is a no-op.
  assert.equal(restoreWronglyRefused(db, { apply: true }).restored.length, 0);
});
