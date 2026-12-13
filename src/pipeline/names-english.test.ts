import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import {
  CATEGORIES,
  GERMAN_KIND,
  germanName,
  isEnglishSentence,
  repairEnglishNames,
} from "./stages/names-english.ts";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "../db/migrations");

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
    kind?: string;
    summary?: string | null;
    destOneText?: string | null;
    status?: string;
    fieldLayers?: string;
    sourceKind?: string;
  } = {},
): number {
  const outingId = nextId++;
  const poiId = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                         discovery, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 'anchor', ?, '2026-01-01', '2026-01-01')`,
  ).run(
    outingId,
    `outing-${outingId}`,
    name,
    name.toLowerCase(),
    opts.summary ?? null,
    opts.status ?? "published",
    opts.fieldLayers ?? "{}",
  );
  const tags: Record<string, string> = {};
  if (opts.destOneText != null) tags["dest_one_text"] = opts.destOneText;
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, lat, lon, geohash7, kind, is_anchor,
                      tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 1, ?, 'CC0-1.0', 'x',
             '2026-01-01', '2026-01-01')`,
  ).run(
    poiId,
    opts.sourceKind ?? "destination_one",
    `id-${poiId}`,
    name,
    opts.kind ?? "playground",
    JSON.stringify(tags),
  );
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(outingId, poiId);
  return outingId;
}

const nameOf = (id: number): string =>
  (db.prepare("SELECT name FROM outing WHERE id = ?").get(id) as { name: string }).name;
const summaryOf = (id: number): string | null =>
  (db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string | null })
    .summary;

/**
 * The German words here are a COPY of `FEATURE_LABELS` in `public/js/format.js`, and a copy
 * that nothing checks is a copy that drifts. That file is browser ESM served as a static
 * asset, so the pipeline cannot import it; this test reads it as text instead and holds the
 * two to the same word for every kind the stage can fire on.
 *
 * If this fails, the fix is to make `GERMAN_KIND` agree with `format.js` — never the reverse.
 * `format.js` is what the family reads on a card.
 */
test("the German kind words are the ones the app already puts on a card", () => {
  const source = readFileSync(join(here, "../../public/js/format.js"), "utf8");
  const block = source.slice(source.indexOf("const FEATURE_LABELS = {"));
  for (const kind of new Set(CATEGORIES.map((c) => c.kind))) {
    const word = GERMAN_KIND[kind];
    assert.ok(word, `GERMAN_KIND is missing ${kind}, which a category noun maps to`);
    const declared = new RegExp(`\\b${kind}:\\s*\\["([^"]+)"`, "u").exec(block);
    assert.ok(declared, `public/js/format.js has no FEATURE_LABELS entry for ${kind}`);
    assert.equal(word, declared[1], `GERMAN_KIND.${kind} has drifted from format.js`);
  }
});

test("an English category noun in the category position is replaced; the proper name is not", () => {
  assert.equal(germanName("playground Rotdornweg", "playground"), "Spielplatz Rotdornweg");
  assert.equal(germanName("water playground Hörschwag", "playground"), "Wasserspielplatz Hörschwag");
  assert.equal(
    germanName("Adventure playground Weilerwiesen", "playground"),
    "Abenteuerspielplatz Weilerwiesen",
  );
  assert.equal(
    germanName("Nature reserve Scharlenbachtal-Hofwald", "nature_res"),
    "Naturschutzgebiet Scharlenbachtal-Hofwald",
  );
  assert.equal(germanName("Untersulmetingen Castle", "castle"), "Burg Untersulmetingen");
});

/**
 * The half that needed the care. `Adventure Golf 817` is what Citygolf Stuttgart GmbH calls
 * itself and what the sign at the entrance says; renaming it would leave the family looking
 * for something that does not exist.
 */
test("an English business name is a German place and is left alone", () => {
  assert.equal(germanName("Adventure Golf 817", "minigolf"), null);
  assert.equal(germanName("Adventure Golf (Stuttgart)", "minigolf"), null);
  assert.equal(germanName("M3ELF Adventure Park", "minigolf"), null);
  // Same words, wrong kind: the noun and the harvested kind have to agree.
  assert.equal(germanName("playground Rotdornweg", "cave"), null);
  // Nothing but the category word leaves no name to keep.
  assert.equal(germanName("playground", "playground"), null);
  assert.equal(germanName("Spielplatz Rotdornweg", "playground"), null);
});

