import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { normalizeName } from "../lib/geo.ts";
import type { Admission } from "./admission.ts";
import { setFacts } from "./facts.ts";
import { getOuting, listOutings } from "./outings.ts";
import { publicPlace } from "./public.ts";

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

type Place = {
  name: string;
  /** The anchor's kind; none for a place added by hand. */
  kind?: string;
  tags?: Record<string, string>;
  summary?: string;
  adult?: number;
  child?: number;
  note?: string;
  /** Another point of interest: its kind and how far away it is. */
  beside?: [string, number];
  /** ... its own name and tags, when they matter. */
  besideName?: string;
  besideTags?: Record<string, string>;
};

let nextId = 1;

function addPlace(db: DatabaseSync, p: Place): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', 20, '2026-01-01', '2026-01-01')`,
  ).run(id, `ort-${id}`, p.name, normalizeName(p.name), p.summary ?? null);
  db.prepare("INSERT INTO outing_facts (outing_id, cost_adult_cents, cost_child_cents, cost_note) VALUES (?, ?, ?, ?)")
    .run(id, p.adult ?? null, p.child ?? null, p.note ?? null);
  const poi = (kind: string, role: string, distance: number, tags: Record<string, string>, name: string | null = null): void => {
    const poiId = Number(
      db.prepare(
        `INSERT INTO poi (source_kind, external_id, lat, lon, geohash7, name, kind, tags, licence, attribution,
                          first_seen_at, last_seen_at)
         VALUES ('osm', ?, 48.47, 9.23, 'u0v9abc', ?, ?, ?, 'ODbL', 'OSM', '2026-01-01', '2026-01-01')`,
      ).run(`node/${id}-${role}`, name, kind, JSON.stringify(tags)).lastInsertRowid,
    );
    db.prepare("INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, ?, ?)")
      .run(id, poiId, role, distance);
  };
  if (p.kind) poi(p.kind, "anchor", 0, p.tags ?? {});
  if (p.beside) poi(p.beside[0], "payoff", p.beside[1], p.besideTags ?? {}, p.besideName ?? null);
  return id;
}

