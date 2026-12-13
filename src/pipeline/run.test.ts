import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import {
  finishRun,
  reapStaleRuns,
  startRun,
  UPSTREAMS_OF,
  UpstreamBusyError,
} from "./run.ts";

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
beforeEach(() => {
  db = freshDb();
});

const HOURS = 60 * 60 * 1000;
const agoIso = (ms: number): string => new Date(Date.now() - ms).toISOString();

/**
 * A `running` row somebody else's process owns.
 *
 * The id is given explicitly and out of the way of the ids `startRun` allocates, because the
 * set of runs THIS process owns is module state that outlives one in-memory database: a row
 * seeded as id 1 in a fresh db could otherwise collide with a live id 1 left behind by an
 * earlier test and be spared for the wrong reason.
 */
function seedRunningRun(id: number, stage: string, ageMs: number): void {
  db.prepare(
    "INSERT INTO pipeline_run (id, stage, started_at, status) VALUES (?, ?, ?, 'running')",
  ).run(id, stage, agoIso(ageMs));
}

const statusOf = (id: number): string =>
  (db.prepare("SELECT status FROM pipeline_run WHERE id = ?").get(id) as { status: string })
    .status;

test("a second run against the same upstream is refused, loudly", () => {
  seedRunningRun(901, "photos", 5 * 60_000);

  assert.throws(
    () => startRun(db, "wikipedia-geo"),
    (err: unknown) => {
      assert.ok(err instanceof UpstreamBusyError);
      // The message has to answer "which row, how old, how do I clear it" without a second
      // query: the one legitimate way to meet this error is a run somebody killed by hand.
      assert.match(err.message, /wikimedia/);
      assert.match(err.message, /pipeline_run 901 \(photos\)/);
      assert.match(err.message, /WHERE id = 901;/);
      return true;
    },
  );

  // And nothing was written: a refused start must not leave a row of its own behind.
  const rows = db.prepare("SELECT count(*) n FROM pipeline_run").get() as { n: number };
  assert.equal(rows.n, 1);

  // The check and the insert are one BEGIN IMMEDIATE transaction, so a refusal has to roll
  // that back cleanly. If it did not, this next start would fail on a transaction already
  // open — which is the way this kind of guard usually breaks.
  const geocode = startRun(db, "geocode");
  assert.equal(statusOf(geocode), "running");
  finishRun(db, geocode, "ok", {});
});

test("a run against a different upstream starts alongside it, which is the point", () => {
  seedRunningRun(902, "photos", 5 * 60_000);

  const geocode = startRun(db, "geocode"); // nominatim
  const web = startRun(db, "photos-web"); // bing
  const facts = startRun(db, "facts"); // no upstream at all

  assert.equal(statusOf(geocode), "running");
  assert.equal(statusOf(web), "running");
  assert.equal(statusOf(facts), "running");

  finishRun(db, geocode, "ok", {});
  finishRun(db, web, "ok", {});
  finishRun(db, facts, "ok", {});
});

test("two offline stages never block each other, however many are running", () => {
  const a = startRun(db, "cluster");
  const b = startRun(db, "facts");
  assert.notEqual(a, b);
  finishRun(db, a, "ok", {});
  finishRun(db, b, "ok", {});
});

test("finishing a run releases its upstream", () => {
  const photos = startRun(db, "photos");
  assert.throws(() => startRun(db, "summarise"), UpstreamBusyError);

  finishRun(db, photos, "ok", {});
  const summarise = startRun(db, "summarise");
  assert.equal(statusOf(summarise), "running");
  finishRun(db, summarise, "ok", {});
});

test("a row abandoned six hours ago is reaped, and its upstream comes free", () => {
  seedRunningRun(903, "photos", 7 * HOURS);

  const reaped = reapStaleRuns(db);
  assert.equal(reaped, 1);
  assert.equal(statusOf(903), "failed");

  const id = startRun(db, "wikipedia-geo");
  assert.equal(statusOf(id), "running");
  finishRun(db, id, "ok", {});
});

test("the reaper never closes a run this process is still running", () => {
  const photos = startRun(db, "photos");
  // The lane has been going longer than the six-hour window. Before concurrency that only
  // told a lie in the history table; now it would hand `wikimedia` to a second client.
  db.prepare("UPDATE pipeline_run SET started_at = ? WHERE id = ?").run(agoIso(7 * HOURS), photos);

  assert.equal(reapStaleRuns(db), 0);
  assert.equal(statusOf(photos), "running");
  assert.throws(() => startRun(db, "photos-tags"), UpstreamBusyError);

  finishRun(db, photos, "ok", {});
  // Once it is closed the protection goes with it, so a genuinely abandoned row of the same
  // id could still be reaped later.
  assert.equal(statusOf(photos), "ok");
});

test("every stage that opens a run has declared what it talks to", () => {
  const stageDir = join(here, "stages");
  const declared = new Set<string>();

  for (const file of readdirSync(stageDir).filter((f) => f.endsWith(".ts"))) {
    if (file.endsWith(".test.ts")) continue;
    const src = readFileSync(join(stageDir, file), "utf8");
    for (const m of src.matchAll(/startRun\(\s*db,\s*"([^"]+)"/g)) {
      const stage = m[1]!;
      declared.add(stage);
      assert.ok(
        stage in UPSTREAMS_OF,
        `${file} opens a run as "${stage}" and UPSTREAMS_OF does not list it — an undeclared ` +
          `stage is exempt from the lock, which is the silence this table exists to end`,
      );
    }
  }

  // Both directions: a stale entry here is a stage that was renamed or deleted, and it would
  // sit in the table holding an upstream nothing can ever claim.
  for (const stage of Object.keys(UPSTREAMS_OF)) {
    assert.ok(declared.has(stage), `UPSTREAMS_OF lists "${stage}" and no stage opens it`);
  }
});