/**
 * The gate the first draft did not have. Its dry run offered to clear thirty-odd German
 * sentences, because those are the destination.one export's own words too.
 */
test("a German sentence is never English, whoever published it", () => {
  assert.equal(isEnglishSentence("Grillstelle inmitten der Natur. Nur zu Fuß erreichbar."), false);
  assert.equal(isEnglishSentence("Grillstelle auf dem Riedernberg"), false);
  assert.equal(
    isEnglishSentence("Extensive playground with varied play equipment in Burladingen-Melchingen."),
    true,
  );
  assert.equal(isEnglishSentence("Freeride and Downhill Mountainbiking in Burladingen"), true);
  // Both vocabularies is a sentence this pass cannot read, and unreadable means leave alone.
  assert.equal(isEnglishSentence("Der Bikepark bietet Freeride and Downhill."), false);
  // Neither vocabulary — a bare place name — is not English by this test.
  assert.equal(isEnglishSentence("Bikepark Burladingen"), false);
});

test("a German word starting with an umlaut still vetoes, and `\\b` did not", () => {
  // `\w` is ASCII even under /u, so there is no word boundary between a space and `ü`. The
  // alternative `über` was therefore dead in the VETO list, and a German sentence whose only
  // listed German word was `über` — with one English-list token in it — was read as English and
  // its summary deleted. That is the pipeline throwing away a source's own German prose.
  assert.equal(isEnglishSentence("Rundweg über Feld, Wald and Wiese."), false);
  assert.equal(isEnglishSentence("Über den Grat zur Burg and zurück."), false);
  // The word still has to stand alone: `Überfahrt` is not `über`, and must not veto.
  assert.equal(isEnglishSentence("Overgrown path with the old Überfahrt."), true);
});

test("the rename and the cleared summary are written together", () => {
  const english = "Playground with varied play equipment in Burladingen-Ringingen.";
  const id = makeOuting("playground Rotdornweg", {
    summary: english,
    destOneText: english,
    fieldLayers: '{"name":"harvested","summary":"harvested"}',
  });
  const { stats } = repairEnglishNames(db, { apply: true });
  assert.equal(stats.renamedPublished, 1);
  assert.equal(stats.summariesDropped, 1);
  assert.equal(nameOf(id), "Spielplatz Rotdornweg");
  assert.equal(summaryOf(id), null);
  // Nothing may claim a provenance for a value that is no longer there.
  const layers = JSON.parse(
    (db.prepare("SELECT field_layers AS f FROM outing WHERE id = ?").get(id) as { f: string }).f,
  ) as Record<string, string>;
  assert.equal("summary" in layers, false);
  assert.equal(layers["name"], "harvested");
  // The slug is in the URLs the family has bookmarked.
  assert.equal(
    (db.prepare("SELECT slug FROM outing WHERE id = ?").get(id) as { slug: string }).slug,
    `outing-${id}`,
  );
});

test("a German summary on a renamed row survives the rename", () => {
  const german = "Spielplatz mit Wasserlauf am Bürgerhaus.";
  const id = makeOuting("playground Salmendingen", { summary: german, destOneText: german });
  const { stats } = repairEnglishNames(db, { apply: true });
  assert.equal(stats.renamed, 1);
  assert.equal(stats.summariesDropped, 0);
  assert.equal(nameOf(id), "Spielplatz Salmendingen");
  assert.equal(summaryOf(id), german);
});

/**
 * A summary that is not the source record's own words is out of scope whatever it looks
 * like — `summarise` and `denkmal` write into the same column.
 */
test("a summary the pipeline wrote is never touched, even beside an English name", () => {
  const id = makeOuting("playground Rotdornweg", {
    summary: "Playground with varied play equipment.",
    destOneText: "Something else entirely.",
  });
  const { stats } = repairEnglishNames(db, { apply: true });
  assert.equal(stats.summariesDropped, 0);
  assert.equal(summaryOf(id), "Playground with varied play equipment.");
});

