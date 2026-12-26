import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { normalizeName } from "../lib/geo.ts";
import {
  type AnchorRow,
  clusterAnchors,
  derivedTags,
  isResidenceCastle,
  LEGACY_CLUSTER_EVIDENCE,
} from "./stages/cluster.ts";
import { repairTags } from "./stages/tags-repair.ts";
import { payoffFromName } from "./taxonomy.ts";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { isMemorialOfViolence } from "../core/memorial.ts";
import { countOutings, listOutings } from "../core/outings.ts";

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

// 1 m of latitude is ~1/111 000 degree.
const BASE = { lat: 48.47, lon: 9.23 };
let nextPoi = 1;
function poi(
  kind: string,
  name: string | null,
  metresNorth: number,
  tags: Record<string, string> = {},
): AnchorRow {
  const id = nextPoi++;
  return {
    id,
    source_kind: "osm",
    external_id: `n${id}`,
    name,
    name_norm: name ? normalizeName(name) : null,
    lat: BASE.lat + metresNorth / 111_000,
    lon: BASE.lon,
    kind,
    tags: JSON.stringify(tags),
  };
}

const keys = (d: { tags: Map<string, string> }) => [...d.tags.keys()].sort();

test("an unnamed tower down the road does not give a museum a view or a wall to climb", () => {
  const museum = poi("museum", "Heimatmuseum Eningen", 0);
  const tower = poi("hist_tower", null, 381);
  assert.deepEqual(keys(derivedTags(museum, [museum, tower])), []);
});

test("an unnamed waterfall 171 m off is not water at the cloister", () => {
  const cloister = poi("monastery", "Klarissenkloster Pfullingen", 0);
  const fall = poi("waterfall", null, 171);
  assert.deepEqual(keys(derivedTags(cloister, [cloister, fall])), []);
});

test("a named neighbour on the same site lends its kind, and the evidence says which one", () => {
  const castle = poi("castle", "Burg Wildenau", 0);
  const ruin = poi("ruin", "Burgruine Wildenau", 22);
  const d = derivedTags(castle, [castle, ruin]);
  assert.deepEqual(keys(d), ["aussicht", "burg", "klettern", "verstecken"]);
  assert.match(d.tags.get("verstecken")!, /kind ruin of "Burgruine Wildenau" at 22 m/);
  assert.match(d.tags.get("klettern")!, /kind castle of "Burg Wildenau" \(main place\)/);
});

test("a named Wasserspielplatz 500 m off is a different outing, not water at the castle", () => {
  const castle = poi("castle", "Burg X", 0);
  const play = poi("playground", "Wasserspielplatz X", 500);
  const d = derivedTags(castle, [castle, play]);
  assert.ok(!d.tags.has("wasser") && !d.tags.has("rutschen"));
});

test("a palace, a manor, a hunting lodge offer no climbing and no view", () => {
  for (const [name, tags] of [
    ["Schloss Kirchentellinsfurt", { castle_type: "stately" }],
    ["Herrenhaus", { castle_type: "manor" }],
    ["Jagdschloss Pfullingen", {}],
  ] as const) {
    const p = poi("castle", name, 0, tags);
    assert.deepEqual(keys(derivedTags(p, [p])), [], name);
  }
});

test("a fortress and a castle of unknown type keep both, and get the Burg theme", () => {
  for (const tags of [{ castle_type: "fortress" }, { castle_type: "defensive;stately" }, {}]) {
    const p = poi("castle", "Burg Hohenneuffen", 0, tags);
    assert.deepEqual(keys(derivedTags(p, [p])), ["aussicht", "burg", "klettern"]);
  }
});

test("a memorial of violence never offers play, and is look-at-only", () => {
  const memorial = poi("castle", "Tötungsanstalt Grafeneck", 0);
  const d = derivedTags(memorial, [memorial]);
  assert.equal(d.memorial, true);
  assert.ok(!d.tags.has("klettern"));
  const tagged = poi("ruin", "Steinhaus", 0, { historic: "memorial", memorial: "concentration_camp" });
  const d2 = derivedTags(tagged, [tagged]);
  assert.equal(d2.memorial, true);
  assert.ok(!d2.tags.has("klettern") && !d2.tags.has("verstecken"));
});

test("theme tags follow the anchor kind", () => {
  const mine = poi("mine", "Besucherbergwerk Tiefer Stollen", 0);
  assert.ok(derivedTags(mine, [mine]).tags.has("bergwerk"));
  const geo = poi("geotope", "Sauerbrunnen", 0);
  assert.ok(derivedTags(geo, [geo]).tags.has("geologie"));
});

// ---------------------------------------------------------------------------- repair

