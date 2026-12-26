import { readdirSync, readFileSync } from "node:fs";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { HOUSEHOLD_USER_ID, type Db } from "../db/index.ts";
import { addBookmark } from "../core/bookmarks.ts";
import { getEvent, listEvents } from "../core/events.ts";
import { refreshEvents } from "./events-refresh.ts";
import { collectPages } from "./sources/municipal-events.ts";
import { harvestEvents } from "./stages/harvest-events.ts";
import { geocodeEventVenues } from "./stages/events-geocode.ts";

/**
 * Termine a calendar stops listing, over several nights of the real harvest. The town is
 * Tübingen, whose calendar is one iCalendar feed; the network and the clock are the test's.
 */

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  db.prepare(
    `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery, field_layers,
                         municipality, drive_minutes, created_at, updated_at)
     VALUES ('o', 'Ort', 'ort', 48.52, 9.055, 'u0v9xyz', 'published', 'anchor', '{}', 'Tübingen', 12, 'x', 'x')`,
  ).run();
  return db as unknown as Db;
}

type Entry = { uid: string; title: string; day: string; clock?: string };
const entry = (title: string, day: string, uid = `${title}@${day}`): Entry => ({ uid, title, day });
const feed = (entries: Entry[]): string =>
  entries.map((e) =>
    `BEGIN:VEVENT\r\nUID:${e.uid}\r\nSUMMARY:${e.title}\r\nDTSTART:${e.day}T${e.clock ?? "140000"}\r\nEND:VEVENT\r\n`).join("");

/** One nightly refresh of the town, at 03:30 Berlin time on `day`. `null` is a server that is down. */
async function night(db: Db, day: string, entries: Entry[] | null, clock = "02:30:00"): Promise<void> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow:\n");
    return entries === null ? new Response("down", { status: 404 }) : new Response(feed(entries));
  }) as typeof fetch;
  mock.timers.enable({ apis: ["Date"], now: new Date(`${day}T${clock}Z`) });
  try {
    const summary = await refreshEvents(
      db, [{ command: "harvest:events", run: (d) => harvestEvents(d, { only: "tec_ics", force: true }) }], "nightly");
    assert.equal(summary.stages[0]?.status, "ok");
    // Judging is another stage's; here everything is for families.
    db.exec("UPDATE event SET family_ok = 1 WHERE family_ok IS NULL");
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  }
}

const listed = (db: Db, day: string): string[] =>
  listEvents(db, { withinDays: 60, limit: 100 }, new Date(`${day}T12:00:00Z`)).map((e) => `${e.title} ${e.starts_at.slice(0, 10)}`);

const BASE = [
  entry("Adventssingen", "20261212"),
  entry("Kinderkino", "20261215"),
  entry("Bilderbuchkino", "20261219"),
  entry("Neujahrsmarkt", "20270105"),
];
const SPAZIERGANG = entry("Wintermärchen", "20261220");

/** Three nights that all list the walk: the least history the rule accepts. */
async function settled(all: Entry[] = [...BASE, SPAZIERGANG]): Promise<Db> {
  const db = freshDb();
  for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) await night(db, day, all);
  return db;
}

test("a Termin gone for two nights leaves the lists, and comes back when the source lists it again", async () => {
  const db = await settled();
  await night(db, "2026-12-04", BASE);
  assert.ok(listed(db, "2026-12-04").includes("Wintermärchen 2026-12-20"), "one night is no proof");
  await night(db, "2026-12-05", BASE);
  assert.deepEqual(listed(db, "2026-12-05"), [
    "Adventssingen 2026-12-12", "Kinderkino 2026-12-15", "Bilderbuchkino 2026-12-19", "Neujahrsmarkt 2027-01-05",
  ]);
  await night(db, "2026-12-06", [...BASE, SPAZIERGANG]);
  assert.ok(listed(db, "2026-12-06").includes("Wintermärchen 2026-12-20"));
});

test("a bookmarked Termin is kept and marked; one that only changed its id is not called gone", async () => {
  const db = await settled();
  const id = (title: string): number =>
    (db.prepare("SELECT id FROM event WHERE title = ?").get(title) as { id: number }).id;
  const walk = id("Wintermärchen");
  const cinema = id("Kinderkino");
  const now = new Date("2026-12-03T12:00:00Z");
  addBookmark(db, HOUSEHOLD_USER_ID, walk, now);
  addBookmark(db, HOUSEHOLD_USER_ID, cinema, now);

  const later = [entry("Wintermärchen", "20261228"), ...BASE.map((e) => ({ ...e, uid: `neu-${e.uid}` }))];
  await night(db, "2026-12-04", later);
  await night(db, "2026-12-05", later);
  const at = new Date("2026-12-05T12:00:00Z");
  assert.equal(getEvent(db, walk, at)?.withdrawn, true);
  assert.equal(getEvent(db, cinema, at)?.withdrawn, false);
  const rows = listed(db, "2026-12-05");
  assert.deepEqual(rows.filter((r) => r.startsWith("Wintermärchen")), ["Wintermärchen 2026-12-28"], "the moved date only");
  assert.equal(rows.filter((r) => r.startsWith("Adventssingen")).length, 1, "and no old version beside the new one");
});

