import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import type { Db } from "../db/index.ts";
import { getEvent, listEvents } from "./events.ts";
import { effectiveEnd } from "./time.ts";
import { contaoLabelEnd, parseHwTypo3, parseIcs } from "../pipeline/sources/municipal-events.ts";

/**
 * When a Termin is over, asked through the readers the app uses. The clock is Berlin's; in
 * December that is UTC+1, in July UTC+2.
 */

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  return db as unknown as Db;
}

function add(db: Db, starts: string, ends: string | null, allDay = false): number {
  const res = db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at, ends_at,
                        all_day, lat, lon, coord_precision, drive_minutes, family_ok, first_seen_at, last_seen_at)
     VALUES ('hw_typo3', ?, 'Eningen', 'Dorffest', 'dorffest', ?, ?, ?, 48.5, 9.2, 'municipality', 10, 1, 'x', 'x')`,
  ).run(`${starts}/${ends}`, starts, ends, allDay ? 1 : 0);
  return Number(res.lastInsertRowid);
}

const cases: Array<{ name: string; starts: string; ends: string | null; on: string[]; over: string[] }> = [
  {
    name: "a run with a date-only end is on until that day closes",
    starts: "2026-12-04", ends: "2026-12-06",
    on: ["2026-12-05T12:00:00+01:00", "2026-12-06T00:01:00+01:00", "2026-12-06T18:00:00+01:00"],
    over: ["2026-12-07T00:01:00+01:00"],
  },
  {
    name: "an end after midnight belongs to the night after the start",
    starts: "2026-07-04T18:00:00", ends: "2026-07-04T01:00:00",
    on: ["2026-07-04T09:00:00+02:00", "2026-07-04T23:00:00+02:00", "2026-07-05T00:30:00+02:00"],
    over: ["2026-07-05T01:30:00+02:00"],
  },
  {
    name: "a zoned end is compared as an instant, not as text",
    starts: "2026-12-06T13:00:00Z", ends: "2026-12-06T16:00:00Z",
    on: ["2026-12-06T16:30:00+01:00"], over: ["2026-12-06T17:30:00+01:00"],
  },
  {
    name: "an all-day row stored on Berlin midnight is on through its own day",
    starts: "2026-09-26T22:00:00.000Z", ends: null,
    on: ["2026-09-27T15:00:00+02:00"], over: ["2026-09-28T00:01:00+02:00"],
  },
  {
    name: "an end equal to the start is no stated end",
    starts: "2026-12-06T14:00:00", ends: "2026-12-06T14:00:00",
    on: ["2026-12-06T15:00:00+01:00"], over: ["2026-12-07T00:01:00+01:00"],
  },
  {
    name: "an end clock that would mean nearly a whole day is a typo, and only the start day counts",
    starts: "2026-12-06T14:00:00", ends: "2026-12-06T12:00:00",
    on: ["2026-12-06T15:00:00+01:00"], over: ["2026-12-07T08:00:00+01:00"],
  },
];

for (const c of cases) {
  test(`over: ${c.name}`, () => {
    const db = freshDb();
    const id = add(db, c.starts, c.ends);
    for (const [moments, on] of [[c.on, true], [c.over, false]] as const) {
      for (const at of moments) {
        assert.equal(listEvents(db, {}, new Date(at)).length === 1, on, `list at ${at}`);
        assert.equal(getEvent(db, id, new Date(at)) !== null, on, `sheet at ${at}`);
      }
    }
  });
}

test("asking for a run's last day finds it, asking for the morning after a late night does not", () => {
  const db = freshDb();
  add(db, "2026-12-04", "2026-12-06");
  add(db, "2026-07-04T18:00:00", "2026-07-05T01:00:00");
  add(db, "2026-09-26T22:00:00.000Z", null, true);
  const on = (day: string, now: string): number => listEvents(db, { from: day, to: day }, new Date(now)).length;
  assert.equal(on("2026-12-06", "2026-12-01T12:00:00+01:00"), 1);
  assert.equal(on("2026-07-04", "2026-07-01T12:00:00+02:00"), 1);
  assert.equal(on("2026-07-05", "2026-07-01T12:00:00+02:00"), 0, "Saturday's party is not on Sunday");
  assert.equal(on("2026-09-26", "2026-09-20T12:00:00+02:00"), 0, "Berlin's 27th is not the 26th");
  assert.equal(on("2026-09-27", "2026-09-20T12:00:00+02:00"), 1);
});

test("a walk before sunrise is on the day it is on, and a late party sorts as an evening, not as a run", () => {
  const db = freshDb();
  const party = add(db, "2027-05-08T18:00:00", "2027-05-09T01:00:00");
  const run = add(db, "2027-05-08", "2027-05-16");
  const walk = add(db, "2027-05-08T04:00:00", "2027-05-08T05:45:00");
  const rows = listEvents(db, { from: "2027-05-08", to: "2027-05-08" }, new Date("2027-05-01T12:00:00+02:00"));
  assert.deepEqual(rows.map((r) => r.id), [walk, party, run]);
});

test("a night that ends at one o'clock reads as that evening, not as running until tomorrow", () => {
  const db = freshDb();
  const card = getEvent(db, add(db, "2026-07-04T18:00:00", "2026-07-05T01:00:00"), new Date("2026-07-04T12:00:00+02:00"));
  assert.equal(card?.end_day, "2026-07-04");
  assert.equal(card?.end_time_label, "01:00");
});

test("the parsers put an end after midnight on the next day, unless the source names the end day", () => {
  assert.equal(contaoLabelEnd("2026-12-31T18:00:00+01:00", "31.12.2026, 18:00–01:00"), "2027-01-01T01:00:00+01:00");
  assert.equal(contaoLabelEnd("2026-09-02T07:00:00+02:00", "02.09.2026, 07:00–13:00"), "2026-09-02T13:00:00+02:00");
  const hw = (date: string, time: string) => parseHwTypo3(
    `<div class="hw_fe__record hwveranstaltung__record" id="hwveranstaltung__record__1">
       <h3 class="hw_record__title">Dorffest</h3>
       <div class="hw_record__date"><span class="hw_record__value__text">${date}</span></div>
       <div class="hw_record__time"><span class="hw_record__value__text">${time}</span></div></div>`,
    "https://www.example.de/kalender",
  )[0]?.endsAt;
  assert.equal(hw("04.07.2026", "18:00 Uhr bis 01:00 Uhr"), "2026-07-05T01:00:00");
  // Three evenings, and the last one ends in the night after the last day named.
  assert.equal(hw("04.07.2026 bis 06.07.2026", "18:00 Uhr bis 01:00 Uhr"), "2026-07-07T01:00:00");
  // One night written out, or two evenings: the source's own end stands.
  assert.equal(hw("04.07.2026 bis 05.07.2026", "18:00 Uhr bis 01:00 Uhr"), "2026-07-05T01:00:00");
  // A camp from Friday evening to Sunday noon ends on Sunday.
  assert.equal(hw("03.07.2026 bis 05.07.2026", "18:00 Uhr bis 12:00 Uhr"), "2026-07-05T12:00:00");
});

test("an iCalendar date-only end is exclusive", () => {
  const ends = (start: string, end: string) => parseIcs(
    `BEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Weihnachtsmarkt\r\nDTSTART;VALUE=DATE:${start}\r\nDTEND;VALUE=DATE:${end}\r\nEND:VEVENT`,
  )[0]?.endsAt;
  assert.equal(ends("20261204", "20261207"), "2026-12-06");
  assert.equal(ends("20261231", "20270101"), "2026-12-31", "a one-day Termin ends on its own day");
  assert.equal(ends("20261204", "20261204"), "2026-12-04", "a feed that writes it inclusive loses no day");
});

test("effectiveEnd answers a Berlin wall clock whatever the source wrote", () => {
  assert.equal(effectiveEnd("2026-09-12T18:00:00", null), "2026-09-12T23:59:59");
  assert.equal(effectiveEnd("2026-09-12T18:00:00", "2026-09-14"), "2026-09-14T23:59:59");
  assert.equal(effectiveEnd("2026-12-06T13:00:00Z", "2026-12-06T16:00:00Z"), "2026-12-06T17:00:00");
});
