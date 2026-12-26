import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { HOUSEHOLD_USER_ID, type Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addBookmark, listBookmarks } from "./bookmarks.ts";
import { eventStatus, getEvent, listEvents, listHosts } from "./events.ts";
import { publicEvent, publicEvents } from "./public.ts";
import { parseJsonLd, parseIcs } from "../pipeline/sources/municipal-events.ts";
import { dueNewEvents, dueOverview, dueReminders } from "../push/schedule.ts";

/** A Termin that is cancelled, postponed or withdrawn, through every reader that shows one. */

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, migrations), "utf8"));
  }
  return db as unknown as Db;
}

let n = 0;
function add(db: Db, title: string, extra: { signup?: string; sourceCancelled?: boolean; withdrawn?: boolean } = {}): number {
  const res = db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at, all_day, signup,
                        source_cancelled, withdrawn_at, lat, lon, coord_precision, drive_minutes, family_ok,
                        first_seen_at, last_seen_at)
     VALUES ('contao_microdata', ?, 'Eningen unter Achalm', ?, ?, '2026-12-12T14:00:00', 0, ?, ?, ?,
             48.5, 9.2, 'municipality', 10, 1, 'x', 'x')`,
  ).run(`e${n++}`, title, title.toLowerCase(), extra.signup ?? null, extra.sourceCancelled ? 1 : 0,
    extra.withdrawn ? "2026-12-10T02:30:00Z" : null);
  return Number(res.lastInsertRowid);
}

const NOW = new Date("2026-12-11T12:00:00+01:00");
const titles = (rows: Array<{ title: string }>): string[] => rows.map((r) => r.title).sort();

test("the source's own words: cancelled, postponed, or on", () => {
  const rows: Array<[string, string | null, "cancelled" | "postponed" | null]> = [
    ["[Fällt aus!] Workshop: Vater und Kind in Ludwigsburg", null, "cancelled"],
    ["ABGESAGT: Kinderfest", null, "cancelled"],
    ["Weihnachtsmarkt entfällt", null, "cancelled"],
    ["Kinderkino ENTFÄLLT!", null, "cancelled"],
    ["Bilderbuchkino - fällt leider aus", null, "cancelled"],
    ["Bilderbuchkino fällt wegen Krankheit aus", null, "cancelled"],
    ["Kinderturnen findet nicht statt", null, "cancelled"],
    ["Absage: Laternenumzug", null, "cancelled"],
    ["Kinderfest", "Die Veranstaltung ist leider abgesagt.", "cancelled"],
    ["Kinderfest", "Der Termin entfällt.", "cancelled"],
    ["Verschoben: Kinderfest", null, "postponed"],
    ["Kinderfest (neuer Termin)", null, "postponed"],
    ["Kinderfest", "Die Veranstaltung wird verschoben.", "postponed"],
    ["Vorlesen bei Oma Erna - ABGESAGT", null, "cancelled"],
    ["Abgesagt: Draußen bei Wind und Wetter", null, "cancelled"],
    ["Draußen bei Wind und Wetter - ABGESAGT", null, "cancelled"],
    ["Entfällt: Preisbinokel", null, "cancelled"],
    ["Kinderfest", "Die Veranstaltung muss leider abgesagt werden.", "cancelled"],
    ["Kinderfest", "Die Veranstaltung entfällt, Eintrittsgelder werden erstattet.", "cancelled"],
    // On, although a word of it is there.
    ["Kinderfest", null, null],
    ["Der Tag, an dem der Strom ausfällt", null, null],
    ["Kasperle fällt aus allen Wolken", null, null],
    ["Kinderfest (entfällt bei starkem Regen)", null, null],
    ["Kinderfest", "Bei Regen entfällt die Veranstaltung.", null],
    ["Kinderfest", "Bei zu wenig Anmeldungen kann der Kurs abgesagt werden.", null],
    ["Kinderfest", "Die Führung wird bei schlechtem Wetter verschoben.", null],
    ["Kinderfest", "Für Kinder entfällt der Eintritt.", null],
    ["Kinderfest", "Die Anmeldung entfällt.", null],
    ["Kinderfest", "Die Teilnahmegebühr für Kinder entfällt.", null],
    ["Kinderfest wird nicht abgesagt", null, null],
    ["Kinderfest", "Anmeldung bis Freitag. Wer absagt, meldet sich bitte telefonisch.", null],
  ];
  for (const [title, signup, want] of rows) {
    assert.equal(eventStatus(title, signup), want, `${title} | ${signup}`);
  }
});

test("a Termin that does not take place is never suggested", () => {
  const db = freshDb();
  add(db, "Kinderfest");
  add(db, "Kinderkino entfällt");
  add(db, "Verschoben: Kindertheater");
  add(db, "Laternenumzug", { sourceCancelled: true });
  add(db, "Wintermärchen", { withdrawn: true });

  assert.deepEqual(titles(listEvents(db, {}, NOW)), ["Kinderfest"], "the deck");
  assert.equal(listHosts(db, {}, NOW).reduce((s, h) => s + h.events, 0), 1, "the count beside the organiser");
  assert.deepEqual(titles(publicEvents(db, {}, { now: NOW }).items), ["Kinderfest"], "open data");
  assert.deepEqual(dueOverview(db, new Date("2026-12-12T08:00:00+01:00")).map((p) => p.body), ["Kinderfest"]);
  // Something has been announced before, or the first run would only take stock.
  const known = add(db, "Schon bekannt");
  db.prepare("INSERT INTO event_announced (event_id, announced_at) VALUES (?, 'x')").run(known);
  assert.deepEqual(dueNewEvents(db, NOW).map((p) => p.body), ["Kinderfest"]);
});

test("the calendar leaves them out too, unless this family bookmarked them", () => {
  const db = freshDb();
  add(db, "Kinderfest");
  add(db, "Verschoben: Kindertheater");
  const cancelled = add(db, "Kinderkino entfällt");
  const withdrawn = add(db, "Wintermärchen", { withdrawn: true });
  const calendar = (viewer?: number) =>
    listEvents(db, { includeFull: true, ...(viewer === undefined ? {} : { bookmarkedBy: viewer }) }, NOW);

  assert.deepEqual(titles(calendar(HOUSEHOLD_USER_ID)), ["Kinderfest", "Verschoben: Kindertheater"]);
  addBookmark(db, HOUSEHOLD_USER_ID, cancelled, NOW);
  addBookmark(db, HOUSEHOLD_USER_ID, withdrawn, NOW);

  const own = calendar(HOUSEHOLD_USER_ID);
  const flags = Object.fromEntries(own.map((e) => [e.title, [e.cancelled, e.postponed, e.withdrawn]]));
  assert.deepEqual(flags, {
    "Kinderfest": [false, false, false],
    "Verschoben: Kindertheater": [false, true, false],
    "Kinderkino entfällt": [true, false, false],
    "Wintermärchen": [false, false, true],
  });
  assert.equal(calendar().length, 2, "a guest, or another family, does not get them");
  assert.deepEqual(titles(listEvents(db, { bookmarkedBy: HOUSEHOLD_USER_ID }, NOW)), ["Kinderfest"],
    "a bookmark does not put it back into the suggestions");
  assert.deepEqual(listBookmarks(db, HOUSEHOLD_USER_ID, NOW).map((e) => [e.cancelled, e.withdrawn]), [[true, false], [false, true]]);
});

test("the sheet still opens and says it; open data, which cannot say it, answers nothing", () => {
  const db = freshDb();
  const id = add(db, "Laternenumzug", { sourceCancelled: true });
  assert.equal(getEvent(db, id, NOW)?.cancelled, true);
  assert.equal(publicEvent(db, id, { now: NOW }), null);
});

test("a reminder says that the Termin is off instead of inviting to it", () => {
  const db = freshDb();
  const evening = new Date("2026-12-11T18:00:00+01:00");
  for (const id of [
    add(db, "Kinderfest"),
    add(db, "Kinderkino entfällt"),
    add(db, "Verschoben: Kindertheater"),
    add(db, "Wintermärchen", { withdrawn: true }),
  ]) addBookmark(db, HOUSEHOLD_USER_ID, id, NOW);
  const bodies = Object.fromEntries(dueReminders(db, HOUSEHOLD_USER_ID, evening).map((p) => [p.title, p.body]));
  assert.deepEqual(bodies, {
    "Kinderfest": "morgen um 14:00 · Eningen unter Achalm",
    "Kinderkino entfällt": "Fällt aus, sagt der Veranstalter.",
    "Verschoben: Kindertheater": "Verschoben, sagt der Veranstalter. Bitte vorher nach dem neuen Termin sehen.",
    "Wintermärchen": "Steht nicht mehr im Kalender des Veranstalters. Bitte vorher nachfragen.",
  });
});

test("a calendar's own status field is read", () => {
  const ics = (status: string) => parseIcs(
    `BEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Kinderfest\r\nDTSTART:20261212T130000Z\r\n${status}END:VEVENT`,
  )[0]?.cancelled ?? false;
  assert.equal(ics("STATUS:CANCELLED\r\n"), true);
  assert.equal(ics("STATUS:CONFIRMED\r\n"), false);
  assert.equal(ics(""), false);
  const ld = (status: string) => parseJsonLd(
    `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event", name: "Kinderfest", startDate: "2026-12-12T14:00", eventStatus: status,
    })}</script>`, "https://www.example.de/",
  )[0]?.cancelled ?? false;
  assert.equal(ld("https://schema.org/EventCancelled"), true);
  assert.equal(ld("https://schema.org/EventScheduled"), false);
});
