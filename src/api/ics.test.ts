import { test } from "node:test";
import assert from "node:assert/strict";
import { whenOf } from "../core/public.ts";
import type { PublicEvent } from "../core/public-types.ts";
import { eventIcs } from "./ics.ts";
import { GOOGLE, openTestDb, PUBLIC, sessionCookieFor, startApp } from "./test-server.ts";

/** A Termin for the phone's calendar: `/termine/:id.ics`. */

const NOW = new Date("2026-12-26T09:00:00Z");

const event = (over: Partial<PublicEvent> = {}): PublicEvent => ({
  id: 7,
  title: "Laternenlauf",
  summary: null,
  starts_at: "",
  ends_at: null,
  starts_local: "2027-01-10T15:00",
  ends_local: null,
  all_day: false,
  municipality: "Metzingen",
  venue_text: "Kelter",
  organizer: null,
  host: null,
  url: null,
  lat: null,
  lon: null,
  coord_precision: null,
  price: null,
  signup: null,
  family: "accepted",
  outing_id: null,
  drive_minutes_from_eningen: 12,
  photos: [],
  app_url: "https://wohin.example.de/termine/7",
  ...over,
});

/** The file's lines with folded ones put together again. */
const lines = (e: PublicEvent, now = NOW): string[] => eventIcs(e, now).replace(/\r\n /g, "").split("\r\n");
const value = (all: string[], name: string): string | undefined => all.find((l) => l.startsWith(name))?.slice(name.length);

test("the entry says what, when and where, and to check before leaving", () => {
  const ics = lines(event({ ends_local: "2027-01-10T17:30" }));
  assert.equal(value(ics, "UID:"), "termin-7@wohin.example.de");
  assert.equal(value(ics, "SUMMARY:"), "Laternenlauf");
  assert.equal(value(ics, "DTSTART:"), "20270110T140000Z");
  assert.equal(value(ics, "DTEND:"), "20270110T163000Z");
  assert.equal(value(ics, "LOCATION:"), "Kelter\\, Metzingen");
  assert.equal(value(ics, "DESCRIPTION:"), "Vor der Fahrt prüfen: https://wohin.example.de/termine/7");
  assert.equal(ics.at(-1), "", "every line ends in CRLF");
});

test("the town is left out of the address only where the venue names it as a word", () => {
  for (const [venue_text, municipality, address] of [
    ["Schulmensa", "Ulm", "Schulmensa\\, Ulm"],
    ["Beurener Straße 3", "Beuren", "Beurener Straße 3\\, Beuren"],
    ["Kelter, 72555 Metzingen", "Metzingen", "Kelter\\, 72555 Metzingen"],
    [null, "Metzingen", "Metzingen"],
  ] as const) {
    assert.equal(value(lines(event({ venue_text, municipality })), "LOCATION:"), address);
  }
});

test("the end is the announced one or none", () => {
  for (const [starts_local, ends_local, end, lastDay] of [
    ["2027-01-10T15:00", null, null, null],
    ["2027-01-10T15:00", "2027-01-10T15:00", null, null],
    ["2027-01-10T18:00", "2027-01-10T01:00", "2027-01-11T01:00", null], // the night after
    ["2027-01-10T14:00", "2027-01-10T12:00", null, null], // nobody can say what was meant
    ["2027-01-10T14:00", "2027-01-08T12:00", null, null],
    ["2027-01-10T14:00", "2027-01-10", null, null],
    ["2027-01-10T14:00", "2027-01-12", null, "2027-01-12"],
    ["2027-01-10", "2027-01-12", "2027-01-12", null],
    ["2027-01-10", "2027-01-12T16:00", "2027-01-12", null],
    ["2027-01-10", "2027-01-10", null, null],
  ] as const) {
    assert.deepEqual(whenOf({ starts_local, ends_local }), { start: starts_local, end, lastDay }, `${starts_local} to ${ends_local}`);
  }
  const run = lines(event({ ends_local: "2027-01-12" }));
  assert.equal(value(run, "DTEND"), undefined);
  assert.equal(value(run, "DESCRIPTION:"), "Läuft laut Ankündigung bis 12.1.2027.\\nVor der Fahrt prüfen: https://wohin.example.de/termine/7");
});

