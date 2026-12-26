import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../db/index.ts";
import {
  dayOf, eventRange, getEvent, listEvents, MAX_RANGE_DAYS, nextOccurrence, timeLabel, whenLabel,
} from "./events.ts";

const TODAY = "2026-09-12"; // a Saturday

test("whenLabel names the two days that matter and dates the rest", () => {
  assert.equal(whenLabel("2026-09-12", TODAY), "heute");
  assert.equal(whenLabel("2026-09-13", TODAY), "morgen");
  assert.equal(whenLabel("2026-09-19", TODAY), "Sa 19.9.");
  assert.equal(whenLabel("2026-10-01", TODAY), "Do 1.10.");
});

test("whenLabel crosses a month and a year boundary", () => {
  assert.equal(whenLabel("2026-10-01", "2026-09-30"), "morgen");
  assert.equal(whenLabel("2027-01-01", "2026-12-31"), "morgen");
  assert.equal(whenLabel("2027-01-02", "2026-12-31"), "Sa 2.1.");
});

test("a run of days already under way is on TODAY, not on its start date", () => {
  // 36 of the 37 recurring feeds are one row spanning a run of dates. An exhibition that
  // opened in June and closes in February is on today.
  assert.equal(nextOccurrence("2026-06-18T08:00:00Z", TODAY), TODAY);
  assert.equal(whenLabel(nextOccurrence("2026-06-18T08:00:00Z", TODAY), TODAY), "heute");
  // One that has not started yet keeps its own date.
  assert.equal(nextOccurrence("2026-09-19T10:00:00+02:00", TODAY), "2026-09-19");
});

test("timeLabel takes the clock the source wrote, and refuses to invent one", () => {
  assert.equal(timeLabel("2026-09-12T18:00:00+02:00", false), "18:00");
  assert.equal(timeLabel("2026-09-12T07:00:00+02:00", false), "07:00");
  assert.equal(timeLabel("2026-09-12", true), null, "a VALUE=DATE start has no clock");
  assert.equal(timeLabel("2026-09-12T09:30:00+02:00", true), null, "all-day wins over a stamp");
});

test("a zoned stamp is converted to Berlin, never sliced out of the string", () => {
  // The measured bug, and it is the "confidently wrong" kind rather than the missing kind:
  // reading `iso.slice(0, 10)` and `iso.slice(11, 16)` prints whatever zone the source
  // happened to store. Over the deck that was 226 of 282 rows at the wrong clock and 10 at
  // the wrong DAY — every one of those an all-day Termin sitting on Berlin midnight and
  // advertised the day before. See `core/time.ts`.
  assert.equal(dayOf("2026-09-26T22:00:00.000Z"), "2026-09-27", "22:00 UTC is Berlin's next day");
  assert.equal(timeLabel("2026-09-11T13:00:00.000Z", false), "15:00", "not 13:00");
  // November, when Berlin is +01:00 rather than +02:00, so a fixed offset would be wrong.
  assert.equal(timeLabel("2026-11-21T13:30:00.000Z", false), "14:30");
  // A naive stamp is already a Berlin wall clock and must survive untouched.
  assert.equal(dayOf("2026-09-09T14:00:00"), "2026-09-09");
  assert.equal(timeLabel("2026-09-09T14:00:00", false), "14:00");
});

test("morgen is the next calendar day, and does not depend on the time zone", () => {
  // `localDay` of "midnight UTC plus a day" would be right for Berlin and wrong west of
  // Greenwich, where it lands back on today and turns `morgen` into `heute`.
  assert.equal(whenLabel("2026-09-13", "2026-09-12"), "morgen");
  assert.equal(whenLabel("2026-11-01", "2026-10-31"), "morgen", "across the clock change");
  assert.equal(whenLabel("2026-03-30", "2026-03-29"), "morgen", "and back the other way");
});

// ── the query ─────────────────────────────────────────────────────────────────────

/**
 * The base corpus, plus — behind a flag — the three rows the venue-event columns need.
 *
 * Flagged rather than always present because the assertions above enumerate the whole result
 * by title, and a fixture that quietly grows makes those tests say something they were not
 * written to say.
 */
