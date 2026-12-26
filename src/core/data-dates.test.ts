import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { HOUSEHOLD_USER_ID, type Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addVisit, metadata } from "./outings.ts";

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  return db as unknown as Db;
}

const run = (db: Db, stage: string, finished: string, status = "ok", stats: object = {}): void => {
  db.prepare("INSERT INTO pipeline_run (stage, started_at, finished_at, status, stats) VALUES (?, ?, ?, ?, ?)")
    .run(stage, finished, finished, status, JSON.stringify(stats));
};

test("places and Termine each carry the date of their own harvest", () => {
  const db = freshDb();
  const dates = () => {
    const { dataDate, placesDate, eventsDate } = metadata(db, HOUSEHOLD_USER_ID);
    return { dataDate, placesDate, eventsDate };
  };
  assert.deepEqual(dates(), { dataDate: null, placesDate: null, eventsDate: null });

  db.prepare(
    `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7, kind, tags, licence,
                      attribution, first_seen_at, last_seen_at)
     VALUES ('osm', 'node/1', 'Ruine', 'ruine', 48.5, 9.2, 'u0v9xyz', 'ruin', '{}', 'ODbL', 'OSM',
             '2026-08-30T10:00:00Z', '2026-12-01T10:00:00Z')`,
  ).run();
  run(db, "harvest-events", "2026-12-20T02:33:00Z", "ok", { townsFetched: 64 });
  // The nights after: the harvest breaks or reaches no town, and judging the old rows succeeds.
  run(db, "harvest-events", "2026-12-21T02:33:00Z", "failed", { townsFetched: 3 });
  run(db, "harvest-events", "2026-12-22T02:33:00Z", "ok", { townsFetched: 0 });
  run(db, "events-family", "2026-12-22T02:40:00Z");

  assert.deepEqual(dates(), {
    dataDate: "2026-12-01T10:00:00Z",
    placesDate: "2026-12-01T10:00:00Z",
    eventsDate: "2026-12-20T02:33:00Z",
  });
});

test("a visit logged after midnight without a date is on the household's day", () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, field_layers,
                         created_at, updated_at)
     VALUES (1, 'o', 'Ort', 'ort', 48.5, 9.2, 'u0v9xyz', 'published', 'anchor', '{}', 'x', 'x')`,
  ).run();
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-07-04T22:30:00Z") });
  try {
    addVisit(db, HOUSEHOLD_USER_ID, { outingId: 1 });
  } finally {
    mock.timers.reset();
  }
  assert.equal((db.prepare("SELECT visited_on FROM visit").get() as { visited_on: string }).visited_on, "2026-07-05");
});
