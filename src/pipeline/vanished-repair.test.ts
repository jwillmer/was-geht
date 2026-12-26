import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { geohashNameKey } from "../lib/geo.ts";
import { namesSomethingOnTheGround, retireVanishedEmpty } from "./stages/vanished-repair.ts";
import { whyExcluded } from "./exclusions.ts";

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

/** A published castle outing with one anchor POI — the shape every row here has. */
function makeOuting(
  name: string,
  summary: string | null,
  opts: { status?: string; fieldLayers?: string } = {},
): { outingId: number; poiId: number } {
  const outingId = nextId++;
  const poiId = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                         discovery, drive_minutes, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 'anchor', 50, ?,
             '2026-01-01', '2026-01-01')`,
  ).run(
    outingId,
    `outing-${outingId}`,
    name,
    name.toLowerCase(),
    summary,
    opts.status ?? "published",
    opts.fieldLayers ?? "{}",
  );
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, lat, lon, geohash7, kind, is_anchor,
                      tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'wikidata', ?, ?, 48.47, 9.23, 'u0v9xyz', 'castle', 1, '{}', 'CC0-1.0',
             'Wikidata contributors', '2026-01-01', '2026-01-01')`,
  ).run(poiId, `Q${poiId}`, name);
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(outingId, poiId);
  return { outingId, poiId };
}

/** One companion POI, of whatever role — a bench is enough to keep a card. */
function addCompanion(outingId: number, kind: string, role: string, distanceM: number): void {
  const poiId = nextId++;
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, lat, lon, geohash7, kind, is_anchor,
                      tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, NULL, 48.471, 9.231, 'u0v9xyz', ?, 0, '{}', 'ODbL', 'OSM',
             '2026-01-01', '2026-01-01')`,
  ).run(poiId, `node/${poiId}`, kind);
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, ?, ?)",
  ).run(outingId, poiId, role, distanceM);
}

const status = (id: number): string =>
  (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;

const GONE = "Die Burg X ist eine abgegangene Burg im Flurbereich Y bei Z in Baden-Württemberg.";

/**
 * The reason this predicate is not `denkmal`'s.
 *
 * `denkmal:vanished` scrubs the outing's own name before looking for a remains word, so that
 * `Ruine Lichteneck` cannot vouch for itself; there a hit means "leave the card alone" and
 * the scrub makes the rule more conservative. Here a hit means "keep the card", so the same
 * scrub would make it more AGGRESSIVE — and on the live corpus it condemned exactly one row,
 * `Burgrest Fischburg`, whose title is Wikipedia asserting that a Burgrest is what is there.
 */
test("the name is read too: a Burgrest is a claim about the ground", () => {
  assert.equal(
    namesSomethingOnTheGround(
      "Burgrest Fischburg",
      "Der Burgrest Fischburg ist eine abgegangene Spornburg auf dem Kapuzinerfels.",
    ),
    true,
  );
  assert.equal(namesSomethingOnTheGround("Burg Weiler (Bechingen)", GONE), false);
  // The summary side still works on its own — this is the substantive half of the class.
  assert.equal(
    namesSomethingOnTheGround(
      "Burgstelle Isenburg",
      "Von der abgegangenen Burg sind noch Ringgrabenreste und Teile des Burghügels vorhanden.",
    ),
    true,
  );
});

test("a card that says it is gone and has nothing at all is rejected, not deleted", () => {
  const { outingId, poiId } = makeOuting("Burg Weiler (Bechingen)", GONE);
  const { stats, doomed } = retireVanishedEmpty(db, { apply: true });

  assert.equal(doomed.length, 1);
  assert.equal(stats.publishedRetired, 1);
  assert.equal(status(outingId), "rejected");
  // Never a DELETE: the row is the record that we looked at this and refused it.
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM outing WHERE id = ?").get(outingId) as { n: number }).n,
    1,
  );

  // Soft, so a bench or a photograph harvested next month can reopen it (ADR 0004).
  const marks = whyExcluded(db, [
    { kind: "anchor_poi", key: String(poiId) },
    { kind: "geohash_name", key: geohashNameKey(48.47, 9.23, "Burg Weiler (Bechingen)") },
  ]);
  assert.equal(marks.length, 2);
  for (const m of marks) {
    assert.equal(m.reason, "gone");
    assert.equal(m.permanent, 0);
    assert.equal(m.decided_by, "pipeline");
  }
});

test("one bench keeps the card — the gate that killed the looser rule", () => {
  const { outingId } = makeOuting("Burg Steinhilben", GONE);
  addCompanion(outingId, "bench", "supporting", 29);
  const { doomed, spared } = retireVanishedEmpty(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.equal(status(outingId), "published");
  assert.deepEqual(
    spared.map((s) => s.because),
    ["has a companion nearby"],
  );
});

test("a picture or a payoff tag keeps it too", () => {
  const withPicture = makeOuting("Burg Genkingen", GONE).outingId;
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, created_at)
     VALUES (?, 'wikimedia', 'https://example.invalid/x.jpg', 'free', '2026-01-01')`,
  ).run(withPicture);

  const withPayoff = makeOuting("Burg Schorren", GONE).outingId;
  // The payoff vocabulary is seeded by the migrations, so the tag is looked up rather than
  // inserted — a second copy of `hoehle` would not be the tag anything else reads.
  const hoehle = db.prepare("SELECT id FROM tag WHERE kind = 'payoff' AND key = 'hoehle'").get() as
    | { id: number }
    | undefined;
  assert.ok(hoehle, "the payoff vocabulary should be seeded by the migrations");
  db.prepare(
    "INSERT INTO outing_tag (outing_id, tag_id, evidence) VALUES (?, ?, 'kind evidence')",
  ).run(withPayoff, hoehle.id);

  const { doomed, spared } = retireVanishedEmpty(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.deepEqual(spared.map((s) => s.because).sort(), ["has a payoff", "has a picture"]);
});