function fixture(venueRows = false): Db {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE event (
    id INTEGER PRIMARY KEY, source_kind TEXT, external_id TEXT, municipality TEXT,
    title TEXT, summary TEXT, venue_text TEXT, organizer TEXT, url TEXT,
    starts_at TEXT, ends_at TEXT, all_day INTEGER DEFAULT 0,
    price TEXT, signup TEXT, audience TEXT, outing_id INTEGER,
    lat REAL, lon REAL, coord_precision TEXT, drive_minutes INTEGER,
    family_ok INTEGER, family_verdict TEXT, host_key TEXT,
    source_cancelled INTEGER NOT NULL DEFAULT 0, withdrawn_at TEXT)`);
  // The venue an event may be attached to. Only 44 of ~2 500 rows have one, so the read path
  // LEFT JOINs it and this fixture holds exactly one place plus events that do not use it.
  db.exec(`CREATE TABLE outing (id INTEGER PRIMARY KEY, slug TEXT, name TEXT)`);
  db.exec(`INSERT INTO outing (id, slug, name)
           VALUES (3984, 'freilichtmuseum-beuren', 'Freilichtmuseum Beuren')`);
  // The picture ladder reads this on every card. Shape only — the rows each test needs are
  // inserted by that test, so the enumerating assertions above still say what they were
  // written to say.
  db.exec(`CREATE TABLE image (
    id INTEGER PRIMARY KEY, outing_id INTEGER, event_id INTEGER, host_key TEXT,
    tier TEXT, url TEXT, local_path TEXT, is_primary INTEGER DEFAULT 0, rights TEXT DEFAULT 'free',
    licence TEXT, attribution TEXT, author TEXT, source_url TEXT, created_at TEXT)`);
  const add = (e: Record<string, unknown>) => {
    const row = {
      municipality: "Eningen unter Achalm", summary: null, venue_text: null, organizer: null,
      url: null, ends_at: null, all_day: 0, lat: 48.5, lon: 9.3,
      price: null, signup: null, audience: null, outing_id: null,
      coord_precision: "municipality", drive_minutes: 8, family_ok: 1, family_verdict: null,
      host_key: null,
      ...e,
    } as Record<string, unknown>;
    db.prepare(
      `INSERT INTO event (municipality, title, summary, venue_text, organizer, url, starts_at,
        ends_at, all_day, price, signup, audience, outing_id, lat, lon, coord_precision,
        drive_minutes, family_ok, family_verdict, host_key)
       VALUES (:municipality, :title, :summary, :venue_text, :organizer, :url, :starts_at,
        :ends_at, :all_day, :price, :signup, :audience, :outing_id, :lat, :lon,
        :coord_precision, :drive_minutes, :family_ok, :family_verdict, :host_key)`,
    ).run(row as never);
  };

  add({ title: "Kinderfest", starts_at: "2026-09-12T14:00:00+02:00" });
  add({ title: "Kinderkleiderbörse", starts_at: "2026-09-13T10:00:00+02:00" });
  add({ title: "Herbstmarkt", starts_at: "2026-09-19T10:00:00+02:00", drive_minutes: 40 });
  add({ title: "Laufende Ausstellung", starts_at: "2026-06-18T08:00:00Z", ends_at: "2027-02-28T16:00:00Z" });
  add({ title: "Gestern schon vorbei", starts_at: "2026-09-11T10:00:00+02:00" });
  add({ title: "Erst im Dezember", starts_at: "2026-12-01T10:00:00+02:00" });
  add({ title: "Unbeurteilt", starts_at: "2026-09-12T15:00:00+02:00", family_ok: null });
  add({ title: "Abgelehnt", starts_at: "2026-09-12T16:00:00+02:00", family_ok: 0 });
  if (!venueRows) return db as unknown as Db;

  add({
    title: "Wir flechten einen kleinen Korb", starts_at: "2026-09-14T14:00:00+02:00",
    signup: "Die Veranstaltung ist leider ausgebucht!", price: "25,50 € zzgl. Museumseintritt",
    outing_id: 3984, venue_text: "Freilichtmuseum Beuren",
  });
  add({ title: "Bilderbuchkino AUSGEBUCHT", starts_at: "2026-09-15T14:00:00+02:00" });
  // A zoned stamp that crosses midnight: this is Berlin's 27th, not the 26th the raw string
  // starts with. All-day, which is how the harvest stores a day with no clock on it.
  add({ title: "KINDERWELT", starts_at: "2026-09-26T22:00:00.000Z", all_day: 1 });
  add({
    title: "Backhaustag", starts_at: "2026-09-16T14:00:00+02:00", outing_id: 3984,
    price: "nur Museumseintritt", signup: "mit Voranmeldung · Maximal 7 Personen",
    audience: "FAMILIEN-FERIEN-PROGRAMM",
  });
  return db as unknown as Db;
}

const NOON = new Date("2026-09-12T12:00:00Z");

test("only judged-suitable, unfinished events inside the horizon are listed", () => {
  const titles = listEvents(fixture(), {}, NOON).map((e) => e.title);
  assert.deepEqual(titles, ["Laufende Ausstellung", "Kinderfest", "Kinderkleiderbörse", "Herbstmarkt"]);
});

test("undecided is not the same as suitable", () => {
  // The whole point of the NULL verdict: 1 581 rows say too little to judge, and they stay off
  // the deck rather than being treated as a yes.
  const events = listEvents(fixture(), {}, NOON);
  assert.equal(events.some((e) => e.title === "Unbeurteilt"), false);
  assert.equal(events.some((e) => e.title === "Abgelehnt"), false);
});

test("an event open to everyone is listed, and says so apart from an accepted one", () => {
  const db = fixture();
  db.prepare(
    `INSERT INTO event (municipality, title, starts_at, lat, lon, coord_precision, drive_minutes,
                        family_ok, family_verdict)
     VALUES ('Eningen unter Achalm', 'Eninger Weihnachtsmarkt', '2026-09-12T17:00:00+02:00',
             48.5, 9.3, 'municipality', 8, 2, 'open to everyone: Christmas market')`,
  ).run();
  const events = listEvents(db, {}, NOON);
  const markt = events.find((e) => e.title === "Eninger Weihnachtsmarkt");
  assert.equal(markt?.family, "open");
  assert.equal(events.find((e) => e.title === "Kinderfest")?.family, "accepted");
  assert.equal(getEvent(db, markt!.id, NOON)?.family, "open", "the detail sheet opens it too");
  assert.equal(events.some((e) => e.title === "Unbeurteilt" || e.title === "Abgelehnt"), false);
});

test("the drive cap is honoured, and events sort by imminence", () => {
  const near = listEvents(fixture(), { maxDriveMinutes: 20 }, NOON);
  assert.equal(near.some((e) => e.title === "Herbstmarkt"), false, "40 minutes is outside a 20 cap");
  assert.deepEqual(
    near.map((e) => e.next_occurrence),
    [...near.map((e) => e.next_occurrence)].sort(),
    "soonest first",
  );
});

test("an event with no stated end survives its own day and no longer", () => {
  const db = fixture(true);
  // Berlin, not UTC. In September the two are two hours apart, and the day that matters is
  // the one on the kitchen clock: 21:00 on the 12th is still the 12th.
  const evening = new Date("2026-09-12T19:00:00Z");
  assert.equal(listEvents(db, {}, evening).some((e) => e.title === "Kinderfest"), true);
  const nextDay = new Date("2026-09-13T09:00:00Z");
  assert.equal(listEvents(db, {}, nextDay).some((e) => e.title === "Kinderfest"), false);
});

test("the household's day turns at its own midnight, not at UTC's", () => {
  // The measured bug: `toISOString().slice(0, 10)` names yesterday for the two hours of a
  // German summer evening when somebody is most likely to be planning tomorrow. It reached
  // the screen as `in -1 Tagen` on a card that had already happened.
  const db = fixture(true);
  const justBefore = new Date("2026-09-12T21:30:00Z"); // 23:30 Berlin, still the 12th
  const justAfter = new Date("2026-09-12T22:30:00Z"); // 00:30 Berlin, now the 13th

  assert.equal(listEvents(db, {}, justBefore).find((e) => e.title === "Kinderfest")?.when_label, "heute");
  assert.equal(listEvents(db, {}, justAfter).some((e) => e.title === "Kinderfest"), false);
  // And the day after has moved on with it, rather than still calling the 12th today.
  assert.equal(
    listEvents(db, {}, justAfter).find((e) => e.title === "Kinderkleiderbörse")?.when_label,
    "heute",
  );
});

test("the labels a card shows come off the row", () => {
  const events = listEvents(fixture(), {}, NOON);
  const fest = events.find((e) => e.title === "Kinderfest")!;
  assert.equal(fest.when_label, "heute");
  assert.equal(fest.time_label, "14:00");
  assert.equal(fest.kind, "event");
  assert.equal(fest.coord_precision, "municipality");

  const laufend = events.find((e) => e.title === "Laufende Ausstellung")!;
  assert.equal(laufend.when_label, "heute");
  assert.equal(laufend.time_label, null, "a run under way has no start time today");

  assert.equal(events.find((e) => e.title === "Kinderkleiderbörse")!.when_label, "morgen");
  assert.equal(events.find((e) => e.title === "Herbstmarkt")!.when_label, "Sa 19.9.");
});

test("an all-day row stored on Berlin midnight lists on the day it is actually on", () => {
  // End to end, because the helper being right is not the same as the query using it: this
  // row's raw string starts `2026-09-26`, it is Berlin's 27th, and the calendar used to file
  // it under the Saturday.
  const list = listEvents(fixture(true), { withinDays: 30, limit: 50, includeFull: true }, NOON);
  const kinderwelt = list.find((e) => e.title === "KINDERWELT");
  assert.equal(kinderwelt?.next_occurrence, "2026-09-27");
  assert.equal(kinderwelt?.when_label, "So 27.9.");
  assert.equal(kinderwelt?.time_label, null, "all-day, so no invented clock");
});

test("the stated end is converted by the same rule as the start", () => {
  // The failure this closes: the start went through the zone branch and the end was still
  // being sliced on the phone, so a row read `17:00 bis 16:00` — an end before its own start.
  const list = listEvents(fixture(true), { withinDays: 200, limit: 50, includeFull: true }, NOON);
  const laufend = list.find((e) => e.title === "Laufende Ausstellung");
  assert.equal(laufend?.end_day, "2027-02-28");
  assert.equal(laufend?.end_time_label, "17:00", "February is +01:00, not +02:00");

  const kinderfest = list.find((e) => e.title === "Kinderfest");
  assert.equal(kinderfest?.end_day, null, "no stated end is null, not the start day");
  assert.equal(kinderfest?.end_time_label, null);

  const kinderwelt = list.find((e) => e.title === "KINDERWELT");
  assert.equal(kinderwelt?.end_time_label, null, "all-day gets no end clock either");
});

test("the horizon is a filter, not a suggestion", () => {
  assert.equal(listEvents(fixture(), { withinDays: 1 }, NOON).length, 3, "today and tomorrow");
  assert.equal(
    listEvents(fixture(), { withinDays: 120 }, NOON).some((e) => e.title === "Erst im Dezember"),
    true,
  );
});

// ── ausgebucht ────────────────────────────────────────────────────────────────────

test("an event the source says is full never reaches the deck", () => {
  // The measured failure: `Wir flechten einen kleinen Korb` was accepted, sat on the deck,
  // and its signup line read `Die Veranstaltung ist leider ausgebucht!`. Recommending it
  // would have cost the family a planned Mittwoch.
  const titles = listEvents(fixture(true), { withinDays: 30, limit: 50 }, NOON).map((e) => e.title);
  assert.ok(!titles.includes("Wir flechten einen kleinen Korb"));
  assert.ok(!titles.includes("Bilderbuchkino AUSGEBUCHT"), "the title says it too");
  assert.ok(titles.includes("Backhaustag"), "a bookable event at the same venue still lists");
});

test("the calendar asks for full events and gets them badged", () => {
  const list = listEvents(fixture(true), { withinDays: 30, limit: 50, includeFull: true }, NOON);
  const korb = list.find((e) => e.title === "Wir flechten einen kleinen Korb");
  assert.ok(korb, "a full event is still a fact about the week");
  assert.equal(korb.full, true);
  assert.equal(list.find((e) => e.title === "Backhaustag")?.full, false);
});

test("excluding full events does not eat the LIMIT", () => {
  // Filtering in SQL rather than after the query: asking for two must give two bookable
  // events, not two rows of which one is then thrown away.
  const list = listEvents(fixture(true), { withinDays: 30, limit: 2 }, NOON);
  assert.equal(list.length, 2);
  assert.ok(list.every((e) => !e.full));
});

// ── what the source said ──────────────────────────────────────────────────────────

test("price, signup and audience are carried as the source's own words", () => {
  const list = listEvents(fixture(true), { withinDays: 30, limit: 50, includeFull: true }, NOON);
  const backhaus = list.find((e) => e.title === "Backhaustag");
  assert.equal(backhaus?.price, "nur Museumseintritt", "not parsed into a number");
  assert.equal(backhaus?.signup, "mit Voranmeldung · Maximal 7 Personen", "a sentence, not a flag");
  assert.equal(backhaus?.audience, "FAMILIEN-FERIEN-PROGRAMM");
});

test("an event that published no price says so with null, never with free", () => {
  // ADR 0002 in the one place it differs from a place: a forest playground with no fee tag is
  // free, a guided tour with no published price is unknown.
  const kinderfest = listEvents(fixture(), {}, NOON).find((e) => e.title === "Kinderfest");
  assert.equal(kinderfest?.price, null);
  assert.equal(kinderfest?.signup, null);
});

test("a venue event names its place; a municipal event has no place to name", () => {
  const list = listEvents(fixture(true), { withinDays: 30, limit: 50 }, NOON);
  const backhaus = list.find((e) => e.title === "Backhaustag");
  assert.equal(backhaus?.outing_id, 3984);
  assert.equal(backhaus?.outing_slug, "freilichtmuseum-beuren");
  assert.equal(backhaus?.outing_name, "Freilichtmuseum Beuren");

  // The majority case, and the one the LEFT JOIN exists for.
  const kinderfest = list.find((e) => e.title === "Kinderfest");
  assert.equal(kinderfest?.outing_id, null);
  assert.equal(kinderfest?.outing_slug, null);
});

// ── getEvent ──────────────────────────────────────────────────────────────────────

test("getEvent applies the same live window as the list", () => {
  const db = fixture(true);
  const past = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON);
  const ahead = past.find((e) => e.title === "Kinderfest");
  assert.ok(ahead);
  assert.equal(getEvent(db, ahead.id, NOON)?.title, "Kinderfest");

  // Same row, read a fortnight later: over, so no sheet rather than a sheet saying "heute".
  assert.equal(getEvent(db, ahead.id, new Date("2026-09-26T12:00:00Z")), null);
});

test("getEvent still answers for a full event, because a link must not break", () => {
  const db = fixture(true);
  const korb = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON)
    .find((e) => e.title === "Wir flechten einen kleinen Korb");
  assert.ok(korb);
  assert.equal(getEvent(db, korb.id, NOON)?.full, true);
});

// ── whose picture is on the card ──────────────────────────────────────────────────

/**
 * The three rungs, and why the subject has to travel with the URL.
 *
 * A photograph an editor uploaded for the Termin illustrates the Termin. The venue's
 * photograph illustrates the PLACE it happens at — true, useful, and a different sentence.
 * The organiser's is weaker still. `image_subject` is what stops a card presenting either of
 * the lower two as the event's own, which would tell the family something nobody published.
 */
function withImages(): { db: Db; id: number } {
  const db = fixture(true);
  const ev = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON)
    .find((e) => e.outing_id !== null);
  assert.ok(ev, "the venue fixture must supply an event attached to an outing");
  return { db, id: ev.id };
}

function addImage(db: Db, cols: Record<string, unknown>): void {
  const keys = Object.keys(cols);
  db.prepare(
    `INSERT INTO image (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
  ).run(...keys.map((k) => cols[k] as never));
}

