import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { normalizeName } from "../lib/geo.ts";
import { setFacts } from "./facts.ts";
import { countOutings, listOutings, textSearchMode } from "./outings.ts";
import { publicPlaces } from "./public.ts";
import { MEANINGS } from "./search-words.ts";

/** The words parents and grandparents type, asked the way the app and the open data ask. */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

type Place = { kind?: string; tags?: string[]; summary?: string; town?: string; drive?: number; facts?: Record<string, number> };

function corpus(places: Record<string, Place>): { db: DatabaseSync; id: (name: string) => number } {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  const ids = new Map<string, number>();
  for (const [name, p] of Object.entries(places)) {
    const id = ids.size + 1;
    ids.set(name, id);
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, summary, municipality, lat, lon, geohash7, status, discovery,
                           drive_minutes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', ?, '2026-01-01', '2026-01-01')`,
    ).run(id, `ort-${id}`, name, normalizeName(name), p.summary ?? null, p.town ?? null, p.drive ?? 20);
    for (const key of p.tags ?? []) {
      db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = ?").run(id, key);
    }
    if (p.kind) {
      const poi = db.prepare(
        `INSERT INTO poi (source_kind, external_id, lat, lon, geohash7, kind, tags, licence, attribution,
                          first_seen_at, last_seen_at)
         VALUES ('osm', ?, 48.47, 9.23, 'u0v9abc', ?, '{}', 'ODbL', 'OSM', '2026-01-01', '2026-01-01')`,
      ).run(`node/${id}`, p.kind).lastInsertRowid;
      db.prepare("INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)").run(id, poi);
    }
    const facts = Object.entries(p.facts ?? {});
    db.prepare(
      `INSERT INTO outing_facts (outing_id${facts.map(([k]) => `, ${k}`).join("")}) VALUES (?${", ?".repeat(facts.length)})`,
    ).run(id, ...facts.map(([, v]) => v));
  }
  return { db, id: (name) => ids.get(name)! };
}

const PLACES: Record<string, Place> = {
  "Freibad Ost": { kind: "water_park", tags: ["wasser"], facts: { stroller_ok: 1 } },
  "Waldspielplatz": { kind: "playground", tags: ["klettern"], facts: { shade: 1 } },
  "Echazquelle": { kind: "spring", tags: ["wasser"], summary: "Ein Bach mit Grillstelle." },
  "Wasserspielplatz Graben": { kind: "playground", facts: { shade: 1 } },
  "Ziegen (Beuren)": { kind: "zoo", tags: ["tiere"] },
  "Damwildgehege": { kind: "wildlife", tags: ["tiere"] },
  "Heimatmuseum": { kind: "museum", facts: { indoor: 1, cost_adult_cents: 0 } },
  "Freilichtmuseum": { kind: "museum", facts: { indoor: 0, cost_adult_cents: 900 }, summary: "Im Landkreis Reutlingen." },
  "Bauerloch": { kind: "cave", summary: "Nach starkem Regen läuft die Höhle voll." },
  "Sommerrodelbahn Alb": { kind: "theme_park" },
  "Alte Autobahn": { summary: "Ein verlassenes Stück in Baden und Württemberg." },
  "Haus der Geschichte Baden-Württemberg": { kind: "museum" },
  "Gartencafé": { town: "Kuchen" },
  "Lichtung am Zaun": { summary: "Ein Platz ohne Zaun.", facts: { toilets: 1 } },
  "Feuerstelle am Hang": { kind: "firepit", town: "Bad Urach" },
};

test("everyday words and whole questions find what they ask for, and claim no more", () => {
  const { db } = corpus(PLACES);
  const cases: Array<[string, string[]]> = [
    ["Schwimmbad", ["Freibad Ost"]],
    ["Baden", ["Freibad Ost"]],
    ["planschen", ["Freibad Ost", "Wasserspielplatz Graben"]],
    ["Tiere streicheln", ["Ziegen (Beuren)"]],
    ["Bach", ["Echazquelle"]],
    ["Plantschen im Schatten", ["Wasserspielplatz Graben"]],
    ["Rodeln", ["Sommerrodelbahn Alb"]],
    ["Auto", []],
    // Conditions: the recorded fact, not a text that mentions the word and not a missing record.
    ["Regen", ["Heimatmuseum"]],
    ["Wo kann man bei Regen hin?", ["Heimatmuseum"]],
    ["Was machen wir bei schlechtem Wetter mit den Enkeln?", ["Heimatmuseum"]],
    ["schattig", ["Waldspielplatz", "Wasserspielplatz Graben"]],
    ["Kinderwagen", ["Freibad Ost"]],
    ["etwas für Oma mit Rollator", ["Freibad Ost"]],
    ["kostenlos", ["Heimatmuseum"]],
    ["Kuchen", ["Gartencafé"]],
    // Nothing recorded, so nothing found: "Eis" is not in every "Landkreis".
    ["Eis", []],
    ["Was kann man mit kleinen Kindern machen?", []],
    // A word that changes the question is not dropped.
    ["Spielplatz ohne Schatten", []],
    ["ohne Toilette", []],
    ["Museum ohne Eintritt", ["Heimatmuseum"]],
    // Names stay findable, whatever their words mean elsewhere.
    ["Baden-Württemberg", ["Haus der Geschichte Baden-Württemberg"]],
    ["Haus Geschichte Baden-Württemberg", ["Haus der Geschichte Baden-Württemberg"]],
  ];
  for (const [q, want] of cases) {
    const got = listOutings(db, HOUSEHOLD_USER_ID, { q, limit: 50 }).map((o) => o.name).sort();
    assert.deepEqual(got, [...want].sort(), q);
    assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { q }), want.length, `${q}: the count agrees`);
    assert.deepEqual(publicPlaces(db, { q }).items.map((p) => p.name).sort(), got, `${q}: the open data agrees`);
  }
});

test("the answer names only the readings that brought something in", () => {
  const { db } = corpus(PLACES);
  assert.deepEqual(publicPlaces(db, { q: "Lagerfeuer Bad Urach" }).search, {
    matched: "synonym",
    read_as: [{ word: "lagerfeuer", as: "Grillstelle" }],
  });
});

test("the order is the exact name, the name, the text, the everyday word", () => {
  const { db } = corpus({
    "Grillhütte": { tags: ["feuer"], drive: 1 },
    "Lichtung": { summary: "Grillstelle mit Tischen", drive: 2 },
    "Grillstelle Nord": { drive: 3 },
    "Grillstelle": { drive: 50 },
  });
  assert.deepEqual(
    listOutings(db, HOUSEHOLD_USER_ID, { q: "Grillstelle" }).map((o) => o.name),
    ["Grillstelle", "Grillstelle Nord", "Lichtung", "Grillhütte"],
  );
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Grillstelle" }), "synonym");
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Lichtung" }), "name");
});

test("a household's own answer to a condition counts for it and not for the open data", () => {
  const { db, id } = corpus({ Lehrpfad: {} });
  setFacts(db, HOUSEHOLD_USER_ID, id("Lehrpfad"), { stroller_ok: 1 });
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { q: "Rollator" }), 1);
  assert.equal(publicPlaces(db, { q: "Rollator" }).total, 0);
});

test("every entry of the word table can match: written as names are folded, and only once", () => {
  const words = MEANINGS.flatMap((m) => m.words);
  assert.deepEqual(words.filter((w) => normalizeName(w) !== w), []);
  assert.deepEqual(words.filter((w, i) => words.indexOf(w) !== i), []);
  assert.deepEqual(MEANINGS.flatMap((m) => m.names ?? []).filter((n) => normalizeName(n) !== n), []);
});