test("a Termin without a time is an all-day entry, its last day included", () => {
  for (const [ends_local, end] of [[null, "20270111"], ["2027-01-12", "20270113"]] as const) {
    const ics = lines(event({ starts_local: "2027-01-10", ends_local }));
    assert.equal(value(ics, "DTSTART;VALUE=DATE:"), "20270110");
    assert.equal(value(ics, "DTEND;VALUE=DATE:"), end);
    assert.equal(value(ics, "TRIGGER:"), "-PT360M");
  }
});

test("the reminder comes at six the evening before, also over a change of clocks, and never for the past", () => {
  // From 18:00 to 15:00 the next day are 21 hours, 20 in the night to summer time and 22 in October.
  for (const [start, minutes] of [["2027-01-10T15:00", 1260], ["2027-03-28T15:00", 1200], ["2027-10-31T15:00", 1320]] as const) {
    assert.equal(value(lines(event({ starts_local: start })), "TRIGGER:"), `-PT${minutes}M`, start);
  }
  assert.equal(value(lines(event({ starts_local: "2026-12-27T15:00" }), new Date("2026-12-26T18:00:00Z")), "TRIGGER:"), undefined);
});

test("no title can break out of its line, and no line is longer than 75 bytes", () => {
  const title = `Bäckerei; Käse, Brot \\ mehr\r\nBEGIN:VALARM\u0007 ${"Übergröße ".repeat(20)}🎪`;
  const ics = eventIcs(event({ title }), NOW);
  for (const line of ics.split("\r\n")) {
    assert.ok(Buffer.byteLength(line) <= 75, line);
    assert.ok(!line.includes("\n"));
    assert.ok(!line.includes("�"));
  }
  assert.equal(ics.split("\r\n").filter((l) => l === "BEGIN:VALARM").length, 1);
  assert.ok(value(ics.replace(/\r\n /g, "").split("\r\n"), "SUMMARY:")!.startsWith("Bäckerei\\; Käse\\, Brot \\\\ mehr\\nBEGIN:VALARM Übergröße"));
});

test("the file is as public as the app, and only for a Termin the open data shows", async () => {
  const at = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const seed = (dbPath: string) => {
    const db = openTestDb(dbPath);
    const add = db.prepare(
      `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at, family_ok, drive_minutes,
                          first_seen_at, last_seen_at, source_cancelled)
       VALUES (?, 'test', ?, 'Metzingen', 'Laternenlauf', 'laternenlauf', ?, ?, 12, '2026-09-01', '2026-09-01', ?)`,
    );
    add.run(1, "a", at, 1, 0);
    add.run(2, "b", at, 1, 1); // called off
    add.run(3, "c", at, 0, 0); // not for families
    db.close();
  };
  const open = await startApp(PUBLIC);
  seed(open.dbPath);
  const res = await fetch(`${open.origin}/termine/1.ics`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/calendar; charset=utf-8");
  assert.match(await res.text(), new RegExp(`^BEGIN:VCALENDAR\\r\\n[^]*DTSTART;VALUE=DATE:${at.replaceAll("-", "")}\\r\\n`));
  for (const id of ["2", "3", "4", "99999999999999999999"]) assert.equal((await fetch(`${open.origin}/termine/${id}.ics`)).status, 404, id);

  const closed = await startApp(GOOGLE);
  seed(closed.dbPath);
  const stranger = await fetch(`${closed.origin}/termine/1.ics`, { redirect: "manual" });
  assert.equal(stranger.status, 302);
  const member = await fetch(`${closed.origin}/termine/1.ics`, { headers: { cookie: sessionCookieFor(closed.dbPath, 1) } });
  assert.equal(member.status, 200);
});
