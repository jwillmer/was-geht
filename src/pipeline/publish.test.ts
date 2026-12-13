import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { publishCandidates } from "./stages/score.ts";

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
  status?: string;
  summary?: string | null;
  driveMinutes?: number | null;
  lookAtOnly?: number;
  fieldLayers?: string;
}): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         summary, drive_minutes, look_at_only, field_layers,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 'anchor', ?, ?, ?, ?,
             '2026-01-01', '2026-01-01')`,
  ).run(
    id,
    `outing-${id}`,
    `Ort ${id}`,
    `ort ${id}`,
    opts.status ?? "candidate",
    opts.summary ?? null,
    opts.driveMinutes === undefined ? 20 : opts.driveMinutes,
    opts.lookAtOnly ?? 0,
    opts.fieldLayers ?? "{}",
  );
  db.prepare("INSERT INTO outing_facts (outing_id) VALUES (?)").run(id);
  return id;
}

const status = (id: number): string =>
  (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;

test("a candidate with nothing said about it is not promoted", () => {
  const thin = makeOuting({ summary: null });
  const blank = makeOuting({ summary: "   " });
  const full = makeOuting({ summary: "Eine Höhle im Karst, 300 m vom Parkplatz." });

  const stats = publishCandidates(db);
  assert.equal(stats.published, 1);
  assert.equal(status(full), "published");
  assert.equal(status(thin), "candidate");
  assert.equal(status(blank), "candidate");
  assert.equal(stats.heldBackForNoSummary, 2, "both are held only by the summary gate");
});

test("a published card whose summary has since been cleared goes back to candidate", () => {
  // This is `summaries:junk` and friends: they delete a wrong summary and used to leave the
  // card on the deck with an empty body.
  const cleared = makeOuting({ status: "published", summary: null });
  const kept = makeOuting({ status: "published", summary: "Ein Aussichtsturm über dem Ort." });

  const stats = publishCandidates(db);
  assert.equal(stats.retired, 1);
  assert.equal(status(cleared), "candidate");
  assert.equal(status(kept), "published");
});

test("--max-drive narrows what is promoted and never takes anything back", () => {
  // The limit is the operator's, not the place's. `publish --max-drive 30` must not unpublish
  // every card over half an hour, and a plain run must not unpublish what a wider one put up.
  const near = makeOuting({ status: "candidate", summary: "Ein Ort.", driveMinutes: 20 });
  const far = makeOuting({ status: "candidate", summary: "Ein Ort.", driveMinutes: 50 });
  const published = makeOuting({ status: "published", summary: "Ein Ort.", driveMinutes: 95 });

  const stats = publishCandidates(db, { maxDriveMinutes: 30 });
  assert.equal(stats.published, 1);
  assert.equal(status(near), "published");
  assert.equal(status(far), "candidate");
  assert.equal(stats.retired, 0);
  assert.equal(status(published), "published", "already up, and the limit does not pull it down");
});

test("a row with no drive time at all is taken back, because that is not a limit", () => {
  const unrouted = makeOuting({ status: "published", summary: "Ein Ort.", driveMinutes: null });
  publishCandidates(db);
  assert.equal(status(unrouted), "candidate");
});

test("a hand-set payoff tag protects a card, in both shapes humanClaim accepts", () => {
  const nullEvidence = makeOuting({ status: "published", summary: null });
  const prefixed = makeOuting({ status: "published", summary: null });
  const pipelineTagged = makeOuting({ status: "published", summary: null });
  const tagId = (
    db.prepare("SELECT id FROM tag WHERE kind = 'payoff' LIMIT 1").get() as { id: number }
  ).id;
  const tag = db.prepare(
    "INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence) VALUES (?, ?, 100, ?)",
  );
  tag.run(nullEvidence, tagId, null);
  tag.run(prefixed, tagId, "human: sie war da");
  tag.run(pipelineTagged, tagId, "kind/name evidence at clustering");

  publishCandidates(db);
  assert.equal(status(nullEvidence), "published");
  assert.equal(status(prefixed), "published");
  assert.equal(status(pipelineTagged), "candidate", "the pipeline's own tag protects nothing");
});

test("what the family has decided about stays on their deck", () => {
  const visited = makeOuting({ status: "published", summary: null });
  const snoozed = makeOuting({ status: "published", summary: null });
  const collected = makeOuting({ status: "published", summary: null });
  const answered = makeOuting({ status: "published", summary: null });
  const humanBlank = makeOuting({
    status: "published",
    summary: null,
    fieldLayers: JSON.stringify({ summary: "human" }),
  });
  // ANY human layer, not only the field that is missing: a person who renamed this card has
  // decided something about it.
  const humanElsewhere = makeOuting({
    status: "published",
    summary: null,
    fieldLayers: JSON.stringify({ name: "human", lat: "harvested" }),
  });
  const handTagged = makeOuting({ status: "published", summary: null });
  const tagId = (
    db.prepare("SELECT id FROM tag WHERE kind = 'payoff' LIMIT 1").get() as { id: number }
  ).id;
  db.prepare(
    "INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence) VALUES (?, ?, 100, NULL)",
  ).run(handTagged, tagId);

  db.prepare(
    "INSERT INTO visit (household_id, outing_id, visited_on, created_at) VALUES (1, ?, '2026-08-01', '2026-08-01')",
  ).run(visited);
  db.prepare("INSERT INTO snooze (household_id, outing_id, until, created_at) VALUES (1, ?, '2026-12-01', '2026-08-01')")
    .run(snoozed);
  db.prepare("INSERT INTO collection (id, household_id, name, slug, created_at) VALUES (1, 1, 'Sommer', 'sommer', '2026-08-01')").run();
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (1, ?, '2026-08-01')")
    .run(collected);
  db.prepare(
    `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at)
     VALUES (1, 1, ?, 'toilets', '1', '2026-08-01')`,
  ).run(answered);

  const stats = publishCandidates(db);
  assert.equal(stats.retired, 0);
  for (const id of [visited, snoozed, collected, answered, humanBlank, humanElsewhere, handTagged]) {
    assert.equal(status(id), "published");
  }
});

test("look_at_only is a promotion policy, so it never takes a card back", () => {
  // A previous `publish --include-look-at-only` put these on the map. A later plain `publish`
  // must not quietly undo that: 68 castles disappeared from `corpus()` this way.
  const quiet = makeOuting({ status: "published", summary: "Eine abgegangene Burg.", lookAtOnly: 1 });
  const waiting = makeOuting({ status: "candidate", summary: "Eine abgegangene Burg.", lookAtOnly: 1 });

  const stats = publishCandidates(db);
  assert.equal(stats.retired, 0, "kept");
  assert.equal(status(quiet), "published");
  assert.equal(status(waiting), "candidate", "and still not promoted without the flag");

  publishCandidates(db, { includeLookAtOnly: true });
  assert.equal(status(waiting), "published");
});

test("the gate is one predicate: what it refuses to promote it also refuses to keep", () => {
  const a = makeOuting({ status: "candidate", summary: null });
  const b = makeOuting({ status: "published", summary: null });
  publishCandidates(db);
  assert.equal(status(a), status(b), "the same row in two states ends in the same state");
});