test("a bookmarked Termin that moved to another hour is marked, so its bell does not name the old one", async () => {
  const db = await settled();
  const old = (db.prepare("SELECT id FROM event WHERE title = 'Kinderkino'").get() as { id: number }).id;
  addBookmark(db, HOUSEHOLD_USER_ID, old, new Date("2026-12-03T12:00:00Z"));
  const moved = [...BASE.filter((e) => e.title !== "Kinderkino"), { ...entry("Kinderkino", "20261215", "neu"), clock: "110000" }];
  await night(db, "2026-12-04", moved);
  await night(db, "2026-12-05", moved);
  assert.equal(getEvent(db, old, new Date("2026-12-05T12:00:00Z"))?.withdrawn, true);
});

const quiet: Array<{ name: string; nights: Array<[day: string, entries: Entry[] | null, clock?: string]>; start?: Entry[] }> = [
  { name: "the server was down on the second night", nights: [["2026-12-04", BASE], ["2026-12-05", null]] },
  { name: "both reads were the same night", nights: [["2026-12-04", BASE], ["2026-12-04", BASE, "05:00:00"]] },
  { name: "the town delivered under half its usual count", nights: [["2026-12-04", [BASE[0]!, BASE[3]!]], ["2026-12-05", [BASE[0]!, BASE[3]!]]] },
  { name: "the feed no longer reaches that far", nights: [["2026-12-04", BASE.slice(0, 3)], ["2026-12-05", BASE.slice(0, 3)]] },
  { name: "it is on today, and the feed drops what has begun", nights: [["2026-12-19", BASE], ["2026-12-20", BASE.slice(1)]] },
];
for (const c of quiet) {
  test(`nothing is withdrawn when ${c.name}`, async () => {
    const db = await settled();
    for (const [day, entries, clock] of c.nights) await night(db, day, entries, clock);
    const gone = db.prepare("SELECT title FROM event WHERE withdrawn_at IS NOT NULL").all();
    assert.deepEqual(gone, []);
  });
}

test("without a history of nights nothing is withdrawn", async () => {
  const db = freshDb();
  await night(db, "2026-12-03", [...BASE, SPAZIERGANG]);
  await night(db, "2026-12-04", BASE);
  assert.deepEqual(db.prepare("SELECT title FROM event WHERE missing_since IS NOT NULL").all(), []);
});

test("locating a venue does not count as having seen the Termin", async () => {
  const db = await settled();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ code: "Ok", durations: [[0, 600]] }))) as typeof fetch;
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-04T03:00:00Z") });
  try {
    db.exec("UPDATE event SET coord_precision = 'venue', drive_minutes = NULL, starts_at = '2099-01-01T10:00:00' WHERE title = 'Wintermärchen'");
    await geocodeEventVenues(db);
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(
    { ...db.prepare("SELECT drive_minutes, substr(last_seen_at, 1, 10) AS seen FROM event WHERE title = 'Wintermärchen'").get() },
    { drive_minutes: 10, seen: "2026-12-03" },
  );
});

test("a paged calendar says whether it was read to its end", async () => {
  const page = (id: number, date: string, next: number | null): string =>
    `<div class="hw_fe__record hwveranstaltung__record" id="hwveranstaltung__record__${id}">
       <h3 class="hw_record__title">Termin ${id}</h3>
       <div class="hw_record__date"><span class="hw_record__value__text">${date}</span></div></div>
     <nav id="hw__frontend_pagination--hwveranstaltung">${next ? `<a href="/seite-${next}" title="Seite weiter">` : ""}</nav>`;
  const site: Record<string, string | null> = {
    "https://www.example.de/seite-2": page(2, "12.12.2026", 3),
    "https://www.example.de/seite-3": page(3, "13.12.2026", null),
  };
  const read = (over: Record<string, string | null | Error>, maxPages = 8) =>
    collectPages("hw_typo3", "https://www.example.de/seite-1", page(1, "11.12.2026", 2), async (url) => {
      const body = { ...site, ...over }[url];
      if (body instanceof Error) throw body;
      return body ?? null;
    }, { horizonDay: "2027-02-01", maxPages }).then((r) => r.coverage);

  assert.equal(await read({}), "all");
  assert.equal(await read({}, 2), "partial", "the page cap");
  assert.equal(await read({ "https://www.example.de/seite-2": page(2, "12.12.2027", 3) }), "partial", "the horizon");
  assert.equal(await read({ "https://www.example.de/seite-3": new Error("HTTP 500") }), "broken");
  assert.equal(await read({ "https://www.example.de/seite-3": null }), "broken", "robots.txt refuses the page");
});
