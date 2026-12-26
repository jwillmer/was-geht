import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../db/index.ts";
import { listEvents, listHosts } from "./events.ts";
import {
  allHosts,
  claimedBy,
  countLabel,
  findHost,
  HOST_KINDS,
  hostIdOf,
  hostKindLabel,
  hostWhere,
  sectionLetter,
  sortKey,
} from "./hosts.ts";

/**
 * These tests run against the REAL registries — `municipal-calendars.json` and
 * `venue-calendars.json` — rather than against a fixture copy of them, because the whole
 * claim this feature rests on is that the organiser is already named by a config the harvest
 * reads. A test on a private copy would pass while the derivation had drifted from the file
 * the pipeline actually uses. So they assert on SHAPE and on the two rows that are load-
 * bearing by name, never on a count that a new town would break.
 */

// ── the names, and the order they come out in ─────────────────────────────────────

test("an umlaut is written out, so it sorts where a German list puts it", () => {
  // DIN 5007-2, which is what a phone book does: ä=ae, ö=oe, ü=ue, ß=ss.
  assert.equal(sortKey("Öpfingen"), "oepfingen");
  assert.equal(sortKey("Gönninger Seen"), "goenninger-seen");
  assert.equal(sortKey("Eningen unter Achalm"), "eningen-unter-achalm");
  assert.equal(sortKey("Sulz am Neckar"), "sulz-am-neckar");
  // Punctuation is not part of a name for either sorting or matching.
  assert.equal(sortKey("St. Johann"), "st-johann");
});

test("Ö is filed under O, and an umlaut inside a word changes nothing", () => {
  // The trap: `name.charAt(0).toUpperCase()` gives "Ö", which is a section of its own after
  // Z that holds one town and that nobody scrolling an A–Z list will look in.
  assert.equal(sectionLetter("Öpfingen"), "O");
  assert.equal(sectionLetter("Überlingen"), "U");
  assert.equal(sectionLetter("Ähningen"), "A");
  // And the two where the umlaut is NOT the first letter, which an implementation that folds
  // the whole string and then takes the wrong character gets wrong in the other direction.
  assert.equal(sectionLetter("Gönninger Seen"), "G");
  assert.equal(sectionLetter("Höhlenverein Sonnenbühl"), "H");
  assert.equal(sectionLetter("Freilichtmuseum Beuren"), "F");
});

test("the list is in sort-key order and every row names its own section", () => {
  const hosts = allHosts();
  const keys = hosts.map((h) => h.sort_key);
  assert.deepEqual(keys, [...keys].sort(), "already ordered, so the phone only groups runs");
  for (const h of hosts) {
    assert.equal(h.letter, sectionLetter(h.name), `${h.name} is filed under its own letter`);
  }
  // Sections must be contiguous, or grouping consecutive rows would split one letter in two.
  const letters = hosts.map((h) => h.letter);
  assert.deepEqual([...new Set(letters)].length, letters.filter((l, i) => l !== letters[i - 1]).length);
});

test("Öpfingen lands among the O towns rather than in a section of its own", () => {
  const hosts = allHosts();
  const oe = hosts.findIndex((h) => h.name === "Öpfingen");
  assert.ok(oe >= 0, "the registry holds it");
  assert.equal(hosts[oe]?.letter, "O");
  // Its neighbours are Os too, which is the whole point of folding before sorting.
  assert.ok(hosts.slice(Math.max(0, oe - 1), oe + 2).every((h) => h.letter === "O"));
});

test("every organiser has a unique id, and no two names collide into one", () => {
  const hosts = allHosts();
  assert.equal(new Set(hosts.map((h) => h.id)).size, hosts.length, "ids are unique");
  assert.equal(new Set(hosts.map((h) => h.sort_key)).size, hosts.length, "so are slugs");
  for (const h of hosts) assert.equal(findHost(h.id)?.name, h.name);
  assert.equal(findHost("gemeinde:nirgendwo"), null, "an id nothing matches is null, not a guess");
});

// ── which kinds derive rows, and which deliberately do not ────────────────────────

