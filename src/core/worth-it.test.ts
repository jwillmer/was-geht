import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addToCollection, createCollection, snooze } from "./outings.ts";
import { listWorthIt, worthItDay, type WorthItWeather } from "./worth-it.ts";

/**
 * "Lohnt sich heute": one test per rule of the ranking, below HTTP. `gate.test.ts` proves who may
 * ask for it through a real server. Places and weather are invented.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const U = HOUSEHOLD_USER_ID;
// Midday in Berlin, sunset at 17:45 local: hours of light left.
const NOW = new Date("2026-10-10T10:00:00Z");
const DAYLIGHT = { sunrise: "2026-10-10T05:30:00Z", sunset: "2026-10-10T16:45:00Z" };
const UNKNOWN: WorthItWeather = { rain_outlook: "unknown", wet_from: null, daylight: DAYLIGHT, stale: false };
const DRY: WorthItWeather = { rain_outlook: "dry", wet_from: null, daylight: DAYLIGHT, stale: false };
const WET: WorthItWeather = { rain_outlook: "wet_now", wet_from: null, daylight: DAYLIGHT, stale: false };

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

type Place = { endorsement?: number; drive?: number; indoor?: 0 | 1; weatherDependent?: 1 };

function place(db: DatabaseSync, name: string, p: Place = {}): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                             drive_minutes, endorsement, weather_dependent, field_layers, extras,
                             created_at, updated_at)
         VALUES (?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', ?, ?, ?, '{}', '{}',
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      )
      .run(name.toLowerCase(), name, name.toLowerCase(), p.drive ?? 20, p.endorsement ?? 5, p.weatherDependent ?? 0)
      .lastInsertRowid,
  );
  if (p.indoor !== undefined) {
    db.prepare("INSERT INTO outing_facts (outing_id, indoor) VALUES (?, ?)").run(id, p.indoor);
  }
  return id;
}

function visit(db: DatabaseSync, outingId: number, day: string): void {
  db.prepare(
    "INSERT INTO visit (user_id, household_id, outing_id, visited_on, created_at) VALUES (?, 1, ?, ?, '2026-10-10T00:00:00Z')",
  ).run(U, outingId, day);
}

const ranked = (db: DatabaseSync, weather: WorthItWeather = UNKNOWN) =>
  listWorthIt(db, U, { maxDriveMinutes: 60 }, weather, NOW).items.map((o) => [o.name, o.reason]);

test("a better-endorsed place comes first when nothing else differs", () => {
  const db = freshDb();
  place(db, "Mittel", { endorsement: 4 });
  place(db, "Gut", { endorsement: 8 });
  assert.deepEqual(ranked(db).map(([n]) => n), ["Gut", "Mittel"]);
});

test("never visited beats visited long ago, which beats visited lately; only the new one is 'Neu für euch'", () => {
  const db = freshDb();
  visit(db, place(db, "Neulich"), "2026-10-01");
  // Written with a time of day: it must age like a plain date.
  visit(db, place(db, "Lange her"), "2025-06-01T10:00:00Z");
  place(db, "Nie");
  assert.deepEqual(ranked(db), [["Nie", "Neu für euch"], ["Lange her", null], ["Neulich", null]]);
});

test("a favourite rises above an equal new place and says 'Favorit'", () => {
  const db = freshDb();
  place(db, "Neu");
  const fav = place(db, "Stern");
  visit(db, fav, "2026-10-01");
  addToCollection(db, U, createCollection(db, U, "Favoriten", "favourites"), fav);
  assert.deepEqual(ranked(db), [["Stern", "Favorit"], ["Neu", "Neu für euch"]]);
});

test("the shorter drive wins between otherwise equal places", () => {
  const db = freshDb();
  place(db, "Weit", { drive: 50 });
  place(db, "Nah", { drive: 10 });
  assert.deepEqual(ranked(db).map(([n]) => n), ["Nah", "Weit"]);
});

test("on a wet day a roof rises and open air sinks; an unknown roof moves neither way", () => {
  const db = freshDb();
  // Open air is the best place on paper, so only the weather can put it last.
  place(db, "Freibad", { endorsement: 9, indoor: 0 });
  place(db, "Wald", { endorsement: 7 });
  place(db, "Museum", { endorsement: 4, indoor: 1 });
  assert.deepEqual(ranked(db, WET), [
    ["Museum", "drinnen warm"],
    ["Wald", "Neu für euch"],
    ["Freibad", "Neu für euch"],
  ]);
  // Unflagged by the weather, endorsement alone orders them.
  assert.deepEqual(ranked(db, UNKNOWN).map(([n]) => n), ["Freibad", "Wald", "Museum"]);
});

test("weather_dependent counts as open air when no roof is recorded", () => {
  const db = freshDb();
  place(db, "Spielplatz", { endorsement: 9, weatherDependent: 1 });
  place(db, "Wald", { endorsement: 7 });
  assert.deepEqual(ranked(db, WET).map(([n]) => n), ["Wald", "Spielplatz"]);
});

test("open air on a dry day with light left says 'draußen'", () => {
  const db = freshDb();
  visit(db, place(db, "Wiese", { indoor: 0 }), "2026-10-01");
  visit(db, place(db, "Halle", { indoor: 1 }), "2026-10-01");
  assert.deepEqual(ranked(db, DRY), [["Wiese", "draußen"], ["Halle", null]]);
});

test("today is bad for open air when wet now, rain or dark is near, fine only when positively dry", () => {
  const at = (iso: string) => new Date(iso);
  const rows: Array<[string, WorthItWeather, Date, string]> = [
    ["wet now", WET, NOW, "bad"],
    ["rain within RAIN_SOON_HOURS", { ...UNKNOWN, rain_outlook: "wet_later", wet_from: { time: "14:00", at: "2026-10-10T12:00:00+00:00", kind: "Regen", direction: null } }, NOW, "bad"],
    ["rain beyond RAIN_SOON_HOURS", { ...UNKNOWN, rain_outlook: "wet_later", wet_from: { time: "18:00", at: "2026-10-10T16:00:00+00:00", kind: "Regen", direction: null } }, NOW, "neutral"],
    ["sunset within DARK_SOON_HOURS", DRY, at("2026-10-10T15:00:00Z"), "bad"],
    ["after sunset", DRY, at("2026-10-10T18:00:00Z"), "bad"],
    ["dry with light left", DRY, NOW, "fine"],
    ["unknown outlook", UNKNOWN, NOW, "neutral"],
    ["no daylight window", { ...DRY, daylight: null }, NOW, "neutral"],
    ["stale rain is not believed", { ...WET, stale: true }, NOW, "neutral"],
    ["stale reading still knows the dark", { ...WET, stale: true }, at("2026-10-10T18:00:00Z"), "bad"],
  ];
  for (const [label, weather, now, day] of rows) assert.equal(worthItDay(weather, now), day, label);
});

test("snoozed places are left out, also when the filter asks for them", () => {
  const db = freshDb();
  place(db, "Offen");
  snooze(db, U, place(db, "Verschoben"));
  for (const includeSnoozed of [false, true]) {
    const { items, total } = listWorthIt(db, U, { maxDriveMinutes: 60, includeSnoozed }, UNKNOWN, NOW);
    assert.deepEqual(items.map((o) => o.name), ["Offen"]);
    assert.equal(total, 1);
  }
});

test("limit and offset page through the ranking, not through the nearest places", () => {
  const db = freshDb();
  place(db, "Nah", { drive: 5, endorsement: 1 });
  place(db, "Weit", { drive: 55, endorsement: 10 });
  place(db, "Mitte", { drive: 30, endorsement: 6 });
  const page = (offset: number) =>
    listWorthIt(db, U, { maxDriveMinutes: 60, limit: 1, offset }, UNKNOWN, NOW);
  assert.deepEqual([0, 1, 2].map((o) => page(o).items[0]?.name), ["Weit", "Mitte", "Nah"]);
  assert.equal(page(0).total, 3);
  // Out-of-range paging is clamped, never counted from the end.
  assert.deepEqual(page(-2).items.map((o) => o.name), ["Weit"]);
  assert.deepEqual(
    listWorthIt(db, U, { maxDriveMinutes: 60, limit: -1 }, UNKNOWN, NOW).items,
    [],
  );
});