test("an event with no picture anywhere reports null, not a guess", () => {
  const { db, id } = withImages();
  const ev = getEvent(db, id, NOON);
  assert.equal(ev?.image, null);
  assert.equal(ev?.image_subject, null);
  assert.equal(ev?.image_rights, null);
});

test("the venue's picture is offered, and is labelled as the venue's", () => {
  const { db, id } = withImages();
  addImage(db, { outing_id: 3984, url: "https://x/museum.jpg", rights: "free", is_primary: 1 });
  const ev = getEvent(db, id, NOON);
  assert.equal(ev?.image, "https://x/museum.jpg");
  assert.equal(ev?.image_subject, "outing");
  assert.equal(ev?.image_rights, "free");
});

test("the event's own picture outranks the venue's, free or not", () => {
  // Rank is by WHOSE picture it is, never by how well the licence is evidenced: an unverified
  // photograph of this Termin says more than a free photograph of the building it is held in.
  const { db, id } = withImages();
  addImage(db, { outing_id: 3984, url: "https://x/museum.jpg", rights: "free", is_primary: 1 });
  addImage(db, { event_id: id, url: "https://x/termin.jpg", rights: "unverified", is_primary: 1 });
  const ev = getEvent(db, id, NOON);
  assert.equal(ev?.image, "https://x/termin.jpg");
  assert.equal(ev?.image_subject, "event");
  assert.equal(ev?.image_rights, "unverified");
});

