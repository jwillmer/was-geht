import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { normalizeName } from "../lib/geo.ts";
import { clusterAnchors } from "./stages/cluster.ts";
import {
  baseOutingName,
  nameProvenance,
  qualifiedOutingName,
  qualifyOutingNames,
} from "./stages/names-qualify.ts";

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

function makeOuting(
  name: string,
  opts: {
    municipality?: string | null;
    status?: string;
    fieldLayers?: string;
    lat?: number;
    lon?: number;
  } = {},
): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, municipality, status,
                         discovery, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'u0v9xyz', ?, ?, 'anchor', ?, '2026-01-01', '2026-01-01')`,
  ).run(
    id,
    `outing-${id}`,
    name,
    normalizeName(name),
    opts.lat ?? 48.47,
    opts.lon ?? 9.23,
    opts.municipality === undefined ? "Eningen unter Achalm" : opts.municipality,
    opts.status ?? "published",
    opts.fieldLayers ?? '{"name":"harvested","lat":"harvested","lon":"harvested"}',
  );
  return id;
}

const nameOf = (id: number): string =>
  (db.prepare("SELECT name FROM outing WHERE id = ?").get(id) as { name: string }).name;

const rowOf = (id: number): { name: string; name_norm: string; slug: string; field_layers: string } =>
  db.prepare("SELECT name, name_norm, slug, field_layers FROM outing WHERE id = ?").get(id) as {
    name: string;
    name_norm: string;
    slug: string;
    field_layers: string;
  };

// --------------------------------------------------------------- the pure predicate

test("qualifiedOutingName appends the municipality", () => {
  assert.equal(qualifiedOutingName("Grabhügel", "Neustetten"), "Grabhügel (Neustetten)");
});

test("a NULL or blank municipality declines rather than inventing one", () => {
  assert.equal(qualifiedOutingName("Grabhügel", null), null);
  assert.equal(qualifiedOutingName("Grabhügel", "   "), null);
});

test("a name that already carries a qualifier is left alone — this is what makes it idempotent", () => {
  assert.equal(qualifiedOutingName("Grabhügel (Neustetten)", "Neustetten"), null);
  // Upstream's own disambiguation counts too, even when it names something else entirely.
  assert.equal(qualifiedOutingName("Ruine Limburg (Schwäbische Alb)", "Weilheim an der Teck"), null);
});

test("a name that already names its municipality is left alone", () => {
  assert.equal(qualifiedOutingName("Waldspielplatz Grafenberg", "Grafenberg"), null);
  // The whole municipality, when it is one short word the token test would drop as filler.
  assert.equal(qualifiedOutingName("Tiergarten Ulm", "Ulm"), null);
  // The distinctive word of a long one.
  assert.equal(qualifiedOutingName("Freibad Kirchheim", "Kirchheim unter Teck"), null);
});

test("administrative filler in a municipality never counts as the name naming it", () => {
  // `an`, `der` and `bad` are shorter than the four-character floor, so a Grillplatz called
  // after a guild is not mistaken for one that already says it is in Bissingen.
  assert.equal(
    qualifiedOutingName("Grillplatz der Deifelzunft", "Bissingen an der Teck"),
    "Grillplatz der Deifelzunft (Bissingen an der Teck)",
  );
  assert.equal(qualifiedOutingName("Wasserfall", "Bad Urach"), "Wasserfall (Bad Urach)");
});

test("baseOutingName strips only a trailing qualifier", () => {
  assert.equal(baseOutingName("Grabhügel (Neustetten)"), "Grabhügel");
  assert.equal(baseOutingName("Grabhügel"), "Grabhügel");
  assert.equal(baseOutingName("Kneipp- (Wasser) Anlage"), "Kneipp- (Wasser) Anlage");
});

test("nameProvenance reads the layer, and an unreadable blob is not permission", () => {
  assert.equal(nameProvenance('{"name":"human"}'), "human");
  assert.equal(nameProvenance('{"name":"harvested"}'), "pipeline");
  assert.equal(nameProvenance("{}"), "pipeline");
  assert.equal(nameProvenance("not json"), "unreadable");
  assert.equal(nameProvenance("null"), "unreadable");
});

// --------------------------------------------------------------- the stage

test("a name shared with another visible outing elsewhere is qualified", () => {
  const a = makeOuting("Waldspielplatz", { municipality: "Dettingen an der Erms" });
  const b = makeOuting("Waldspielplatz", { municipality: "Pfullingen" });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(stats.renamed, 2);
  assert.equal(stats.renamedPublished, 2);
  assert.equal(nameOf(a), "Waldspielplatz (Dettingen an der Erms)");
  assert.equal(nameOf(b), "Waldspielplatz (Pfullingen)");
});

test("a unique name is never qualified, however short", () => {
  const id = makeOuting("Nebelhöhle", { municipality: "Sonnenbühl" });
  const { stats } = qualifyOutingNames(db, { apply: true });
  assert.equal(stats.ambiguous, 0);
  assert.equal(stats.renamed, 0);
  assert.equal(nameOf(id), "Nebelhöhle");
});

test("a group entirely inside one municipality is declined — the qualifier would qualify nothing", () => {
  const a = makeOuting("Pfullinger Sagenweg", { municipality: "Pfullingen" });
  const b = makeOuting("Pfullinger Sagenweg", { municipality: "Pfullingen" });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(stats.ambiguous, 2);
  assert.equal(stats.renamed, 0);
  assert.equal(stats.declined["every namesake is in the same municipality"], 2);
  assert.equal(nameOf(a), "Pfullinger Sagenweg");
  assert.equal(nameOf(b), "Pfullinger Sagenweg");
});

test("an unknown municipality inside the group counts as somewhere else", () => {
  const known = makeOuting("Wildgehege", { municipality: "Trochtelfingen" });
  const unknown = makeOuting("Wildgehege", { municipality: null, status: "candidate" });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(nameOf(known), "Wildgehege (Trochtelfingen)");
  assert.equal(nameOf(unknown), "Wildgehege");
  assert.equal(stats.declined["no municipality"], 1);
});

test("a human name layer is never overwritten", () => {
  const mine = makeOuting("Grillplatz", { municipality: "Reutlingen" });
  const theirs = makeOuting("Grillplatz", {
    municipality: "Metzingen",
    fieldLayers: '{"name":"human"}',
  });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(nameOf(mine), "Grillplatz (Reutlingen)");
  assert.equal(nameOf(theirs), "Grillplatz");
  assert.equal(stats.declined["a human set this name"], 1);
});

test("field_layers that will not parse is treated as off-limits, not as permission", () => {
  makeOuting("Grillplatz", { municipality: "Reutlingen" });
  const broken = makeOuting("Grillplatz", { municipality: "Metzingen", fieldLayers: "{oops" });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(nameOf(broken), "Grillplatz");
  assert.equal(stats.declined["field_layers will not parse"], 1);
});

test("rejected outings are outside the population — their name is an exclusion key", () => {
  const live = makeOuting("Burgstall", { municipality: "Hayingen" });
  const dead = makeOuting("Burgstall", { municipality: "Zwiefalten", status: "rejected" });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(stats.considered, 1);
  assert.equal(stats.ambiguous, 0);
  assert.equal(nameOf(live), "Burgstall");
  assert.equal(nameOf(dead), "Burgstall");
});

test("a dry run writes nothing", () => {
  const a = makeOuting("Grillhütte", { municipality: "Lichtenstein" });
  makeOuting("Grillhütte", { municipality: "Engstingen" });
  const { stats, renamed } = qualifyOutingNames(db);

  assert.equal(stats.applied, false);
  assert.equal(renamed.length, 2);
  assert.equal(nameOf(a), "Grillhütte");
});

test("running twice is a no-op the second time", () => {
  const a = makeOuting("Grabhügel", { municipality: "Neustetten" });
  const b = makeOuting("Grabhügel", { municipality: "Rottenburg am Neckar" });

  const first = qualifyOutingNames(db, { apply: true }).stats;
  assert.equal(first.renamed, 2);

  const second = qualifyOutingNames(db, { apply: true }).stats;
  assert.equal(second.renamed, 0);
  assert.equal(second.declined["already carries a qualifier"], 2);
  assert.equal(nameOf(a), "Grabhügel (Neustetten)");
  assert.equal(nameOf(b), "Grabhügel (Rottenburg am Neckar)");
});

test("a newcomer joins the group its qualified namesakes came from", () => {
  makeOuting("Waldspielplatz", { municipality: "Dettingen an der Erms" });
  makeOuting("Waldspielplatz", { municipality: "Pfullingen" });
  qualifyOutingNames(db, { apply: true });

  // Grouping on the BASE name is what keeps this working: by now no row is called plain
  // `Waldspielplatz`, so a stored-name group would read the newcomer as unique.
  const late = makeOuting("Waldspielplatz", { municipality: "Sonnenbühl" });
  const { stats } = qualifyOutingNames(db, { apply: true });
  assert.equal(stats.renamed, 1);
  assert.equal(nameOf(late), "Waldspielplatz (Sonnenbühl)");
});

test("the slug is never touched, and name_norm and the layer follow the new name", () => {
  const id = makeOuting("Grabhügel", { municipality: "Neustetten" });
  makeOuting("Grabhügel", { municipality: "Pfullingen" });
  const before = rowOf(id).slug;

  qualifyOutingNames(db, { apply: true });

  const after = rowOf(id);
  assert.equal(after.slug, before);
  assert.equal(after.name_norm, "grabhuegel neustetten");
  assert.equal(JSON.parse(after.field_layers).name, "computed");
});

test("the rename is reported before it is applied, with the namesake count as its evidence", () => {
  makeOuting("Grillplatz", { municipality: "Reutlingen" });
  makeOuting("Grillplatz", { municipality: "Metzingen" });
  makeOuting("Grillplatz", { municipality: "Pfullingen" });
  const { renamed } = qualifyOutingNames(db);

  assert.equal(renamed.length, 3);
  assert.deepEqual(
    renamed.map((r) => r.namesakes),
    [3, 3, 3],
  );
  assert.equal(renamed[0]!.from, "Grillplatz");
  assert.equal(renamed[0]!.to, "Grillplatz (Reutlingen)");
});

test("rows still sharing a name after the pass are counted rather than qualified twice", () => {
  makeOuting("Grillplatz", { municipality: "Stuttgart" });
  makeOuting("Grillplatz", { municipality: "Stuttgart" });
  makeOuting("Grillplatz", { municipality: "Metzingen" });
  const { stats } = qualifyOutingNames(db, { apply: true });

  assert.equal(stats.renamed, 3);
  assert.equal(stats.stillSharingAName, 2);
});

// --------------------------------------------------------------- the harvest-time half

/** One named anchor POI, the shape `cluster` seeds an outing from. */
function makeAnchor(name: string, lat: number, lon: number): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, ?, ?, ?, ?, 'cave', 1, '{}', 'ODbL', 'OSM',
             '2026-01-01', '2026-01-01')`,
  ).run(id, `node/${id}`, name, normalizeName(name), lat, lon, "u0v9xyz");
  return id;
}