test("the register naming a Graben keeps a card that is otherwise empty", () => {
  const { outingId } = makeOuting(
    "Burgruine Döffingen",
    "Westlich des Ortes weist der Flurname auf eine abgegangene Burg hin. Im Gelände zeigen " +
      "sich noch im Relief erkennbare Wall- und Grabenbefunde.",
  );
  const { doomed, spared } = retireVanishedEmpty(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.equal(status(outingId), "published");
  assert.equal(spared[0]?.because, "names something on the ground");
});

test("the pipeline never retires an outing the family has decided about", () => {
  // A human name layer, and a visit on a second row: both are the family's answer and both
  // outrank this rule (CLAUDE.md, "the pipeline never overwrites a human field layer").
  const named = makeOuting("Burg Hohloch", GONE, {
    fieldLayers: '{"name":"human","summary":"harvested"}',
  }).outingId;
  const visited = makeOuting("Ranzenburg", GONE).outingId;
  db.prepare(
    "INSERT INTO visit (household_id, outing_id, visited_on, rating, created_at) VALUES (1, ?, '2026-05-01', 5, '2026-05-01')",
  ).run(visited);

  const { stats, doomed, spared } = retireVanishedEmpty(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.equal(stats.humanProtected, 2);
  assert.equal(status(named), "published");
  assert.equal(status(visited), "published");
  assert.deepEqual(
    spared.map((s) => s.evidence).sort(),
    ["human field: name", "visited"],
  );
});

test("a dry run writes nothing", () => {
  const { outingId } = makeOuting("Wasserburg Asenheim", GONE);
  const { doomed, stats } = retireVanishedEmpty(db);
  assert.equal(doomed.length, 1);
  assert.equal(stats.applied, false);
  assert.equal(status(outingId), "published");
  assert.equal((db.prepare("SELECT count(*) AS n FROM exclusion").get() as { n: number }).n, 0);
});

test("a rejected row is out of the population, so its exclusion key is never rewritten", () => {
  const { outingId } = makeOuting("Burg Hohloch", GONE, { status: "rejected" });
  const { doomed } = retireVanishedEmpty(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.equal(status(outingId), "rejected");
});

test("a summary that says nothing about being gone is not this rule's business", () => {
  const { outingId } = makeOuting(
    "Burg Hohenzollern",
    "Die Burg Hohenzollern liegt auf dem 855 m hohen Hohenzollern bei Hechingen.",
  );
  const { stats, doomed } = retireVanishedEmpty(db, { apply: true });
  assert.equal(stats.saysGone, 0);
  assert.equal(doomed.length, 0);
  assert.equal(status(outingId), "published");
});
