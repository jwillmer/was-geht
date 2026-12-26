import { readdirSync, readFileSync } from "node:fs";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../db/index.ts";
import { refreshEvents, type RefreshSummary } from "./events-refresh.ts";
import { harvestVenueEvents } from "./stages/harvest-venue-events.ts";

/** The one venue calendar through the real harvest: what the night's record says about it. */

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, field_layers,
                         municipality, drive_minutes, created_at, updated_at)
     VALUES (3984, 'museum', 'Museum', 'museum', 48.57, 9.4, 'u0v9xyz', 'published', 'anchor', '{}', 'Beuren', 25, 'x', 'x')`,
  ).run();
  return db as unknown as Db;
}

const row = (weekday: string, date: string, time: string, title: string): string =>
  `<div class='row'><div class='wochentag'>${weekday}</div><div class='datum'>${date}</div>` +
  `<div class='uhrzeit'>${time}</div><div class='inhalt'><p class='titel'>${title}</p></div></div>`;
// 2026-12-13 and 2026-12-20 are Sundays, 2026-11-29 too.
const LAST_YEARS = row("SO", "29.11.", "11:00 Uhr", "Schlachtfest");
const BAKING = row("SO", "13.12.", "11:00 – 17:00 Uhr", "Backtag");
const WALK = row("SO", "20.12.", "18:00 – 01:00 Uhr", "Lange Nacht im Museum");
const LATE = row("SO", "27.12.", "11:00 Uhr", "Jahresausklang");

async function night(db: Db, day: string, page: string | null): Promise<RefreshSummary> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("");
    return page === null ? new Response("", { status: 404 }) : new Response(page);
  }) as typeof fetch;
  mock.timers.enable({ apis: ["Date"], now: new Date(`${day}T02:30:00Z`) });
  try {
    return await refreshEvents(
      db, [{ command: "harvest:venue-events", run: (d) => harvestVenueEvents(d, { force: true }) }], "nightly");
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  }
}

test("the night records what the venue delivered, and that it failed", async () => {
  const db = freshDb();
  const ok = await night(db, "2026-12-01", LAST_YEARS + BAKING + WALK);
  assert.deepEqual(ok.venues?.map(({ events, upcoming, outcome }) => ({ events, upcoming, outcome })),
    [{ events: 3, upcoming: 2, outcome: "ok" }]);
  assert.equal(ok.towns, undefined, "the towns' list is not touched");
  assert.equal(
    (db.prepare("SELECT ends_at FROM event WHERE title LIKE 'Lange Nacht%'").get() as { ends_at: string }).ends_at,
    "2026-12-21T01:00:00",
  );
  const failed = await night(db, "2026-12-02", null);
  assert.equal(failed.stages[0]?.status, "ok", "one venue that is down does not fail the stage");
  assert.deepEqual(failed.venues?.map(({ events, outcome }) => ({ events, outcome })), [{ events: 0, outcome: "failed" }]);
});

test("a Termin the venue takes off its programme leaves the lists after two nights", async () => {
  const db = freshDb();
  for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) await night(db, day, BAKING + WALK + LATE);
  await night(db, "2026-12-04", BAKING + LATE);
  await night(db, "2026-12-05", BAKING + LATE);
  assert.deepEqual(
    db.prepare("SELECT title FROM event WHERE withdrawn_at IS NOT NULL").all().map((r) => r["title"]),
    ["Lange Nacht im Museum"],
  );
});