test("the interface knows four kinds; only two of them have a source", () => {
  assert.deepEqual(HOST_KINDS.map((k) => k.id), ["gemeinde", "verein", "museum", "hof"]);
  const kinds = new Set(allHosts().map((h) => h.kind));
  assert.deepEqual([...kinds].sort(), ["gemeinde", "museum"]);
  // Not an oversight, and it was measured rather than assumed. `event.organizer` is the only
  // candidate source for `verein` and `hof`, and over the rows that actually reach the
  // calendar it holds 30 distinct strings across 31 of 77 events — one Termin each, and a
  // third of them are not organisations at all: `Basarteam Kinderkleiderbasar`,
  // `Kinderflohmarktteam`, `Elterninitiative`, `Wuki-Team` are an event's own working group,
  // named once and never again. No rule separates those from `Musikverein Unlingen e. V.`
  // without also losing `Kolpingsfamilie Zwiefalten`, `CVJM Unterhausen` and `Liederkranz
  // Unterlenningen`, which carry no Verein word at all. A rule that cannot tell two cases
  // apart must decline both (ADR 0002), so both kinds render and neither derives.
});

test("the two rows the whole feature was asked for are there and are the right kind", () => {
  const museum = allHosts().find((h) => h.name === "Freilichtmuseum Beuren");
  assert.equal(museum?.kind, "museum");
  assert.equal(museum?.id, "museum:3984", "keyed on the outing the config names, not the name");

  const town = allHosts().find((h) => h.name === "Eningen unter Achalm");
  assert.equal(town?.kind, "gemeinde");
  assert.equal(town?.id, "gemeinde:eningen-unter-achalm");
  // Bare, not "Gemeinde Eningen". Nothing we hold says whether a town is a Gemeinde or a
  // Stadt, and the kind label covers both.
  assert.equal(town?.name, "Eningen unter Achalm");
});

// ── whose calendar a row came off ─────────────────────────────────────────────────

test("a museum's events belong to the museum, not to the town it stands in", () => {
  // Beuren the municipality and the Freilichtmuseum are two organisers with one postcode.
  assert.equal(hostIdOf("beuren_listing", "Beuren", 3984), "museum:3984");
  assert.equal(hostIdOf("hw_typo3", "Beuren", null), "gemeinde:beuren");
});

test("a row no registry accounts for has no organiser, and that is not an error", () => {
  assert.equal(hostIdOf(null, "Beuren", null), null, "a hand-entered row");
  assert.equal(hostIdOf("some_future_family", "Beuren", null), null);
  assert.equal(hostIdOf("hw_typo3", "Kleinkleckersdorf", null), null, "not a town we harvest");
  assert.equal(hostIdOf("beuren_listing", "Beuren", null), null, "a venue row with no outing");
});

