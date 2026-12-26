import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { EVENT_REFRESH_STAGES, REFRESH_HARVEST, refreshEvents, type RefreshStage } from "./events-refresh.ts";
import { harvestEvents, type TownResult } from "./stages/harvest-events.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

test("the real refresh runs the six event stages in the pipeline's order", () => {
  assert.deepEqual(
    EVENT_REFRESH_STAGES.map((s) => s.command),
    [
      "harvest:events",
      "harvest:venue-events",
      "events:family",
      "events:geocode",
      "events:hosts",
      "events:detail",
    ],
  );
});

test("a failed stage is recorded and the stages after it still run", async () => {
  const db = freshDb();
  const ran: string[] = [];
  const stage = (command: string, result: () => Record<string, unknown>): RefreshStage => ({
    command,
    run: async () => {
      ran.push(command);
      return result();
    },
  });
  const stages = [
    stage("harvest:events", () => ({ inserted: 12, updated: 3, byFamily: { hw_typo3: 15 } })),
    stage("harvest:venue-events", () => {
      throw new Error("fetch failed after 4 attempts", { cause: new Error("ETIMEDOUT") });
    }),
    stage("events:family", () => ({ accepted: 7 })),
  ];

  const summary = await refreshEvents(db, stages);

  assert.deepEqual(ran, ["harvest:events", "harvest:venue-events", "events:family"]);
  assert.equal(summary.ok, false);
  assert.deepEqual(
    summary.stages.map((s) => [s.command, s.status]),
    [
      ["harvest:events", "ok"],
      ["harvest:venue-events", "failed"],
      ["events:family", "ok"],
    ],
  );
  // Counts are the numbers only; a nested breakdown is for the CLI's own printout.
  assert.deepEqual(summary.stages[0]!.counts, { inserted: 12, updated: 3 });
  assert.match(summary.stages[1]!.error ?? "", /fetch failed after 4 attempts.*ETIMEDOUT/s);
  for (const s of summary.stages) assert.equal(typeof s.ms, "number");

  // The run as a whole is a pipeline_run row, like every stage inside it.
  const row = db
    .prepare("SELECT status, error, stats FROM pipeline_run WHERE stage = 'events-refresh'")
    .get() as { status: string; error: string; stats: string };
  assert.equal(row.status, "failed");
  assert.match(row.error, /harvest:venue-events/);
  assert.equal(JSON.parse(row.stats).stages.length, 3);
});

test("a run where every stage works is recorded as ok", async () => {
  const db = freshDb();
  const summary = await refreshEvents(db, [{ command: "events:hosts", run: () => ({ written: 4 }) }]);
  assert.equal(summary.ok, true);
  const row = db
    .prepare("SELECT status, error FROM pipeline_run WHERE stage = 'events-refresh'")
    .get() as { status: string; error: string | null };
  assert.deepEqual({ ...row }, { status: "ok", error: null });
});

test("the refresh re-reads a calendar page fetched just under a day ago", async () => {
  // A 24 h cache and a 24 h schedule meant a page fetched at 03:34:12 counted as fresh at
  // 03:34:09 the next night, and about half the towns were silently not read at all.
  const db = freshDb();
  const page = "https://www.aidlingen.de/freizeit-tourismus/veranstaltungskalender/seite-1/suche-none";
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    return new Response(url.endsWith("/robots.txt") ? "" : "<html></html>", { status: 200 });
  }) as typeof fetch;
  try {
    await harvestEvents(db, { only: "Aidlingen" });
    const dayAgo = new Date(Date.now() - (23 * 60 + 59) * 60_000).toISOString();
    db.prepare("UPDATE fetch_cache SET fetched_at = ? WHERE url = ?").run(dayAgo, page);
    asked.length = 0;

    // The stage's own default still treats it as fresh — that is the CLI's behaviour, kept.
    await harvestEvents(db, { only: "Aidlingen" });
    assert.deepEqual(asked.filter((u) => u === page), []);

    await harvestEvents(db, { only: "Aidlingen", ...REFRESH_HARVEST });
    assert.deepEqual(asked.filter((u) => u === page), [page]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the harvest's per-town results land in the refresh's run row", async () => {
  const db = freshDb();
  const byTown = [{ town: "Schelklingen", events: 0, outcome: "failed" }];
  const summary = await refreshEvents(db, [
    { command: "harvest:events", run: () => ({ parsed: 0, byTown }) },
    { command: "events:family", run: () => ({ considered: 3 }) },
  ]);
  assert.deepEqual(summary.towns, byTown);
  assert.deepEqual(summary.stages[0]!.counts, { parsed: 0 }, "the counts keep their shape");
  const row = db.prepare("SELECT stats FROM pipeline_run WHERE stage = 'events-refresh'").get() as { stats: string };
  assert.deepEqual(JSON.parse(row.stats).towns, byTown);
});