let db: Db;
beforeEach(() => {
  db = freshDb();
});

function seedOuting(id: number, main: AnchorRow, others: AnchorRow[], tagKeys: string[]): void {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         look_at_only, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'u0v9xyz', 'published', 'anchor', 0, '{"name":"human"}',
             '2026-01-01', '2026-01-01')`,
  ).run(id, `o-${id}`, main.name, main.name_norm, main.lat, main.lon);
  for (const p of [main, ...others]) {
    db.prepare(
      `INSERT INTO poi (id, source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                        is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
       VALUES (?, 'osm', ?, ?, ?, ?, ?, 'u0v9xyz', ?, 1, ?, 'ODbL', 'OSM',
               '2026-01-01', '2026-01-01')`,
    ).run(p.id, p.external_id, p.name, p.name_norm, p.lat, p.lon, p.kind, p.tags);
    db.prepare(
      `INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, ?, 0)`,
    ).run(id, p.id, p === main ? "anchor" : "payoff");
  }
  for (const k of tagKeys) {
    db.prepare(
      `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
       SELECT ?, id, 70, ? FROM tag WHERE key = ?`,
    ).run(id, LEGACY_CLUSTER_EVIDENCE, k);
  }
}

const tagsOf = (id: number) =>
  (
    db
      .prepare(
        `SELECT t.key FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
          WHERE ot.outing_id = ? ORDER BY t.key`,
      )
      .all(id) as Array<{ key: string }>
  ).map((r) => r.key);

test("repair drops the borrowed tags, keeps a hand-set one, and leaves the card's id and layers", () => {
  const museum = poi("museum", "Heimatmuseum Eningen", 0);
  seedOuting(10, museum, [poi("hist_tower", null, 381)], ["klettern", "aussicht"]);
  db.prepare(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT 10, id, 100, NULL FROM tag WHERE key = 'tiere'`,
  ).run();

  const dry = repairTags(db);
  assert.deepEqual(dry.counts.get("klettern"), [1, 0]);
  assert.deepEqual(tagsOf(10), ["aussicht", "klettern", "tiere"], "a dry run writes nothing");

  repairTags(db, { apply: true });
  assert.deepEqual(tagsOf(10), ["tiere"], "the hand-set tag survives");
  const row = db.prepare("SELECT look_at_only, field_layers FROM outing WHERE id = 10").get() as {
    look_at_only: number;
    field_layers: string;
  };
  assert.equal(row.look_at_only, 0, "a hand-set payoff still counts");
  assert.equal(row.field_layers, '{"name":"human"}');
});

test("repair adds the theme, makes a residence look-at-only, and is idempotent", () => {
  const palace = poi("castle", "Jagdschloss Pfullingen", 0);
  seedOuting(20, palace, [], ["klettern", "aussicht"]);
  const ruin = poi("ruin", "Ruine Hohenurach", 0);
  seedOuting(21, ruin, [], ["klettern", "verstecken"]);

  const first = repairTags(db, { apply: true });
  assert.deepEqual(tagsOf(20), []);
  assert.deepEqual(tagsOf(21), ["burg", "klettern", "verstecken"]);
  assert.equal(
    (db.prepare("SELECT look_at_only FROM outing WHERE id = 20").get() as { look_at_only: number })
      .look_at_only,
    1,
  );
  assert.equal(first.stats.changedOutings, 2);

  const second = repairTags(db, { apply: true });
  assert.equal(second.stats.changedOutings, 0);
  assert.equal(second.stats.tagsAdded + second.stats.tagsRemoved, 0);
});

// ------------------------------------------------------------------ name evidence, 2026-11-26

test("a neighbour's NAME speaks only on the same site; the main place's own name always does", () => {
  const museum = poi("museum", "Porsche Museum", 0);
  const far = poi("climb_park", "Waldklettergarten", 703);
  assert.ok(!derivedTags(museum, [museum, far]).tags.has("klettern"));
  const near = poi("playground", "Waldklettergarten", 80);
  assert.ok(derivedTags(museum, [museum, near]).tags.has("klettern"));
  const own = poi("named_feature", "Kletterwald Pfullingen", 0);
  assert.ok(derivedTags(own, [own]).tags.has("klettern"));
});

test("a short name part never matches inside an unrelated word", () => {
  const none = (name: string, tag: string) =>
    assert.ok(!payoffFromName(normalizeName(name)).includes(tag), `${name} must not give ${tag}`);
  none("Vogelbeobachtungsplattform am Neckar (Kirchentellinsfurt)", "wasser");
  none("Seelsorgezentrum", "wasser");
  none("Museen der Stadt", "wasser");
  none("Chaussee Platz", "wasser");
  none("Sturm-Denkmal", "aussicht");
  none("Sandhausen", "buddeln");
  none("Gesandtenhaus", "buddeln");
  none("Versagen-Mahnmal", "verstecken");
  none("Westfelsenhof", "klettern");
});

