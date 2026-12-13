import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { usableExtract } from "./stages/summarise.ts";
import { clearJunkSummaries, junkReason } from "./stages/wikipedia-repair.ts";

/**
 * The two rules `summaries:junk` deletes on, pinned against the live rows that motivated
 * them and — more importantly — against the near misses that must survive.
 *
 * Both rules destroy a description rather than skip one, which inverts what a false positive
 * costs compared with the admission gates these predicates read like. So every test below
 * that asserts a REFUSAL is the one carrying the weight.
 */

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

function makeOuting(name: string, summary: string | null, layer: string | null): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                         discovery, drive_minutes, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, ?,
             '2026-01-01', '2026-01-01')`,
  ).run(
    id,
    `outing-${id}`,
    name,
    name.toLowerCase(),
    summary,
    layer === null ? "{}" : JSON.stringify({ summary: layer }),
  );
  return id;
}

// --- rule one: the extract that is an identifier -----------------------------------------

test("the Wikidata placeholder German Wikipedia actually returned is refused", () => {
  // Verbatim from fetch_cache, pageid 375527, which reached the Hallenbad Unterhausen card.
  assert.equal(usableExtract("Wikidata: Unterhausen (Q47525111)"), false);
  assert.equal(usableExtract("Wikidata: Aussichtsturm Luftikus (Q98814685)"), false);
  // 33 characters: this is why the `length > 30` gate in summarise.ts never saw it.
  assert.ok("Wikidata: Unterhausen (Q47525111)".length > 30);
});

test("prose that merely mentions a Q-number is not an identifier", () => {
  // Anchored at both ends on purpose. A first paragraph is prose whatever it goes on to cite.
  assert.ok(
    usableExtract(
      "Die Nebelhöhle ist eine Schauhöhle bei Sonnenbühl. Der Eintrag in Wikidata: " +
        "Nebelhöhle (Q321654) verzeichnet sie als Naturdenkmal.",
    ),
  );
  assert.ok(usableExtract("Der Wackerstein (Q1234567) ist ein Felsen bei Pfullingen."));
});

test("an empty or missing extract is not usable either", () => {
  assert.equal(usableExtract(null), false);
  assert.equal(usableExtract(undefined), false);
  assert.equal(usableExtract("   "), false);
});

// --- rule two: the summary about somewhere else -------------------------------------------

test("outing 1067's Bavarian cave is reached", () => {
  assert.equal(
    junkReason(
      "Die Kirschbaumhöhle ist eine im bayerischen Landkreis Forchheim auf der " +
        "Fränkischen Alb gelegene Schachthöhle mit Fundschichten, die bis ins " +
        "Endneolithikum datieren und Skelettreste enthalten.",
    ),
    "describes a place in another state",
  );
});

test("a summary that MENTIONS another state without being in one survives", () => {
  // Outing 383, Tötungsanstalt Grafeneck: the only other row in the corpus naming a second
  // state at all, and the reason the rule looks at the opening rather than the whole text.
  assert.equal(
    junkReason(
      "In der Tötungsanstalt Grafeneck bei Gomadingen im Landkreis Reutlingen wurden 1940 " +
        "unter Leitung der Zentraldienststelle T4 systematisch 10.654 Menschen mit " +
        "Behinderung ermordet. Die Opfer stammten vor allem aus Bayern, Baden und Hessen.",
    ),
    null,
  );
});

test("naming our own state anywhere clears a summary however its opening reads", () => {
  assert.equal(
    junkReason(
      "Die Burg Hohenzollern liegt an der Grenze zum bayerischen Schwaben und steht im " +
        "Zollernalbkreis in Baden-Württemberg.",
    ),
    null,
  );
});

test("a Baden-Württemberg place name that begins with another state's is not a match", () => {
  // `Sachsenheim`, `Hessigheim` and `Hessental` are all in range; a substring test would
  // delete their descriptions.
  assert.equal(junkReason("Das Freibad Sachsenheim hat ein 50-Meter-Becken und eine Rutsche."), null);
  assert.equal(junkReason("Der Aussichtspunkt liegt oberhalb von Hessigheim an der Enz."), null);
});

test("an ordinary summary is left alone", () => {
  assert.equal(
    junkReason("Der Tierpark Nymphaea ist ein Zoo auf der Neckarinsel in Esslingen am Neckar."),
    null,
  );
});

// --- the sweep ----------------------------------------------------------------------------

test("the sweep clears both rules, removes the layer, and reports them separately", () => {
  const identifier = makeOuting("Hallenbad Unterhausen", "Wikidata: Unterhausen (Q47525111)", "harvested");
  const wrongPlace = makeOuting(
    "Kirschbaumhöhle",
    "Die Kirschbaumhöhle ist eine im bayerischen Landkreis Forchheim gelegene Schachthöhle.",
    "harvested",
  );
  const fine = makeOuting(
    "Tierpark Nymphaea",
    "Der Tierpark Nymphaea ist ein Zoo auf der Neckarinsel in Esslingen am Neckar.",
    "harvested",
  );

  const { stats, doomed } = clearJunkSummaries(db, { apply: true });
  assert.equal(stats.identifier, 1);
  assert.equal(stats.wrongState, 1);
  assert.equal(stats.cleared, 2);
  assert.deepEqual(doomed.map((d) => d.outingId).sort(), [identifier, wrongPlace].sort());

  const read = (id: number) =>
    db.prepare("SELECT summary, field_layers FROM outing WHERE id = ?").get(id) as {
      summary: string | null;
      field_layers: string;
    };
  assert.equal(read(identifier).summary, null);
  // The layer is REMOVED rather than set to something else, so `summarise` picks the outing
  // up again if a source ever writes a real paragraph for it.
  assert.equal(JSON.parse(read(identifier).field_layers).summary, undefined);
  assert.equal(read(wrongPlace).summary, null);
  assert.ok(read(fine).summary);
});

test("a summary the family typed is never touched, whichever rule would reach it", () => {
  const human = makeOuting("Hallenbad Unterhausen", "Wikidata: Unterhausen (Q47525111)", "human");
  const { stats } = clearJunkSummaries(db, { apply: true });
  assert.equal(stats.considered, 0);
  assert.equal(stats.cleared, 0);
  assert.ok(
    (db.prepare("SELECT summary FROM outing WHERE id = ?").get(human) as { summary: string })
      .summary,
  );
});

test("a dry run changes nothing", () => {
  const id = makeOuting("Waldgreutturm", "Wikidata: Waldgreutturm (Q86904391)", "harvested");
  const { stats, doomed } = clearJunkSummaries(db);
  assert.equal(doomed.length, 1);
  assert.equal(stats.deleted, false);
  assert.ok(
    (db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string }).summary,
  );
});