const cases: Array<[Admission, Place]> = [
  // Recorded, by the facts or by the OSM element itself.
  ["free", { name: "Museum im Adler", kind: "museum", adult: 0, child: 0 }],
  ["free", { name: "Turm", kind: "obs_tower", tags: { fee: "no" } }],
  ["free", { name: "Kletterwald", kind: "climb_park", note: "Eintritt frei" }],
  ["price", { name: "Waldspielplatz", kind: "playground", adult: 450 }],
  ["price", { name: "Waldspielplatz", kind: "playground", note: "kostenpflichtig, Betrag unbekannt" }],
  ["price", { name: "Ruine", kind: "ruin", note: "Eintritt frei für Kinder, sonst 5 €" }],
  ["price", { name: "Ruine", kind: "ruin", tags: { fee: "yes" } }],
  ["price", { name: "Ruine", kind: "ruin", note: "Kinder 0 €, Erwachsene 5 €" }],
  ["price", { name: "Ruine", kind: "ruin", child: 0, note: "Erwachsene 5 €" }],
  ["free", { name: "Ruine", kind: "ruin", note: "0,00 €" }],
  // The place's own OSM element, beside its Wikidata anchor.
  ["price", { name: "Roßbergturm (Gönningen)", kind: "obs_tower", beside: ["obs_tower", 1], besideName: "Roßbergturm", besideTags: { fee: "yes" } }],
  ["free", { name: "Uhlbergturm", kind: "obs_tower", beside: ["obs_tower", 3], besideName: "Uhlbergturm", besideTags: { fee: "no" } }],
  ["open_ground", { name: "Waldspielplatz", kind: "playground", beside: ["toilets", 20], besideTags: { fee: "yes" } }],
  // Something is recorded, but not whether we get in for nothing.
  ["unknown", { name: "Waldspielplatz", kind: "playground", note: "Spende" }],
  ["unknown", { name: "Waldspielplatz", kind: "playground", note: "Parken kostenlos" }],
  ["unknown", { name: "Waldspielplatz", kind: "playground", note: "kostenlos für Kinder" }],
  ["unknown", { name: "Waldspielplatz", kind: "playground", child: 0 }],
  ...["Mit AlbCard kostenlos", "Donnerstags Eintritt frei", "Kein Eintrittspreis bekannt", "Kinder 0 €"].map(
    (note): [Admission, Place] => ["unknown", { name: "Ruine", kind: "ruin", note }],
  ),
  // Nothing recorded, and a till is usual.
  ["usually_charged", { name: "Freibad Markwasen", kind: "water_park" }],
  ["usually_charged", { name: "Freibad am Mühlweg", kind: "water_park" }],
  ["usually_charged", { name: "Hallenbad Altbach", kind: "water_park" }],
  ["usually_charged", { name: "Donaubad Sigmaringen", kind: "swimming" }],
  ["usually_charged", { name: "MineralTherme Bad Boll" }],
  ["usually_charged", { name: "Wilhelma", kind: "zoo" }],
  ["usually_charged", { name: "Freilichtmuseum Beuren", kind: "museum" }],
  ["usually_charged", { name: "Minigolf Metzingen", kind: "minigolf" }],
  ["usually_charged", { name: "Kletterwald Laichingen", kind: "climb_park" }],
  ["usually_charged", { name: "Sommerrodelbahn Donnstetten", kind: "restaurant" }],
  ["usually_charged", { name: "Stuttgarter Fernsehturm", kind: "obs_tower" }],
  ["usually_charged", { name: "Nebelhöhle", kind: "cave", summary: "Die Nebelhöhle ist eine Tropfsteinhöhle." }],
  ["usually_charged", { name: "Tiefenhöhle", kind: "cave", tags: { wikidata_class: "Q1435994" } }],
  // Nothing recorded, and nobody can put a till there.
  ["open_ground", { name: "Waldspielplatz Kapf", kind: "playground" }],
  ["open_ground", { name: "Uracher Wasserfall", kind: "waterfall" }],
  ["open_ground", { name: "Ruine Achalm", kind: "castle" }],
  ["open_ground", { name: "Burg Wildenau", kind: "castle", summary: "Im Wald liegen die Überreste der Burg." }],
  ["open_ground", { name: "Wildgehege Entringen", kind: "zoo", tags: { zoo: "enclosure" } }],
  ["open_ground", { name: "Augstbergturm", kind: "obs_tower", tags: { opening_hours: "24/7" } }],
  ["open_ground", { name: "Nebelhöhlenweg", kind: "named_feature" }],
  ["open_ground", { name: "Kneippanlage (Bad Urach)", kind: "named_feature" }],
  // In doubt.
  ["unknown", { name: "Olgahöhle", kind: "cave", summary: "Die größte Kalktuffhöhle Deutschlands." }],
  ["unknown", { name: "Parkplatz Wimsener Höhle", kind: "named_feature" }],
  ["unknown", { name: "Schloss Lichtenstein", kind: "palace" }],
  ["unknown", { name: "Schloss Urach", kind: "castle", summary: "Auf den Resten einer Wasserburg errichtet." }],
  ["unknown", { name: "Burg Hohenneuffen", kind: "castle", summary: "Die Ruine einer Höhenburg.", beside: ["restaurant", 40] }],
  ["unknown", { name: "Burg Teck", kind: "castle", summary: "Auf der Ruine steht ein Wanderheim." }],
  ["unknown", { name: "Uhlbergturm", kind: "obs_tower" }],
  ["unknown", { name: "Aileswasensee", kind: "lake", summary: "Ein Badesee." }],
  ["unknown", { name: "Ziegen", kind: "wildlife" }],
  ["unknown", { name: "Spielplatz am Römerkeller", kind: "playground", beside: ["museum", 30] }],
  ["unknown", { name: "Spielplatz", kind: "playground", tags: { access: "customers" } }],
  ["unknown", { name: "Burg Hohenneuffen", kind: "ruin", beside: ["restaurant", 40] }],
  ["unknown", { name: "Burg Teck", kind: "ruin", beside: ["hut", 10] }],
  ["unknown", { name: "Badesee Nord", kind: "lake" }],
  ["unknown", { name: "Indoorspielplatz Rasselbande", kind: "playground" }],
  ["unknown", { name: "Rasselbande", kind: "playground", tags: { indoor: "yes" } }],
  ["unknown", { name: "Ruine", kind: "ruin", beside: ["viewpoint", 40], besideTags: { fee: "yes" } }],
  ["unknown", { name: "Etwas ganz Neues" }],
];

test("a place is called free only where that is recorded, and open ground never holds a till", () => {
  const db = freshDb();
  const expected = new Map(cases.map(([admission, p]) => [addPlace(db, p), { admission, p }]));
  const listed = listOutings(db, HOUSEHOLD_USER_ID, { limit: 1000 });
  assert.equal(listed.length, cases.length);
  for (const o of listed) {
    const { admission, p } = expected.get(o.id)!;
    assert.equal(o.admission, admission, JSON.stringify(p));
    // The open data says the same about the same place.
    assert.equal(publicPlace(db, o.id)!.admission, admission, JSON.stringify(p));
  }
});

test("a till further away than the place itself does not count against it", () => {
  const db = freshDb();
  const id = addPlace(db, { name: "Waldspielplatz", kind: "playground", beside: ["museum", 400] });
  assert.equal(getOuting(db, HOUSEHOLD_USER_ID, id)!.admission, "open_ground");
});

test("the family's own answer decides for them, and never leaves the house", () => {
  const db = freshDb();
  const id = addPlace(db, { name: "Freibad Markwasen", kind: "water_park" });
  setFacts(db, HOUSEHOLD_USER_ID, id, { cost_adult_cents: 0 });
  assert.equal(getOuting(db, HOUSEHOLD_USER_ID, id)!.admission, "free");
  assert.equal(publicPlace(db, id)!.admission, "usually_charged");
});