test("freeImagesOnly picks the free picture and its credit; the default is unchanged", () => {
  const { db, id } = withImages();
  addImage(db, {
    event_id: id, tier: "press", url: "https://x/presse.jpg", rights: "unverified",
    attribution: "Foto: Verein", source_url: "https://x/presse",
  });
  addImage(db, {
    outing_id: 3984, tier: "wikimedia", url: "https://x/frei.jpg", rights: "free",
    attribution: "Harke, CC BY 4.0", source_url: "https://commons/frei",
  });

  const plain = getEvent(db, id, NOON)!;
  assert.equal(plain.image, "https://x/presse.jpg");
  assert.equal(plain.images.length, 2);

  const free = getEvent(db, id, NOON, { freeImagesOnly: true })!;
  assert.equal(free.image, "https://x/frei.jpg");
  assert.equal(free.image_rights, "free");
  assert.equal(free.image_subject, "outing");
  assert.equal(free.image_attribution, "Harke, CC BY 4.0");
  assert.equal(free.image_source_url, "https://commons/frei");
  assert.deepEqual(free.images.map((i) => i.url), ["https://x/frei.jpg"]);

  const listed = listEvents(db, { withinDays: 30, limit: 50, includeFull: true, freeImagesOnly: true }, NOON)
    .find((e) => e.id === id)!;
  assert.equal(listed.image, "https://x/frei.jpg");
  assert.deepEqual(listed.images.map((i) => i.rights), ["free"]);
});