test("a paginated town's result counts every page, and only page 1 failing fails it", async () => {
  const base = "https://www.gemeinde-lichtenstein.de/buerger/leben-gesellschaft/veranstaltungen";
  const fixture = (name: string): string =>
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const pages: Record<string, string> = {
    [`${base}/seite-1/suche-none`]: fixture("hw-lichtenstein-1.html"),
    [`${base}/seite-2/suche-none`]: fixture("hw-lichtenstein-2.html"),
  };
  // How many of them are over depends on the day this runs; `upcoming` has its own test.
  const counted = (rows: TownResult[]) => rows.map(({ town, events, outcome }) => ({ town, events, outcome }));
  let failPage2 = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 200 });
    const body = pages[url];
    if (body === undefined || (failPage2 && url.includes("/seite-2/"))) return new Response("", { status: 503 });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  try {
    const both = await harvestEvents(freshDb(), { only: "Lichtenstein" });
    assert.ok(both.pagesFetched >= 2, "the fixture is followed past page 1");
    assert.deepEqual(counted(both.byTown), [{ town: "Lichtenstein", events: both.parsed, outcome: "ok" }]);

    failPage2 = true;
    const firstOnly = await harvestEvents(freshDb(), { only: "Lichtenstein" });
    assert.equal(firstOnly.pagesFailed, 1);
    assert.ok(firstOnly.parsed > 0 && firstOnly.parsed < both.parsed);
    assert.deepEqual(counted(firstOnly.byTown), [{ town: "Lichtenstein", events: firstOnly.parsed, outcome: "ok" }]);

    // The same database twice: the second run is answered entirely from the cache.
    const db = freshDb();
    failPage2 = false;
    await harvestEvents(db, { only: "Lichtenstein" });
    const again = await harvestEvents(db, { only: "Lichtenstein" });
    assert.deepEqual(counted(again.byTown), [{ town: "Lichtenstein", events: both.parsed, outcome: "cached" }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the nightly refresh heals place tags a half-finished push left behind", async () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         look_at_only, created_at, updated_at)
     VALUES (1, 'hm', 'Heimatmuseum Eningen', 'heimatmuseum eningen', 48.47, 9.23, 'u0v9abc',
             'published', 'anchor', 0, '2026-01-01', '2026-01-01')`,
  ).run();
  const poi = db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, ?, ?, 9.23, 'u0v9abc', ?, 1, '{}', 'ODbL', 'OSM', '2026-01-01', '2026-01-01')`,
  );
  poi.run(1, "n1", "Heimatmuseum Eningen", "heimatmuseum eningen", 48.47, "museum");
  poi.run(2, "n2", null, null, 48.47 + 381 / 111_000, "hist_tower");
  db.exec(`INSERT INTO outing_poi VALUES (1, 1, 'anchor', 0), (1, 2, 'payoff', 381)`);
  db.exec(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT 1, id, 70, 'kind/name evidence at clustering' FROM tag WHERE key = 'klettern'`,
  );
  const summary = await refreshEvents(db, [{ command: "events:hosts", run: () => ({ written: 0 }) }]);
  assert.equal(summary.ok, true);
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM outing_tag").get() as { n: number }).n,
    0,
    "the borrowed klettern is gone",
  );
});