test("the same parts still match as a word or a compound's head", () => {
  const has = (name: string, tag: string) =>
    assert.ok(payoffFromName(normalizeName(name)).includes(tag), `${name} must give ${tag}`);
  for (const n of ["Badesee Kirchentellinsfurt", "Erlebnisbach", "Kneippanlage"]) has(n, "wasser");
  for (const n of ["Aussichtsturm Roßberg", "Daimlerturm", "Bismarckturm"]) has(n, "aussicht");
  for (const n of ["Felsenmeer", "Hohler Fels", "Rotfels"]) has(n, "klettern");
  for (const n of ["Sandkasten am Wald", "Sandspielplatz", "Buddelplatz"]) has(n, "buddeln");
  for (const n of ["Sagenweg", "Sagenpfad Pfullingen", "Sagen der Alb"]) has(n, "verstecken");
});

test("a memorial of violence gets no payoff, theme or view at all", () => {
  const memorial = poi("named_feature", "Tötungsanstalt Grafeneck", 0);
  const castle = poi("castle", "Grafeneck", 39);
  const d = derivedTags(memorial, [memorial, castle]);
  assert.equal(d.memorial, true);
  assert.deepEqual(keys(d), []);
});

// ------------------------------------------------------------- the text search meets the themes

test("q=Burg finds a ruin by the burg theme the repair wrote; a memorial is found by its name and never suggested", () => {
  seedOuting(30, poi("ruin", "Hohenurach", 0), [], ["klettern"]);
  seedOuting(31, poi("castle", "Tötungsanstalt Grafeneck", 0), [], ["klettern", "aussicht"]);
  repairTags(db, { apply: true });
  db.exec("UPDATE outing SET drive_minutes = 20");

  const found = (filter: Record<string, unknown>) =>
    listOutings(db, HOUSEHOLD_USER_ID, filter).map((o) => o.name);
  assert.deepEqual(found({ q: "Burg" }), ["Hohenurach"], "a tag match, not a name match");
  assert.deepEqual(found({ q: "Ruine" }), ["Hohenurach"]);
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { q: "Burg" }), 1, "the count agrees");
  assert.deepEqual(found({ q: "Grafeneck" }), ["Tötungsanstalt Grafeneck"], "whoever asks for it finds it");
  for (const stack of [{}, { maxDriveMinutes: 60 }, { payoff: ["klettern"] }, { payoff: ["aussicht"] }]) {
    assert.ok(!found(stack).includes("Tötungsanstalt Grafeneck"), JSON.stringify(stack));
  }
  assert.deepEqual(found({ q: "Grafeneck", includeLookAtOnly: true }), ["Tötungsanstalt Grafeneck"]);
});

// ------------------------------------------------------------ review fixes, 2026-11-26

test("H1: a memorial NEIGHBOUR takes nothing from the main place", () => {
  const play = poi("playground", "Waldspielplatz Linde", 0);
  const war = poi("named_feature", "Kriegerdenkmal", 55, { historic: "memorial", memorial: "war_memorial" });
  assert.ok(derivedTags(play, [play, war]).tags.has("rutschen"));
  const burg = poi("castle", "Burg Hohenneuffen", 0, { castle_type: "fortress" });
  const plaque = poi("named_feature", "Gedenktafel", 33, { historic: "memorial", memorial: "plaque" });
  assert.deepEqual(keys(derivedTags(burg, [burg, plaque])), ["aussicht", "burg", "klettern"]);
});

test("H1: a tower, a poet, a statue, a bench, a Stolperstein, a trail are not memorials of violence", () => {
  const cases: Array<[string, string, Record<string, string>]> = [
    ["obs_tower", "Bismarckturm", { historic: "memorial", memorial: "tower" }],
    ["named_feature", "Gedenkstätte Uhland", {}],
    ["named_feature", "Schillerdenkmal", { historic: "memorial", memorial: "statue" }],
    ["named_feature", "Bank", { historic: "memorial", memorial: "bench" }],
    ["named_feature", "Stolperstein", { historic: "memorial", memorial: "stolperstein" }],
    ["named_feature", "Mahnmalweg", {}],
  ];
  for (const [kind, name, tags] of cases) {
    const p = poi(kind, name, 0, tags);
    assert.equal(derivedTags(p, [p]).memorial, false, name);
  }
  const tower = poi("obs_tower", "Bismarckturm", 0, { historic: "memorial", memorial: "tower" });
  assert.ok(derivedTags(tower, [tower]).tags.has("aussicht"));
});