test("freeImagesOnly leaves a Termin with only unverified pictures without one", () => {
  const { db, id } = withImages();
  addImage(db, { event_id: id, tier: "web", url: "https://x/w.jpg", rights: "unverified", source_url: "https://x/s" });
  const ev = getEvent(db, id, NOON, { freeImagesOnly: true })!;
  assert.equal(ev.image, null);
  assert.equal(ev.image_subject, null);
  assert.equal(ev.image_source_url, null);
  assert.deepEqual(ev.images, []);
  assert.equal(getEvent(db, id, NOON)!.image, "https://x/w.jpg");
});

test("a community upload ranks right after the family's own photograph", () => {
  const { db, id } = withImages();
  addImage(db, { id: 1, event_id: id, tier: "press", url: "https://x/press.jpg" });
  addImage(db, { id: -1, event_id: id, tier: "community", url: "https://x/community.jpg" });
  assert.equal(getEvent(db, id, NOON)!.image, "https://x/community.jpg");
  addImage(db, { id: 2, event_id: id, tier: "family", url: "https://x/family.jpg" });
  assert.deepEqual(getEvent(db, id, NOON)!.images.map((i) => i.tier), ["family", "community", "press"]);
});

test("the organiser's picture is the last resort, and says so", () => {
  // The rung joins `event.host_key`, which `events-hosts` writes from the calendar registry —
  // NOT `event.organizer`. Keyed on the free-text column this rung reached 34 of 281 upcoming
  // rows; keyed on the registry it reaches 2 535 of 2 535.
  const { db, id } = withImages();
  db.prepare("UPDATE event SET host_key = 'gemeinde:zwiefalten' WHERE id = ?").run(id);
  addImage(db, {
    host_key: "gemeinde:zwiefalten", url: "https://x/verein.jpg", rights: "unverified",
  });
  const ev = getEvent(db, id, NOON);
  assert.equal(ev?.image, "https://x/verein.jpg");
  assert.equal(ev?.image_subject, "host");
});

