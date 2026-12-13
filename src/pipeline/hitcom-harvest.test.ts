import { readdirSync, readFileSync } from "node:fs";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../db/index.ts";
import { harvestEvents } from "./stages/harvest-events.ts";

/**
 * The two hitcom towns through the real harvest stage: robots.txt, the calendar page, the list
 * pages, the per-town outcome and the row writes. The network is a map from address to body;
 * the clock is pinned to the fixtures' fetch day.
 */

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  // One routed outing per town, which is where `municipality_geo` takes its centroid from.
  let id = 1;
  for (const [town, lat, lon] of [["Metzingen", 48.537, 9.284], ["Pfullingen", 48.465, 9.226], ["Tübingen", 48.52, 9.055]] as const) {
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           field_layers, municipality, drive_minutes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'u0v9xyz', 'published', 'anchor', '{}', ?, 12, '2026-01-01', '2026-01-01')`,
    ).run(id, `o-${id}`, `Outing ${id}`, `outing ${id}`, lat, lon, town);
    id++;
  }
  return db as unknown as Db;
}

const KULTURNETZ = "https://www.kulturnetz-tuebingen.de/events/liste/?ical=1";

const list = (town: string, page: number): RegExp =>
  new RegExp(`^https://www\\.${town}\\.de/api/event/list/event-appointment\\?document=def502[0-9a-f]+&limit=24&page=${page}$`);

/** Serve robots.txt, both calendar pages and whatever list pages `pages` names. */
async function withSite<T>(
  pages: Array<[RegExp, string]>,
  run: () => Promise<T>,
  tuebingen: string | null = null,
): Promise<{ result: T; asked: string[] }> {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow:\n", { status: 200 });
    if (url === "https://www.metzingen.de/veranstaltungen") return new Response(fixture("hitcom-metzingen-calendar.html"));
    if (url === "https://www.pfullingen.de/veranstaltungen") return new Response(fixture("hitcom-pfullingen-calendar.html"));
    if (url === KULTURNETZ) return tuebingen ? new Response(tuebingen) : new Response("Server error", { status: 500 });
    const hit = pages.find(([re]) => re.test(url));
    return hit ? new Response(hit[1]) : new Response("<html>Not found</html>", { status: 404 });
  }) as typeof fetch;
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-26T09:00:00Z") });
  try {
    return { result: await run(), asked };
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  }
}

/** Pfullingen's two pages, totalled to what the trimmed fixtures hold. */
const total = (body: string, n: number): string => {
  const d = JSON.parse(body) as { meta: { total: number } };
  d.meta.total = n;
  return JSON.stringify(d);
};
const PFULLINGEN: Array<[RegExp, string]> = [
  [list("pfullingen", 1), total(fixture("hitcom-pfullingen-1.json"), 18)],
  [list("pfullingen", 2), total(fixture("hitcom-pfullingen-2.json"), 18)],
];

test("a hitcom town is harvested and reported per town; a broken list reports the town failed", async () => {
  const db = freshDb();
  // Metzingen's list answers an HTML error page with status 200.
  const pages: Array<[RegExp, string]> = [...PFULLINGEN, [list("metzingen", 1), "<!DOCTYPE html><h1>Fehler</h1>"]];
  const { result: stats } = await withSite(pages, () => harvestEvents(db, { only: "hitcom_api", force: true }));

  const byTown = Object.fromEntries(stats.byTown.map((t) => [t.town, t]));
  assert.equal(byTown["Metzingen"]?.outcome, "failed");
  assert.equal(byTown["Metzingen"]?.events, 0);
  assert.equal(byTown["Pfullingen"]?.outcome, "ok");
  assert.equal(byTown["Pfullingen"]?.events, 17);
  assert.equal(stats.townsFailed, 1);
  assert.equal(stats.townsFetched, 1);
  assert.equal(stats.pagesFetched, 3, "Pfullingen's calendar page and two list pages");
  assert.equal(stats.byFamily["hitcom_api"], 17);

  // Five Sing´n`Play mornings were over on 26 November (the list starts in the past); the
  // exhibition that began on 30 October runs to January and is kept.
  const rows = db.prepare("SELECT count(*) AS n FROM event WHERE source_kind = 'hitcom_api'").get() as { n: number };
  assert.equal(stats.skippedPast, 5);
  assert.equal(stats.inserted, 12);
  assert.equal(rows.n, 12);
});

test("a second harvest updates the same rows rather than adding duplicates", async () => {
  const db = freshDb();
  const run = () => withSite(PFULLINGEN, () => harvestEvents(db, { only: "Pfullingen", force: true }));
  const first = (await run()).result;
  const second = (await run()).result;
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, first.inserted);
  const rows = db.prepare("SELECT count(*) AS n FROM event WHERE source_kind = 'hitcom_api'").get() as { n: number };
  assert.equal(rows.n, first.inserted);
  const ids = db.prepare("SELECT external_id FROM event WHERE source_kind = 'hitcom_api'").all() as Array<{ external_id: string }>;
  assert.ok(ids.every((r) => /^Pfullingen#\d+$/.test(r.external_id)));
});

test("a stored dead link is replaced by the working one on the next harvest", async () => {
  // Rows written before the link fix hold the card's own address, which does not open.
  const db = freshDb();
  const run = () => withSite(PFULLINGEN, () => harvestEvents(db, { only: "Pfullingen", force: true }));
  await run();
  db.prepare("UPDATE event SET url = 'https://www.pfullingen.de//Weihnachtsmarkt-2026-event-appointment7988' WHERE external_id = 'Pfullingen#7988'").run();
  await run();
  const row = db.prepare("SELECT url FROM event WHERE external_id = 'Pfullingen#7988'").get() as { url: string };
  assert.equal(row.url, "https://www.pfullingen.de/veranstaltungen/Weihnachtsmarkt-2026-event-appointment7988");
});

test("Tübingen's tec_ics feed reports per town like any calendar, and a dead feed reports failed", async () => {
  const ics = fixture("tec-kulturnetz-tuebingen.ics");
  const ok = (await withSite([], () => harvestEvents(freshDb(), { only: "tec_ics", force: true }), ics)).result;
  const tue = ok.byTown.find((t) => t.town === "Tübingen");
  assert.equal(tue?.outcome, "ok");
  assert.ok((tue?.events ?? 0) > 0);
  assert.equal(ok.byFamily["tec_ics"], tue?.events);

  const dead = (await withSite([], () => harvestEvents(freshDb(), { only: "tec_ics", force: true }))).result;
  assert.deepEqual(dead.byTown, [{ town: "Tübingen", events: 0, outcome: "failed" }]);
  assert.equal(dead.townsFailed, 1);
});