test("the SQL fragment is scoped by source kind as well as by name", () => {
  const town = hostWhere("gemeinde:beuren");
  assert.ok(town);
  assert.match(town.sql, /e\.source_kind IN \(/);
  assert.match(town.sql, /e\.municipality = \?/);
  assert.ok(town.params.includes("Beuren"));
  // And it gives the rows the museum signed back to the museum.
  assert.match(town.sql, /trim\(e\.organizer\) NOT IN/);
  assert.ok(town.params.includes("Freilichtmuseum Beuren"));

  const museum = hostWhere("museum:3984");
  assert.ok(museum);
  assert.match(museum.sql, /e\.outing_id = \?/);
  assert.match(museum.sql, /trim\(e\.organizer\) = \?/, "the town's copies too");
  assert.ok(museum.params.includes(3984));
  assert.equal(museum.params.at(-1), "Freilichtmuseum Beuren");

  assert.equal(hostWhere("gemeinde:nirgendwo"), null);
});

test("a stated organiser is trusted only when it IS a curated venue's name", () => {
  // The two rows this exists for: Beuren's own feed publishes `Kartoffeltag` and `Markt der
  // Arche des Geschmacks` with `organizer = 'Freilichtmuseum Beuren'`. They are the museum's,
  // and filing them under the Gemeinde would hide them from the museum's own list.
  assert.equal(claimedBy("Freilichtmuseum Beuren"), "museum:3984");
  assert.equal(claimedBy("  Freilichtmuseum Beuren  "), "museum:3984", "trimmed, and only trimmed");
  assert.equal(hostIdOf("hw_typo3", "Beuren", null, "Freilichtmuseum Beuren"), "museum:3984");

  // Everything else falls through to the town that published it, which is the correct
  // fallback rather than a gap.
  assert.equal(hostIdOf("hw_typo3", "Beuren", null, "HGV Beuren"), "gemeinde:beuren");
  assert.equal(hostIdOf("hw_typo3", "Beuren", null, null), "gemeinde:beuren");

  // Deliberately NOT claimed. A Förderverein is a different legal entity from the museum it
  // supports, so a containment rule would take rows that are not the museum's; and a
  // case-folded rule cannot be written identically in SQLite and in JavaScript, which is
  // where a count and the list behind it start to disagree.
  assert.equal(claimedBy("Förderverein Freilichtmuseum Beuren"), null);
  assert.equal(claimedBy("freilichtmuseum beuren"), null);
  assert.equal(claimedBy("Freilichtmuseum"), null);
  assert.equal(claimedBy(null), null);
});

// ── how many, in words ────────────────────────────────────────────────────────────

test("nothing on is said in words, and one Termin is not one Termine", () => {
  assert.equal(countLabel(0), "zurzeit nichts");
  assert.equal(countLabel(1), "1 Termin");
  assert.equal(countLabel(2), "2 Termine");
  assert.equal(countLabel(21), "21 Termine");
  // Defensive rather than expected: a negative count is a bug upstream, and reading
  // "-1 Termine" on a phone would hide it.
  assert.equal(countLabel(-1), "zurzeit nichts");
});

// ── the query ─────────────────────────────────────────────────────────────────────

/**
 * Real municipality names and real parser families, because that is what the resolver keys
 * on. Two organisers in ONE town — Beuren and its Freilichtmuseum — because separating those
 * is the thing that would break silently if the filter were by municipality alone.
 */
function fixture(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE event (
    id INTEGER PRIMARY KEY, source_kind TEXT, external_id TEXT, municipality TEXT,
    title TEXT, summary TEXT, venue_text TEXT, organizer TEXT, url TEXT,
    starts_at TEXT, ends_at TEXT, all_day INTEGER DEFAULT 0,
    price TEXT, signup TEXT, audience TEXT, outing_id INTEGER,
    lat REAL, lon REAL, coord_precision TEXT, drive_minutes INTEGER,
    family_ok INTEGER, family_verdict TEXT, host_key TEXT,
    source_cancelled INTEGER NOT NULL DEFAULT 0, withdrawn_at TEXT)`);
  db.exec(`CREATE TABLE outing (id INTEGER PRIMARY KEY, slug TEXT, name TEXT)`);
  // Shape only. Every card read goes through the picture ladder, so the table has to exist
  // even for tests that are about the organiser filter and never insert a row into it.
  db.exec(`CREATE TABLE image (
    id INTEGER PRIMARY KEY, outing_id INTEGER, event_id INTEGER, host_key TEXT,
    tier TEXT, url TEXT, local_path TEXT, is_primary INTEGER DEFAULT 0, rights TEXT DEFAULT 'free',
    licence TEXT, attribution TEXT, author TEXT, source_url TEXT, created_at TEXT)`);
  db.exec(`INSERT INTO outing (id, slug, name)
           VALUES (3984, 'freilichtmuseum-beuren', 'Freilichtmuseum Beuren')`);

  const add = (e: Record<string, unknown>) => {
    const row = {
      source_kind: "hw_typo3", municipality: "Beuren", summary: null, venue_text: null,
      organizer: null, url: null, ends_at: null, all_day: 0, lat: 48.5, lon: 9.3,
      price: null, signup: null, audience: null, outing_id: null,
      coord_precision: "municipality", drive_minutes: 28, family_ok: 1, family_verdict: null,
      ...e,
    } as Record<string, unknown>;
    db.prepare(
      `INSERT INTO event (source_kind, municipality, title, summary, venue_text, organizer, url,
        starts_at, ends_at, all_day, price, signup, audience, outing_id, lat, lon,
        coord_precision, drive_minutes, family_ok, family_verdict)
       VALUES (:source_kind, :municipality, :title, :summary, :venue_text, :organizer, :url,
        :starts_at, :ends_at, :all_day, :price, :signup, :audience, :outing_id, :lat, :lon,
        :coord_precision, :drive_minutes, :family_ok, :family_verdict)`,
    ).run(row as never);
  };

  // The town's own calendar.
  add({ title: "Beurener Herbstfest", starts_at: "2026-09-13T10:00:00+02:00" });
  // The museum's, in the same town, attached to its outing by identity.
  const venue = { source_kind: "beuren_listing", outing_id: 3984, coord_precision: "venue" };
  add({ ...venue, title: "Backhaustag", starts_at: "2026-09-14T14:00:00+02:00" });
  add({ ...venue, title: "Wir töpfern Baumgesichter", starts_at: "2026-09-15T14:00:00+02:00" });
  add({
    ...venue, title: "Korbflechten", starts_at: "2026-09-12T14:00:00+02:00",
    signup: "Die Veranstaltung ist leider ausgebucht!",
  });
  add({ ...venue, title: "Museumsquiz", starts_at: "2026-09-16T14:00:00+02:00" });
  // The museum's, but published through the TOWN's feed with the museum named as the
  // organiser. Beuren's calendar really carries two of these.
  add({
    title: "Kartoffeltag", starts_at: "2026-09-20T11:00:00+02:00",
    organizer: "Freilichtmuseum Beuren",
  });
  // A different town, so a filter that ignored the name would show these too.
  add({
    source_kind: "contao_microdata", municipality: "Eningen unter Achalm",
    title: "Kinderflohmarkt", starts_at: "2026-09-13T09:00:00+02:00", drive_minutes: 5,
  });
  // Judged unsuitable: it is in nobody's count, because the count has to mean the same thing
  // as the list the family gets when they tap the name.
  add({ ...venue, title: "Vortragsabend", starts_at: "2026-09-17T19:00:00+02:00", family_ok: 0 });

  return db as unknown as Db;
}

const NOON = new Date("2026-09-12T12:00:00Z");
const WEEK = { withinDays: 28, limit: 50, includeFull: true };

test("every organiser is listed, including the ones with nothing on", () => {
  const hosts = listHosts(fixture(), WEEK, NOON);
  assert.equal(hosts.length, allHosts().length, "the list is the region, not the week");

  const quiet = hosts.filter((h) => h.events === 0);
  assert.ok(quiet.length > 0, "most towns have nothing on in any given four weeks");
  assert.equal(countLabel(quiet[0]!.events), "zurzeit nichts");
});

test("the counts separate two organisers that share a town", () => {
  const hosts = listHosts(fixture(), WEEK, NOON);
  const byId = new Map(hosts.map((h) => [h.id, h]));
  // Four off its own calendar plus the one the town published in its name.
  assert.equal(byId.get("museum:3984")?.events, 5);
  assert.equal(byId.get("gemeinde:beuren")?.events, 1, "the town's own, minus the one it signed over");
  assert.equal(byId.get("gemeinde:eningen-unter-achalm")?.events, 1);
  assert.equal(countLabel(byId.get("gemeinde:beuren")!.events), "1 Termin");
  assert.equal(countLabel(byId.get("museum:3984")!.events), "5 Termine");
});

test("the Freilichtmuseum lists as a museum with its Termine, never as zurzeit nichts", () => {
  // The named acceptance case. The identity is checked against the REAL registry rather than
  // a fixture copy — `venue-calendars.json` is what the harvest reads, and a test on a
  // private copy would pass while the two had drifted apart.
  const real = allHosts().find((h) => h.name === "Freilichtmuseum Beuren");
  assert.ok(real, "the curated venue registry names it");
  assert.equal(real.kind, "museum");
  assert.equal(hostKindLabel(real.kind), "Museum & Schauort");

  const beuren = listHosts(fixture(), WEEK, NOON).find((h) => h.id === real.id);
  assert.ok(beuren, "and the read path finds it");
  assert.ok(beuren.events > 0, "its own programme reaches it");
  assert.notEqual(countLabel(beuren.events), "zurzeit nichts");
  assert.equal(
    `${beuren.name} · ${hostKindLabel(beuren.kind)} · ${countLabel(beuren.events)}`,
    "Freilichtmuseum Beuren · Museum & Schauort · 5 Termine",
  );
});

test("a Termin the town published in the museum's name is the museum's on both sides", () => {
  const db = fixture();
  const museum = listEvents(db, { ...WEEK, hostId: "museum:3984" }, NOON).map((e) => e.title);
  assert.ok(museum.includes("Kartoffeltag"), "it is in the museum's list");
  const town = listEvents(db, { ...WEEK, hostId: "gemeinde:beuren" }, NOON).map((e) => e.title);
  assert.ok(!town.includes("Kartoffeltag"), "and only in the museum's — never counted twice");
  // The card says so too, so the sheet's link goes to the museum rather than to the town.
  const card = listEvents(db, WEEK, NOON).find((e) => e.title === "Kartoffeltag");
  assert.equal(card?.host_id, "museum:3984");
  assert.equal(card?.host_name, "Freilichtmuseum Beuren");
});

test("the count beside a name is the number of rows tapping it gives back", () => {
  const db = fixture();
  for (const host of listHosts(db, WEEK, NOON)) {
    assert.equal(
      listEvents(db, { ...WEEK, hostId: host.id }, NOON).length,
      host.events,
      `${host.name} promises what it delivers`,
    );
  }
});

test("the same window decides both, so a narrower one moves them together", () => {
  const db = fixture();
  const today = { withinDays: 0, limit: 50, includeFull: true };
  const byId = new Map(listHosts(db, today, NOON).map((h) => [h.id, h.events]));
  assert.equal(byId.get("museum:3984"), 1, "only the sold-out Korbflechten is on today");
  assert.equal(byId.get("gemeinde:beuren"), 0);
  // And the calendar's own default excludes the full one, in both numbers at once.
  assert.equal(listHosts(db, { withinDays: 0 }, NOON).find((h) => h.id === "museum:3984")?.events, 0);
});

test("the organiser filter runs in SQL, so it does not eat the LIMIT", () => {
  // Same argument as the sold-out filter: asking for two of the museum's Termine must give
  // two of the museum's Termine, not the first two rows of the whole calendar with the
  // foreign ones then thrown away. `Korbflechten` and `Beurener Herbstfest` are the two
  // soonest rows overall, and only one of them is the museum's.
  const list = listEvents(fixture(), { ...WEEK, limit: 2, hostId: "museum:3984" }, NOON);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((e) => e.title), ["Korbflechten", "Backhaustag"]);
});

test("an organiser id nothing matches shows nothing, never everything", () => {
  // The failure this refuses: a link kept from an old build falling through to no filter and
  // putting sixty towns' Termine on screen under one museum's name.
  assert.equal(listEvents(fixture(), { ...WEEK, hostId: "museum:9999" }, NOON).length, 0);
  assert.equal(listEvents(fixture(), { ...WEEK, hostId: "" }, NOON).length, 0);
});

test("a card names its own organiser, so the sheet needs no second request", () => {
  const list = listEvents(fixture(), WEEK, NOON);
  const backhaus = list.find((e) => e.title === "Backhaustag");
  assert.equal(backhaus?.host_id, "museum:3984");
  assert.equal(backhaus?.host_name, "Freilichtmuseum Beuren");
  assert.equal(backhaus?.host_kind, "museum");

  const fest = list.find((e) => e.title === "Beurener Herbstfest");
  assert.equal(fest?.host_id, "gemeinde:beuren");
  assert.equal(fest?.host_name, "Beuren");
  assert.equal(fest?.host_kind, "gemeinde");
});