test("another organiser's picture is not borrowed", () => {
  const { db, id } = withImages();
  db.prepare("UPDATE event SET host_key = 'gemeinde:gaeufelden' WHERE id = ?").run(id);
  addImage(db, {
    host_key: "gemeinde:zwiefalten", url: "https://x/verein.jpg", rights: "unverified",
  });
  assert.equal(getEvent(db, id, NOON)?.image, null);
});

test("a shared organiser NAME does not share a picture across towns", () => {
  // Eleven organiser strings are reused by different bodies in two to six municipalities, and
  // `Schwäbischer Albverein` alone spans six. Under the old `i.host_key = e.organizer` join,
  // Owen's Ortsgruppe and Markgröningen's were one key and one picture. The registry key
  // cannot express that mistake: the town is IN the key.
  const { db, id } = withImages();
  db.prepare(
    "UPDATE event SET organizer = 'Schwäbischer Albverein', host_key = 'gemeinde:owen' WHERE id = ?",
  ).run(id);
  addImage(db, {
    host_key: "gemeinde:markgroeningen", url: "https://x/albverein.jpg", rights: "unverified",
  });
  assert.equal(getEvent(db, id, NOON)?.image, null);
});

test("another event's picture is not borrowed either", () => {
  const { db, id } = withImages();
  addImage(db, { event_id: id + 9999, url: "https://x/other.jpg", rights: "unverified" });
  assert.equal(getEvent(db, id, NOON)?.image, null);
});

test("the url and the rights always come from the same row", () => {
  // The whole reason the ladder is one ORDER BY reused by every column: a card showing one
  // photograph beside another photograph's licence is a rights violation with a straight face.
  const { db, id } = withImages();
  addImage(db, { outing_id: 3984, url: "https://x/free.jpg", rights: "free", is_primary: 1 });
  addImage(db, { event_id: id, url: "https://x/own.jpg", rights: "unverified", is_primary: 0 });
  const ev = getEvent(db, id, NOON);
  assert.equal(ev?.image, "https://x/own.jpg");
  assert.equal(ev?.image_rights, "unverified");
  assert.equal(ev?.image_subject, "event");
});

test("the list path and the detail path choose the same picture", () => {
  const { db, id } = withImages();
  addImage(db, { event_id: id, url: "https://x/own.jpg", rights: "unverified", is_primary: 1 });
  const listed = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON)
    .find((e) => e.id === id);
  assert.equal(listed?.image, getEvent(db, id, NOON)?.image);
  assert.equal(listed?.image_subject, getEvent(db, id, NOON)?.image_subject);
});

// ── the gallery ───────────────────────────────────────────────────────────────────

/**
 * One picture of its own does not mean one picture.
 *
 * The Freilichtmuseum Beuren publishes eight photographs of itself and its Termine mostly
 * publish none. A card that stopped at the single best rung showed the family one image of a
 * place that has plenty — so the list carries all of them, its own first, and the swipe the
 * detail view already draws does the rest.
 */
test("a Termin offers its own picture and then the venue's", () => {
  const { db, id } = withImages();
  addImage(db, { event_id: id, url: "https://x/own.jpg", tier: "press", rights: "free" });
  addImage(db, { outing_id: 3984, url: "https://x/haus.jpg", tier: "wikimedia", rights: "free" });
  addImage(db, { outing_id: 3984, url: "https://x/hof.jpg", tier: "press", rights: "unverified" });

  const ev = getEvent(db, id, NOON);
  assert.deepEqual(ev?.images.map((i) => i.url), [
    "https://x/own.jpg", // its own, whatever the tier
    "https://x/hof.jpg", // then the venue's, press before wikimedia
    "https://x/haus.jpg",
  ]);
  // Each entry says whose it is, because they are not all pictures of the same thing.
  assert.deepEqual(ev?.images.map((i) => i.subject), ["event", "outing", "outing"]);
});