test("H1: a killing centre, a camp, a Nazi-victims Gedenkstätte, a war memorial as main place are", () => {
  const cases: Array<[string, string, Record<string, string>]> = [
    ["castle", "Tötungsanstalt Grafeneck", {}],
    ["named_feature", "KZ Oberer Kuhberg", {}],
    ["named_feature", "Lager", { memorial: "concentration_camp" }],
    ["named_feature", "Gedenkstätte für die Opfer des Nationalsozialismus", {}],
    ["named_feature", "Ehrenmal", { historic: "memorial", memorial: "war_memorial" }],
  ];
  for (const [kind, name, tags] of cases) {
    const p = poi(kind, name, 0, tags);
    const d = derivedTags(p, [p]);
    assert.equal(d.memorial, true, name);
    assert.deepEqual(keys(d), [], name);
  }
});

test("M4: cluster and repair agree that a payoff a named source stated keeps the card", () => {
  seedOuting(40, poi("museum", "Turmmuseum", 0), [], []);
  db.prepare(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT 40, id, 90, 'https://tuerme.example/x: Ein Kinderspielplatz.' FROM tag WHERE key = 'rutschen'`,
  ).run();
  const look = () =>
    (db.prepare("SELECT look_at_only FROM outing WHERE id = 40").get() as { look_at_only: number })
      .look_at_only;
  clusterAnchors(db);
  assert.equal(look(), 0, "cluster");
  repairTags(db, { apply: true });
  assert.equal(look(), 0, "repair");
  clusterAnchors(db);
  assert.equal(look(), 0, "cluster again");
});

test("M5: a Schloss-Ruine is a ruin; Schlössle, Wasserschloss and Residenzschloss are residences", () => {
  const castle = (name: string) => poi("castle", name, 0);
  assert.ok(isResidenceCastle({}, normalizeName("Schloss Urach")));
  assert.ok(!isResidenceCastle({}, normalizeName("Schloss-Ruine Hornberg")));
  for (const n of ["Bärenschlössle", "Wasserschloss Glatt", "Residenzschloss Ludwigsburg"]) {
    assert.ok(isResidenceCastle({}, normalizeName(n)), n);
  }
  const ruin = castle("Schloss-Ruine Hornberg");
  assert.ok(derivedTags(ruin, [ruin]).tags.has("klettern"));
});

test("M6: towers, rock names, villages and houses that are not what the word suggests", () => {
  const none = (name: string, tag: string) =>
    assert.ok(!payoffFromName(normalizeName(name)).includes(tag), `${name} must not give ${tag}`);
  for (const n of ["Wasserturm", "Kirchturm St. Peter", "Uhrturm", "Glockenturm", "Pulverturm", "Hungerturm"]) {
    none(n, "aussicht");
  }
  for (const n of ["Felsenkeller", "Felsenmühle", "Felsenweg"]) none(n, "klettern");
  for (const n of ["Steinbach", "Seebach", "Haus am See"]) none(n, "wasser");
  const has = (name: string, tag: string) =>
    assert.ok(payoffFromName(normalizeName(name)).includes(tag), `${name} must give ${tag}`);
  for (const n of ["Matschanlage", "Matschspielplatz", "Wasser-Matsch-Bereich"]) has(n, "buddeln");
  for (const n of ["Planschbecken", "Seebad Kressbronn", "Badeplatz am Neckar"]) has(n, "wasser");
});

test("L7: the repair counts outings it skipped for having no main place", () => {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         field_layers, created_at, updated_at)
     VALUES (50, 'o-50', 'Waise', 'waise', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', '{}',
             '2026-01-01', '2026-01-01')`,
  ).run();
  assert.equal(repairTags(db).stats.noMainPlace, 1);
});

test("a lake's name says water again; a house, a village and a street by a lake do not", () => {
  for (const n of ["Bärensee", "Federsee", "Blautopf", "Kleiner Mühlteich"]) {
    assert.ok(payoffFromName(normalizeName(n)).includes("wasser"), n);
  }
  for (const n of ["Haus am See", "Seebach", "Steinbach", "Seestraße"]) {
    assert.ok(!payoffFromName(normalizeName(n)).includes("wasser"), n);
  }
});

test("'Opfer' is the word, not the Opferberg", () => {
  for (const n of ["Gedenkstätte für die Opfer", "Gedenkstätte den Opfern", "NS-Opfer-Gedenkstätte"]) {
    assert.ok(isMemorialOfViolence({}, normalizeName(n)), n);
  }
  assert.ok(!isMemorialOfViolence({}, normalizeName("Gedenkstätte am Opferberg")));
});
