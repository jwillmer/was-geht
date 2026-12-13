import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { hwNextPage, parseFamily } from "./sources/municipal-events.ts";
import { attributionOf, pruneDepartedTowns, type CalendarConfig } from "./stages/harvest-events.ts";

/**
 * Two towns whose calendar address was decided on 2026-11-26, each against its real page.
 *
 * Schelklingen's configured address was the empty sub-calendar of its district Hütten; the
 * town's own list runs on the same `hw_typo3` template. Tübingen has no event database of its
 * own, and the calendar it links to is Kulturnetz Tübingen e.V.'s, which exports iCalendar
 * from WordPress "The Events Calendar". Both fixtures are cut from what those addresses served
 * that day; the ICS one keeps 15 of the feed's 23 VEVENTs, with ORGANIZER and ATTACH dropped
 * and DESCRIPTION shortened.
 */

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const calendars = JSON.parse(
  readFileSync(new URL("./sources/municipal-calendars.json", import.meta.url), "utf8"),
) as CalendarConfig[];
const town = (name: string): CalendarConfig | undefined =>
  calendars.find((t) => t.municipality === name);

const SCHELKLINGEN =
  "https://www.schelklingen.de/freizeit-tourismus/veranstaltungen-maerkte/veranstaltungen-termine/seite-1/suche-none";
const KULTURNETZ = "https://www.kulturnetz-tuebingen.de/events/liste/?ical=1";

test("Schelklingen is read from the town's main calendar, not the empty district one", () => {
  assert.deepEqual(
    { family: town("Schelklingen")?.family, url: town("Schelklingen")?.url },
    { family: "hw_typo3", url: SCHELKLINGEN },
  );
  const html = fixture("hw-schelklingen-1.html");
  const events = parseFamily("hw_typo3", html, SCHELKLINGEN);
  assert.equal(events.length, 10, "every record on page 1 parses with the existing reader");
  assert.equal(
    hwNextPage(html, SCHELKLINGEN),
    SCHELKLINGEN.replace("/seite-1/", "/seite-2/"),
    "and the pager leads on to page 2",
  );
});

test("Tübingen is read from the Kulturnetz feed under its own family, credited to Kulturnetz", () => {
  const tue = town("Tübingen");
  assert.deepEqual({ family: tue?.family, url: tue?.url }, { family: "tec_ics", url: KULTURNETZ });
  assert.equal(attributionOf(tue!), "Kulturnetz Tübingen e.V.");
  assert.equal(attributionOf(town("Schelklingen")!), "Gemeinde Schelklingen");
});

test("the Kulturnetz feed: categories are carried, a missing venue stays missing", () => {
  const events = parseFamily("tec_ics", fixture("tec-kulturnetz-tuebingen.ics"), KULTURNETZ);
  assert.equal(events.length, 15);
  const byTitle = (t: string) => events.find((e) => e.title === t);

  assert.deepEqual(byTitle("Friendsgiving Dinner")?.categories, ["Family Fun", "Gastronomie", "Sonstiges"]);
  assert.deepEqual(byTitle("🎶 Winterkonzert 2027 der Freien Sinfonie Tübingen 🎶")?.categories, ["Konzerte"]);

  const musical = byTitle("Next to Normal - Das Musical");
  assert.equal(musical?.venueText, null, "no LOCATION in the feed, none invented");
  assert.equal(musical?.allDay, true);
  assert.equal(musical?.startsAt, "2026-11-18");
});

test("the Kulturnetz feed: a venue outside Tübingen keeps its own words, a run keeps its end", () => {
  const events = parseFamily("tec_ics", fixture("tec-kulturnetz-tuebingen.ics"), KULTURNETZ);
  const umbruch = events.find((e) => e.title === "USA im Umbruch");
  assert.match(umbruch?.venueText ?? "", /Spendhausstraße 6, 72764 Reutlingen/);

  const esna = events.find((e) => e.title.startsWith("Die Farben des Kosmos"));
  assert.deepEqual(
    { startsAt: esna?.startsAt, endsAt: esna?.endsAt, allDay: esna?.allDay },
    { startsAt: "2026-10-29T19:00:00", endsAt: "2027-01-31T17:00:00", allDay: false },
  );
  assert.match(esna?.url ?? "", /^https:\/\/www\.kulturnetz-tuebingen\.de\/event\//);
});

test("a town that leaves the config takes its Kulturnetz rows with it", () => {
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
  const db: Db = new DatabaseSync(":memory:");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at,
                        first_seen_at, last_seen_at)
     VALUES ('tec_ics', 'x', 'Tübingen', 'Konzert', 'konzert', '2026-12-01T17:00:00',
             '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  ).run();
  const pruned = pruneDepartedTowns(db, [{ municipality: "Eningen unter Achalm" }] as CalendarConfig[], {});
  assert.equal(pruned, 1);
});