test("the head of the gallery is the picture the card leads with", () => {
  const { db, id } = withImages();
  addImage(db, { outing_id: 3984, url: "https://x/a.jpg", tier: "wikimedia", rights: "free" });
  addImage(db, { outing_id: 3984, url: "https://x/b.jpg", tier: "press", rights: "unverified" });
  const ev = getEvent(db, id, NOON);
  assert.equal(ev?.images[0]?.url, ev?.image);
  assert.equal(ev?.images[0]?.rights, ev?.image_rights);
  // Tier decides, not rights: `press` is a photograph the venue published OF ITSELF, and
  // `unverified` says only that we may not yet reuse it — not that it depicts the place worse.
  assert.equal(ev?.image, "https://x/b.jpg");
});

test("each picture in the gallery carries its own licence and author", () => {
  // The sheet prints a credit under whichever picture is showing, so the credit has to travel
  // with the entry rather than with the card.
  const { db, id } = withImages();
  addImage(db, {
    outing_id: 3984, url: "https://x/c.jpg", tier: "wikimedia", rights: "free",
    licence: "CC BY 4.0", author: "Anna", source_url: "https://commons.wikimedia.org/wiki/File:C.jpg",
  });
  addImage(db, { event_id: id, url: "https://x/w.jpg", tier: "web", rights: "unverified" });
  const ev = getEvent(db, id, NOON);
  assert.deepEqual(ev?.images.map((i) => [i.licence, i.author]), [[null, null], ["CC BY 4.0", "Anna"]]);
});

test("a Termin with no picture anywhere gets an empty gallery, not a placeholder", () => {
  const { db, id } = withImages();
  assert.deepEqual(getEvent(db, id, NOON)?.images, []);
});

test("the list path and the detail path build the same gallery", () => {
  const { db, id } = withImages();
  addImage(db, { event_id: id, url: "https://x/own.jpg", tier: "press", rights: "free" });
  addImage(db, { outing_id: 3984, url: "https://x/haus.jpg", tier: "web", rights: "free" });
  const listed = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON)
    .find((e) => e.id === id);
  assert.deepEqual(listed?.images, getEvent(db, id, NOON)?.images);
  assert.equal(listed?.images.length, 2);
});

test("the gallery is capped, so one well-photographed museum cannot flood a card", () => {
  const { db, id } = withImages();
  for (let n = 0; n < 9; n += 1) {
    addImage(db, { outing_id: 3984, url: `https://x/${n}.jpg`, tier: "web", rights: "free" });
  }
  assert.equal(getEvent(db, id, NOON)?.images.length, 6);
});

test("one event's pictures do not leak into another's gallery", () => {
  // The list path fetches every card's pictures in ONE query and splits them by id afterwards.
  // A bad split is invisible on a page whose cards share a venue, so this fixture gives the
  // second event a picture of its own and no venue at all.
  const { db, id } = withImages();
  const other = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON)
    .find((e) => e.outing_id === null && e.id !== id);
  assert.ok(other, "the fixture must supply an event with no venue");
  addImage(db, { event_id: id, url: "https://x/mine.jpg", tier: "press", rights: "free" });
  addImage(db, { event_id: other.id, url: "https://x/theirs.jpg", tier: "press", rights: "free" });

  const cards = listEvents(db, { withinDays: 30, limit: 50, includeFull: true }, NOON);
  const mine = cards.find((e) => e.id === id);
  const theirs = cards.find((e) => e.id === other.id);
  assert.deepEqual(mine?.images.map((i) => i.url), ["https://x/mine.jpg"]);
  assert.deepEqual(theirs?.images.map((i) => i.url), ["https://x/theirs.jpg"]);
});

// ── an exact date range ───────────────────────────────────────────────────────────

test("a weekend range returns exactly what overlaps it, runs included", () => {
  // NOON is Saturday 2026-09-12. The weekend after next: 19th and 20th.
  const db = fixture();
  const weekend = listEvents(db, { from: "2026-09-19", to: "2026-09-20", limit: 50 }, NOON);
  assert.deepEqual(
    weekend.map((e) => e.title).sort(),
    ["Herbstmarkt", "Laufende Ausstellung"],
    "the Saturday market and the exhibition that is still running; nothing from this weekend",
  );
  // The run is on the first day of the range, not on today.
  const run = weekend.find((e) => e.title === "Laufende Ausstellung")!;
  assert.equal(run.next_occurrence, "2026-09-19");
  assert.equal(run.when_label, "Sa 19.9.");

  // This weekend: today and tomorrow, but not what already finished yesterday.
  const now = listEvents(db, { from: "2026-09-11", to: "2026-09-13", limit: 50 }, NOON);
  assert.deepEqual(
    now.map((e) => e.title).sort(),
    ["Kinderfest", "Kinderkleiderbörse", "Laufende Ausstellung"],
  );
});

test("a range replaces the days window, and without one nothing changes", () => {
  const db = fixture();
  const december = listEvents(db, { from: "2026-12-01", to: "2026-12-01", withinDays: 1 }, NOON);
  assert.deepEqual(december.map((e) => e.title).sort(), ["Erst im Dezember", "Laufende Ausstellung"]);
  assert.deepEqual(
    listEvents(db, {}, NOON).map((e) => e.title),
    listEvents(db, { withinDays: 14 }, NOON).map((e) => e.title),
  );
});