test("a human name layer, and an unreadable one, are both refused", () => {
  const human = makeOuting("playground Rotdornweg", { fieldLayers: '{"name":"human"}' });
  const broken = makeOuting("water playground Hörschwag", { fieldLayers: "not json" });
  const { stats, declined } = repairEnglishNames(db, { apply: true });
  assert.equal(stats.renamed, 0);
  assert.equal(stats.declined, 2);
  assert.equal(nameOf(human), "playground Rotdornweg");
  assert.equal(nameOf(broken), "water playground Hörschwag");
  assert.deepEqual(
    declined.map((d) => d.because).sort(),
    ["a human set this name", "field_layers will not parse"],
  );
});

test("a summary a human wrote is never dropped, whatever the name layer says", () => {
  // The stage used to ask `nameProvenance` once and let that one answer govern both writes. A
  // row layered `{"name":"harvested","summary":"human"}` therefore had the sentence a person
  // wrote deleted and its `$.summary` layer removed with it — the pipeline overwriting a `human`
  // field layer, which is the one thing this project says it never does.
  const english = "Playground with varied play equipment in Burladingen-Ringingen.";
  const id = makeOuting("playground Rotdornweg", {
    summary: english,
    destOneText: english,
    fieldLayers: '{"name":"harvested","summary":"human"}',
  });

  const { stats } = repairEnglishNames(db, { apply: true });

  assert.equal(stats.summariesDropped, 0, "a human summary is not this stage's to drop");
  assert.equal(summaryOf(id), english);
  const layers = JSON.parse(
    (db.prepare("SELECT field_layers AS f FROM outing WHERE id = ?").get(id) as { f: string }).f,
  ) as Record<string, string>;
  assert.equal(layers["summary"], "human", "and the layer that says so is still there");
  // The name is harvested, so renaming it is still in scope — the two are separate decisions.
  assert.equal(nameOf(id), "Spielplatz Rotdornweg");
});

test("a human NAME does not shelter a machine-translated summary beside it", () => {
  // The mirror of the same mistake: the whole row was declined, so the English sentence this
  // stage exists to remove stayed on a card the family reads.
  const english = "Extensive playground with varied play equipment in Burladingen-Melchingen.";
  const id = makeOuting("Spielplatz Melchingen", {
    summary: english,
    destOneText: english,
    fieldLayers: '{"name":"human","summary":"harvested"}',
  });

  const { stats } = repairEnglishNames(db, { apply: true });

  assert.equal(stats.summariesDropped, 1);
  assert.equal(summaryOf(id), null);
  assert.equal(nameOf(id), "Spielplatz Melchingen", "and the name a person set is untouched");
});

test("a dry run writes nothing", () => {
  const id = makeOuting("playground Rotdornweg");
  const { stats, rows } = repairEnglishNames(db);
  assert.equal(rows.length, 1);
  assert.equal(stats.applied, false);
  assert.equal(nameOf(id), "playground Rotdornweg");
});

test("a rejected row is left out: renaming one would orphan its exclusion key", () => {
  const id = makeOuting("playground Rotdornweg", { status: "rejected" });
  const { stats } = repairEnglishNames(db, { apply: true });
  assert.equal(stats.renamed, 0);
  assert.equal(nameOf(id), "playground Rotdornweg");
});

/**
 * The one row the corpus cannot check. `Q23413` is `Burg` in `sources/wikidata.ts`, so the
 * word comes from the source's own classification — but German usage might say Schloss, and
 * there is no German label anywhere in the corpus to compare against. It is renamed and
 * flagged, rather than renamed silently.
 */
test("a Wikidata castle rename is flagged for a human eye", () => {
  makeOuting("Untersulmetingen Castle", { kind: "castle", sourceKind: "wikidata" });
  const { rows } = repairEnglishNames(db);
  assert.equal(rows[0]?.to, "Burg Untersulmetingen");
  assert.match(rows[0]?.needsAHumanEye ?? "", /Burg or Schloss/);
});
