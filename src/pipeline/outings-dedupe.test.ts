import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { geohash } from "../lib/geo.ts";
import { baseKey, mergeDuplicateOutings } from "./stages/outings-dedupe.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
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

/** Metres north of a fixed point on the Alb, so a test can say "311 m apart" and mean it. */
const NORTH = (m: number): number => 48.47 + m / 111_320;

function makeOuting(
  name: string,
  opts: {
    metresNorth?: number;
    municipality?: string | null;
    status?: string;
    summary?: string | null;
    endorsement?: number;
    fieldLayers?: string;
  } = {},
): number {
  const id = nextId++;
  const lat = NORTH(opts.metresNorth ?? 0);
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         municipality, summary, endorsement, drive_minutes, field_layers,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 9.23, ?, ?, 'anchor', ?, ?, ?, 20, ?, '2026-01-01', '2026-01-01')`,
  ).run(
    id,
    `outing-${id}`,
    name,
    name.toLowerCase(),
    lat,
    geohash(lat, 9.23),
    opts.status ?? "published",
    opts.municipality === undefined ? "Pfullingen" : opts.municipality,
    opts.summary ?? null,
    opts.endorsement ?? 1,
    opts.fieldLayers ?? "{}",
  );
  db.prepare("INSERT INTO outing_facts (outing_id) VALUES (?)").run(id);
  return id;
}

const row = (id: number): { status: string; summary: string | null; extras: string } =>
  db.prepare("SELECT status, summary, extras FROM outing WHERE id = ?").get(id) as never;

const imageCount = (id: number): number =>
  (db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = ?").get(id) as { n: number }).n;

test("a leading article and a qualifier do not make a second place", () => {
  assert.equal(baseKey("Der Pfullinger Sagenweg"), "pfullinger sagenweg");
  assert.equal(baseKey("Pfullinger Sagenweg"), "pfullinger sagenweg");
  assert.equal(baseKey("Grabhügel (Steinenbronn)"), "grabhuegel");
  // A mid-name bracket is not a qualifier, and only the trailing group is dropped.
  assert.equal(baseKey("Weilerburg (Tailfingen)"), "weilerburg");
});

test("three records of one trail become one card, and the oldest slug is the one that stays", () => {
  const first = makeOuting("Pfullinger Sagenweg", { metresNorth: 0 });
  const second = makeOuting("Pfullinger Sagenweg", { metresNorth: 800 });
  const third = makeOuting("Der Pfullinger Sagenweg", { metresNorth: 1200 });

  const { stats, groups } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(stats.groups, 1);
  assert.equal(stats.publishedRetired, 2);
  assert.equal(groups[0]!.ceilingReason, "linear");
  assert.equal(groups[0]!.survivor.outingId, first);
  assert.equal(row(first).status, "published");
  assert.equal(row(second).status, "rejected");
  assert.equal(row(third).status, "rejected");
  // Readable back, and undoable: the loser says which row absorbed it.
  assert.equal(JSON.parse(row(second).extras).duplicate_of, first);
});

test("a dry run changes nothing", () => {
  const first = makeOuting("Brillenhöhle", { metresNorth: 0 });
  const second = makeOuting("Brillenhöhle", { metresNorth: 17 });
  const { stats } = mergeDuplicateOutings(db);
  assert.equal(stats.publishedRetired, 1);
  assert.equal(stats.applied, false);
  assert.equal(row(first).status, "published");
  assert.equal(row(second).status, "published");
});

test("a name another town uses too is judged on the coordinates alone", () => {
  // `Grillplatz` in two municipalities: the name is a kind, so 500 m is the whole claim.
  makeOuting("Grillplatz (Stuttgart)", { metresNorth: 0, municipality: "Stuttgart" });
  makeOuting("Grillplatz (Stuttgart)", { metresNorth: 30, municipality: "Stuttgart" });
  makeOuting("Grillplatz (Aidlingen)", { metresNorth: 9000, municipality: "Aidlingen" });
  makeOuting("Grillplatz (Aidlingen)", { metresNorth: 10_200, municipality: "Aidlingen" });

  const { stats, groups } = mergeDuplicateOutings(db);
  assert.equal(stats.groups, 1, "30 m merges; 1 200 m does not");
  assert.equal(groups[0]!.ceilingReason, "shared name");
});

test("a name unique to its town survives a 1.3 km gap, and 2.1 km is still refused", () => {
  makeOuting("Burg Göffingen", { metresNorth: 0, municipality: "Unlingen" });
  makeOuting("Burg Göffingen (Die alte Schlossmauer)", { metresNorth: 1315, municipality: "Unlingen" });
  makeOuting("Fuchsfelsen", { metresNorth: 0, municipality: "Hülben" });
  makeOuting("Fuchsfelsen", { metresNorth: 2100, municipality: "Hülben" });

  const { stats, groups } = mergeDuplicateOutings(db);
  assert.equal(stats.groups, 1);
  assert.equal(groups[0]!.ceilingReason, "unique name");
  assert.equal(groups[0]!.key, "burg goeffingen");
});

test("a row with no municipality is never grouped, because NULL is not a place", () => {
  makeOuting("Nebelhöhlenweg", { metresNorth: 0, municipality: null });
  makeOuting("Nebelhöhlenweg", { metresNorth: 50, municipality: null });
  assert.equal(mergeDuplicateOutings(db).stats.groups, 0);
});

test("the survivor inherits the photographs, sources and payoff tags of the row it absorbs", () => {
  const keep = makeOuting("Märchenpfad (Hechingen)", { metresNorth: 0, endorsement: 5 });
  const drop = makeOuting("Märchenpfad (Hechingen)", { metresNorth: 229, endorsement: 1 });

  db.prepare(
    `INSERT INTO image (outing_id, tier, url, is_primary, rights, created_at)
     VALUES (?, 'web', 'https://a.invalid/keep.jpg', 1, 'unverified', '2026-01-01')`,
  ).run(keep);
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, is_primary, rights, created_at)
     VALUES (?, 'web', 'https://a.invalid/drop.jpg', 0, 'unverified', '2026-01-01')`,
  ).run(drop);
  // Shared by both rows: re-pointing it would give the survivor the same photograph twice.
  for (const id of [keep, drop]) {
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, is_primary, rights, created_at)
       VALUES (?, 'wikimedia', 'https://a.invalid/both.jpg', 0, 'free', '2026-01-01')`,
    ).run(id);
  }
  db.prepare(
    `INSERT INTO source_ref (subject_kind, subject_id, source_kind, external_id, fetched_at)
     VALUES ('outing', ?, 'wikipedia', 'Märchenpfad', '2026-01-01')`,
  ).run(drop);
  const tagId = (
    db.prepare("SELECT id FROM tag WHERE kind = 'payoff' LIMIT 1").get() as { id: number }
  ).id;
  db.prepare(
    "INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence) VALUES (?, ?, 80, 'osm')",
  ).run(drop, tagId);

  const { stats } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(stats.imagesMoved, 1, "the shared photograph is skipped, not moved");
  assert.equal(stats.sourcesMoved, 1);
  assert.equal(stats.tagsMoved, 1);
  assert.equal(imageCount(keep), 3);
  assert.equal(imageCount(drop), 1, "its own copy of the shared photograph stays with it");
  // `is_primary` decides which picture leads the card. Merging must not invent one.
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = ? AND is_primary = 1").get(
      keep,
    ) as { n: number }).n,
    1,
  );
});

test("a summary moves onto the survivor, which is chosen without looking at summaries", () => {
  const keep = makeOuting("Eisenbahnlehrpfad (Neufra)", { metresNorth: 0, endorsement: 5 });
  const drop = makeOuting("Eisenbahnlehrpfad (Neufra)", {
    metresNorth: 152,
    endorsement: 1,
    summary: "Ein Lehrpfad entlang der stillgelegten Strecke.",
  });
  const { stats } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(stats.summariesMoved, 1);
  assert.equal(row(keep).summary, "Ein Lehrpfad entlang der stillgelegten Strecke.");
  const layer = db
    .prepare("SELECT json_extract(field_layers, '$.summary') AS l FROM outing WHERE id = ?")
    .get(keep) as { l: string | null };
  assert.equal(layer.l, "harvested", "the donor carried no layer, so it lands as harvested");
  assert.equal(row(drop).status, "rejected");

  // And the other direction: a survivor that already has one keeps its own.
  const own = makeOuting("Waldpfad", { metresNorth: 0, endorsement: 9, summary: "Der eigene Text." });
  makeOuting("Waldpfad", { metresNorth: 100, endorsement: 1, summary: "Der fremde Text." });
  mergeDuplicateOutings(db, { apply: true });
  assert.equal(row(own).summary, "Der eigene Text.");
});

test("a row the family has answered something about is never the one that is dropped", () => {
  // The richer row would normally win; a human claim on the other one outranks that.
  const claimed = makeOuting("Bauerloch", { metresNorth: 0, endorsement: 0 });
  const rich = makeOuting("Bauerloch", { metresNorth: 311, endorsement: 9, summary: "Eine Höhle." });
  db.prepare(
    "INSERT INTO visit (household_id, outing_id, visited_on, created_at) VALUES (1, ?, '2026-08-01', '2026-08-01')",
  ).run(claimed);

  const { stats, groups } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(stats.humanProtected, 1);
  assert.equal(stats.publishedRetired, 0);
  assert.equal(groups[0]!.spared[0]!.outingId, claimed);
  assert.equal(row(claimed).status, "published");
  assert.equal(row(rich).status, "published", "with only one row left to drop, nothing is");
});

test("a car park moves whole, or not at all", () => {
  const keep = makeOuting("Höllenlöcher", { metresNorth: 0, endorsement: 9 });
  const drop = makeOuting("Höllenlöcher", { metresNorth: 40, endorsement: 1 });
  db.prepare(
    `UPDATE outing SET parking_lat = 48.4, parking_lon = 9.2, parking_distance_m = 300,
                       parking_note = 'Wanderparkplatz', walk_km = 2.4
      WHERE id = ?`,
  ).run(drop);

  const { stats } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(stats.factsMoved, 2, "the car park counts once, walk_km once");
  const moved = db
    .prepare(
      `SELECT parking_lat, parking_distance_m, parking_note, walk_km,
              json_extract(field_layers, '$.parking_lat') AS layer
         FROM outing WHERE id = ?`,
    )
    .get(keep) as Record<string, unknown>;
  assert.equal(moved.parking_lat, 48.4);
  assert.equal(moved.parking_distance_m, 300);
  assert.equal(moved.parking_note, "Wanderparkplatz");
  assert.equal(moved.walk_km, 2.4);
  assert.equal(moved.layer, "harvested");
});

test("a human field on the survivor is never written over", () => {
  const keep = makeOuting("Silberloch", {
    metresNorth: 0,
    endorsement: 9,
    fieldLayers: JSON.stringify({ summary: "human" }),
  });
  const drop = makeOuting("Silberloch", { metresNorth: 40, endorsement: 1, summary: "Vom Amt." });
  // The survivor's summary is NULL but the layer says a person owns the field, which is the
  // one case where NULL is an answer rather than a gap.
  const { stats } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(stats.summariesMoved, 0);
  assert.equal(row(keep).summary, null);
  assert.equal(row(drop).status, "rejected");
});

test("a published row outranks a candidate, so merging never costs a card", () => {
  // A candidate can out-score its published twin, and 575 candidates have no drive time at
  // all — so ranking on endorsement alone would reject the row that IS on the deck in favour
  // of one `publish` cannot promote.
  const onTheDeck = makeOuting("Sibyllenloch", { metresNorth: 0, endorsement: 1 });
  const richer = makeOuting("Sibyllenloch", {
    metresNorth: 40,
    endorsement: 9,
    status: "candidate",
  });
  db.prepare("UPDATE outing SET drive_minutes = NULL WHERE id = ?").run(richer);

  const { groups } = mergeDuplicateOutings(db, { apply: true });
  assert.equal(groups[0]!.survivor.outingId, onTheDeck);
  assert.equal(row(onTheDeck).status, "published");
  assert.equal(row(richer).status, "rejected");
});

test("a drive time and the answered facts move with everything else", () => {
  const keep = makeOuting("Wielandstein", { metresNorth: 0, endorsement: 9 });
  const drop = makeOuting("Wielandstein", { metresNorth: 40, endorsement: 1 });
  db.prepare("UPDATE outing SET drive_minutes = NULL, drive_km = NULL WHERE id = ?").run(keep);
  db.prepare(
    "UPDATE outing SET drive_minutes = 31, drive_km = 24.5, proximity_ring = 40 WHERE id = ?",
  ).run(drop);
  db.prepare("UPDATE outing_facts SET shade = 1, toilets = 1 WHERE outing_id = ?").run(drop);
  db.prepare("UPDATE outing_facts SET toilets = 0 WHERE outing_id = ?").run(keep);

  mergeDuplicateOutings(db, { apply: true });
  const moved = db
    .prepare("SELECT drive_minutes, drive_km, proximity_ring FROM outing WHERE id = ?")
    .get(keep) as Record<string, unknown>;
  assert.equal(moved.drive_minutes, 31, "or publish could never promote the survivor");
  assert.equal(moved.drive_km, 24.5);
  assert.equal(moved.proximity_ring, 40);
  const facts = db
    .prepare("SELECT shade, toilets FROM outing_facts WHERE outing_id = ?")
    .get(keep) as Record<string, unknown>;
  assert.equal(facts.shade, 1, "shade feeds the cool filter; losing it costs a qualification");
  assert.equal(facts.toilets, 0, "and an answer the survivor already had is not overwritten");
});

test("a group only moves when every column of it is free on the survivor", () => {
  const keep = makeOuting("Schillerhöhle", { metresNorth: 0, endorsement: 9 });
  const drop = makeOuting("Schillerhöhle", { metresNorth: 40, endorsement: 1 });
  // The survivor knows the note and not the point; the donor knows the point and not the note.
  db.prepare("UPDATE outing SET parking_note = 'Am Sportplatz' WHERE id = ?").run(keep);
  db.prepare(
    "UPDATE outing SET parking_lat = 48.4, parking_lon = 9.2, parking_distance_m = 200 WHERE id = ?",
  ).run(drop);

  mergeDuplicateOutings(db, { apply: true });
  const parking = db
    .prepare("SELECT parking_lat, parking_note FROM outing WHERE id = ?")
    .get(keep) as Record<string, unknown>;
  assert.equal(parking.parking_note, "Am Sportplatz", "never overwritten, not even with NULL");
  assert.equal(parking.parking_lat, null, "and half a car park is not written either");
});

test("applying twice is a no-op the second time", () => {
  makeOuting("Brillenhöhle", { metresNorth: 0 });
  makeOuting("Brillenhöhle", { metresNorth: 17 });
  assert.equal(mergeDuplicateOutings(db, { apply: true }).stats.publishedRetired, 1);
  assert.equal(mergeDuplicateOutings(db, { apply: true }).stats.publishedRetired, 0);
});