test("eventRange accepts real dates in order, at most MAX_RANGE_DAYS apart", () => {
  assert.deepEqual(eventRange(null, null), null, "no range asked for");
  assert.deepEqual(eventRange("2026-09-19", "2026-09-20"), { from: "2026-09-19", to: "2026-09-20" });
  assert.deepEqual(eventRange("2026-09-19", "2026-09-19"), { from: "2026-09-19", to: "2026-09-19" });
  assert.equal(MAX_RANGE_DAYS, 60);
  assert.deepEqual(eventRange("2026-09-01", "2026-10-31"), { from: "2026-09-01", to: "2026-10-31" });

  for (const [from, to] of [
    ["2026-09-01", "2026-11-01"], // 61 days
    ["2026-09-20", "2026-09-19"],
    ["2026-02-29", "2026-03-01"], // not a leap year
    ["2026-9-1", "2026-09-02"],
    ["2026-09-01", null],
    [null, "2026-09-01"],
    ["2026-09-01T00:00", "2026-09-02"],
  ] as const) {
    const got = eventRange(from, to);
    assert.ok(typeof got === "string" && got.length > 0, `${from}..${to} is refused in words`);
  }
});

test("a weekend range puts the weekend's own Termine ahead of long runs, without a limit", () => {
  // Seven exhibitions that opened in the summer sort first on `starts_at`, and under the old
  // default of six they were the whole answer to "was ist am Wochenende los".
  const db = fixture();
  const add = db.prepare(
    `INSERT INTO event (municipality, title, starts_at, ends_at, all_day, lat, lon, coord_precision,
                        drive_minutes, family_ok)
     VALUES ('Eningen unter Achalm', ?, ?, ?, 0, 48.5, 9.3, 'municipality', 8, 1)`,
  );
  for (let i = 1; i <= 7; i++) {
    add.run(`Ausstellung ${i}`, `2026-07-0${i}T10:00:00`, "2026-12-31T17:00:00");
  }
  add.run("Samstagsfest", "2026-09-19T15:00:00", null);
  add.run("Sonntagslauf", "2026-09-20T09:00:00", null);

  const titles = listEvents(db, { from: "2026-09-19", to: "2026-09-20" }, NOON).map((e) => e.title);
  assert.ok(titles.includes("Samstagsfest") && titles.includes("Sonntagslauf"), titles.join(", "));
  // Saturday: the day's own Termine by start time, then the runs that merely overlap it.
  assert.deepEqual(titles.slice(0, 2), ["Herbstmarkt", "Samstagsfest"]);
  assert.equal(titles.at(-1), "Sonntagslauf", "Sunday after everything that is on Saturday");
  assert.equal(titles.length, 11, "a range defaults to 20, not 6");

  // Without a range nothing moved: soonest start first, six of them.
  const plain = listEvents(db, {}, NOON).map((e) => e.title);
  assert.equal(plain.length, 6);
  assert.equal(plain[0], "Laufende Ausstellung");
});

// ── the town filter ───────────────────────────────────────────────────────────────

function townFixture(): Db {
  const db = fixture();
  const add = db.prepare(
    `INSERT INTO event (municipality, title, venue_text, starts_at, drive_minutes, family_ok)
     VALUES (?, ?, ?, '2026-09-13T15:00:00+02:00', 20, 1)`,
  );
  add.run("Tübingen", "Stocherkahnrennen", "Neckarinsel");
  add.run("Reutlingen", "Stadtfest", "Marktplatz Tübingen");
  add.run("", "Puppentheater", "Zimmertheater Tübingen");
  return db;
}

test("town narrows events to one municipality, umlauts or not", () => {
  const titles = (town: string): string[] =>
    listEvents(townFixture(), { town }, NOON).map((e) => e.title);
  // The venue text counts only when the municipality is empty: a Reutlingen event that
  // happens to name a Tübingen square is still Reutlingen's.
  assert.deepEqual(titles("Tübingen"), ["Stocherkahnrennen", "Puppentheater"]);
  assert.deepEqual(titles("tuebingen"), ["Stocherkahnrennen", "Puppentheater"]);
  assert.deepEqual(titles("Eningen"), ["Laufende Ausstellung", "Kinderfest", "Kinderkleiderbörse", "Herbstmarkt"]);
  assert.deepEqual(titles("Atlantis"), [], "an unknown town is an empty list");
});

test("town combines with the drive cap and a range", () => {
  const db = townFixture();
  assert.deepEqual(
    listEvents(db, { town: "Eningen", maxDriveMinutes: 20 }, NOON).map((e) => e.title),
    ["Laufende Ausstellung", "Kinderfest", "Kinderkleiderbörse"],
  );
  assert.deepEqual(
    listEvents(db, { town: "Tübingen", from: "2026-09-13", to: "2026-09-13" }, NOON).map((e) => e.title),
    ["Stocherkahnrennen", "Puppentheater"],
  );
});