test("re-clustering keeps a qualifier the stage wrote", () => {
  makeAnchor("Grabhügel", 48.47, 9.23);
  clusterAnchors(db);
  const id = (db.prepare("SELECT id FROM outing").get() as { id: number }).id;
  db.prepare("UPDATE outing SET municipality = 'Neustetten' WHERE id = ?").run(id);
  db.prepare(
    "UPDATE outing SET name = ?, name_norm = ? WHERE id = ?",
  ).run("Grabhügel (Neustetten)", normalizeName("Grabhügel (Neustetten)"), id);

  clusterAnchors(db);

  assert.equal(nameOf(id), "Grabhügel (Neustetten)");
  assert.equal(rowOf(id).name_norm, "grabhuegel neustetten");
});

test("re-clustering restores the harvested name when the qualifier no longer follows from it", () => {
  const poiId = makeAnchor("Grabhügel", 48.47, 9.23);
  clusterAnchors(db);
  const id = (db.prepare("SELECT id FROM outing").get() as { id: number }).id;
  db.prepare("UPDATE outing SET municipality = 'Neustetten', name = 'Grabhügel (Neustetten)' WHERE id = ?").run(id);

  // The POI was renamed upstream, so the stored name is no longer this name plus this
  // municipality — the composition is stale and clustering hands the question back.
  db.prepare("UPDATE poi SET name = 'Grabhügel Nord' WHERE id = ?").run(poiId);
  clusterAnchors(db);

  assert.equal(nameOf(id), "Grabhügel Nord");
});

test("re-clustering never overwrites a human name", () => {
  const poiId = makeAnchor("Grabhügel", 48.47, 9.23);
  clusterAnchors(db);
  const id = (db.prepare("SELECT id FROM outing").get() as { id: number }).id;
  db.prepare(
    `UPDATE outing SET name = 'Der Hügel hinterm Kindergarten',
                       name_norm = 'der huegel hinterm kindergarten',
                       field_layers = json_set(field_layers, '$.name', 'human')
      WHERE id = ?`,
  ).run(id);

  db.prepare("UPDATE poi SET name = 'Grabhügel Nord' WHERE id = ?").run(poiId);
  clusterAnchors(db);

  assert.equal(nameOf(id), "Der Hügel hinterm Kindergarten");
  assert.equal(rowOf(id).name_norm, "der huegel hinterm kindergarten");
});
