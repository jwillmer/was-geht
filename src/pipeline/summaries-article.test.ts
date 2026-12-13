import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { clearWrongArticleSummaries } from "./stages/wikipedia-repair.ts";

/**
 * `summaries:article` deletes a description rather than skips one, which inverts what a false
 * positive costs compared with the admission gate it shares its predicate with. So the tests
 * that carry the weight here are the ones asserting a row SURVIVES.
 *
 * Every (outing, article, text) triple below is a live corpus row.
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

function makeOuting(opts: {
  name: string;
  summary: string;
  articles: string[];
  municipality?: string;
  layer?: string;
}): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                         discovery, drive_minutes, municipality, field_layers,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, ?, ?,
             '2026-01-01', '2026-01-01')`,
  ).run(
    id,
    `outing-${id}`,
    opts.name,
    opts.name.toLowerCase(),
    opts.summary,
    opts.municipality ?? "Stuttgart",
    JSON.stringify({ summary: opts.layer ?? "harvested" }),
  );
  for (const article of opts.articles) {
    db.prepare(
      `INSERT INTO source_ref (subject_kind, subject_id, source_kind, external_id, url,
                               fetched_at)
       VALUES ('outing', ?, 'wikipedia', ?, ?, '2026-01-01')`,
    ).run(id, article, `https://de.wikipedia.org/wiki/${article.replace(/ /g, "_")}`);
  }
  return id;
}

test("the card carrying another place's article is condemned, and only its reference goes", () => {
  // Outing 715. The cluster holds both articles; the text is the wrong one's.
  const id = makeOuting({
    name: "Egelsee",
    summary:
      "Die Burg Wartenberg, auch Wartinberch, Pragburg, Wartberg und Warpperg genannt, ist " +
      "eine abgegangene Höhenburg auf dem Wartberg etwa 3400 Meter nördlich des Alten " +
      "Schlosses in Stuttgart-Nord.",
    articles: ["Burg Wartenberg (Stuttgart)", "Egelsee (Stuttgart)"],
  });

  const { stats, doomed } = clearWrongArticleSummaries(db, { apply: true });
  assert.equal(stats.cleared, 1);
  assert.equal(doomed[0]?.article, "Burg Wartenberg (Stuttgart)");

  const after = db.prepare("SELECT summary, field_layers FROM outing WHERE id = ?").get(id) as {
    summary: string | null;
    field_layers: string;
  };
  assert.equal(after.summary, null);
  assert.equal(JSON.parse(after.field_layers).summary, undefined, "the layer is removed too");

  // The outing's OWN article survives: it is correct evidence, and it is what `summarise`
  // re-reads to put a right summary back.
  const refs = db
    .prepare("SELECT external_id FROM source_ref WHERE subject_id = ? ORDER BY id")
    .all(id) as Array<{ external_id: string }>;
  assert.deepEqual(refs.map((r) => r.external_id), ["Egelsee (Stuttgart)"]);
});

test("an article the gate cannot judge is KEPT — this is the whole of the gate's safety", () => {
  // `Burg Teck` carries no word that identifies one place, so nothing is compared. Refusing
  // this class costs 20 correct summaries in 440 and gains four.
  makeOuting({
    name: "Burg Teck",
    summary: "Die Burg Teck ist eine 773 Meter hohe Gipfelburg südlich von Kirchheim unter Teck.",
    articles: ["Burg Teck"],
    municipality: "Owen",
  });
  assert.equal(clearWrongArticleSummaries(db, {}).doomed.length, 0);
});

test("a summary whose text names no article of this outing is left alone", () => {
  // The condition that makes the gate safe to delete on. The heritage register wrote this
  // text; the outing's Wikipedia reference is real and is about the outing, and neither the
  // reference nor the gate has anything to say about where the summary came from.
  makeOuting({
    name: "Schloss Göppingen",
    summary:
      "Die Anlage umfasst eine mittelalterliche Burg und ein frühneuzeitliches Schloss mit " +
      "einem umgestalteten Schlossgarten.",
    articles: ["Schloss Göppingen"],
    municipality: "Göppingen",
  });
  const { stats, doomed } = clearWrongArticleSummaries(db, {});
  assert.equal(doomed.length, 0);
  assert.equal(stats.articleIdentified, 0, "the text was never traced to an article");
});

test("a summary the family typed is invisible to this sweep, whatever it says", () => {
  // Rule 2 of the project: the pipeline never overwrites a human field layer. The row is
  // exactly the one condemned above, layered differently.
  const id = makeOuting({
    name: "Egelsee",
    summary: "Die Burg Wartenberg ist eine abgegangene Höhenburg auf dem Wartberg.",
    articles: ["Burg Wartenberg (Stuttgart)"],
    layer: "human",
  });
  const { stats, doomed } = clearWrongArticleSummaries(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.equal(stats.cleared, 0);
  assert.notEqual(
    (db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string | null })
      .summary,
    null,
  );
});

test("a dry run changes nothing and still reports what it would clear", () => {
  const id = makeOuting({
    name: "Streichelzoo (Stuttgart)",
    summary:
      "Der Killesbergturm in Stuttgart ist ein 40,4 m hoher Aussichtsturm aus dem Jahr 2001 " +
      "im Höhenpark Killesberg.",
    articles: ["Killesbergturm"],
  });
  const { stats, doomed } = clearWrongArticleSummaries(db, {});
  assert.equal(doomed.length, 1);
  assert.equal(stats.deleted, false);
  assert.notEqual(
    (db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string | null })
      .summary,
    null,
  );
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM source_ref WHERE subject_id = ?").get(id) as {
      n: number;
    }).n,
    1,
  );
});
