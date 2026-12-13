import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import type { Db } from "../db/index.ts";
import { addBookmark } from "../core/bookmarks.ts";
import { listEvents } from "../core/events.ts";
import { pruneDepartedTowns, type CalendarConfig } from "./stages/harvest-events.ts";
import { pruneDepartedVenues, type VenueConfig } from "./stages/harvest-venue-events.ts";
import { judgeEventFamily } from "./stages/events-family.ts";

/**
 * A town or a venue leaving the config used to DELETE its events, and `event_bookmark` cascades.
 * Since the deployment harvests itself, that delete runs where the family's bookmarks are. A
 * bookmarked Termin is retired instead — off every list, row and bookmark kept.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = new Date("2026-11-25T10:00:00Z");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const event = (db: Db, id: number, sourceKind: string, externalId: string, municipality: string): void => {
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, family_verdict, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, 'Laternenlauf', 'laternenlauf', '2026-12-01T17:00:00', 1, 'kids keyword',
             '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  ).run(id, sourceKind, externalId, municipality);
};

const ids = (db: Db): number[] =>
  (db.prepare("SELECT id FROM event ORDER BY id").all() as Array<{ id: number }>).map((r) => r.id);

function assertRetired(db: Db, kept: number, gone: number): void {
  assert.deepEqual(ids(db), [kept], `event ${gone} is deleted, ${kept} is kept`);
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM event_bookmark WHERE event_id = ?").get(kept) as { n: number }).n,
    1,
    "the bookmark survives",
  );
  assert.ok(!listEvents(db, {}, NOW).some((e) => e.id === kept), "no longer offered");
  judgeEventFamily(db);
  assert.ok(!listEvents(db, {}, NOW).some((e) => e.id === kept), "and re-judging does not revive it");
}

test("a bookmarked Termin of a town that left the config is retired, an unbookmarked one deleted", () => {
  const db = freshDb();
  event(db, 1, "hw_typo3", "a", "Weggezogen");
  event(db, 2, "hw_typo3", "b", "Weggezogen");
  addBookmark(db, HOUSEHOLD_USER_ID, 1, NOW);
  assert.ok(listEvents(db, {}, NOW).some((e) => e.id === 1), "listed before the prune");

  const towns = [{ municipality: "Eningen unter Achalm" }] as CalendarConfig[];
  pruneDepartedTowns(db, towns, {});
  assertRetired(db, 1, 2);
});

test("a bookmarked Termin of a venue that left the config is retired, an unbookmarked one deleted", () => {
  const db = freshDb();
  event(db, 1, "beuren_listing", "99#a", "Beuren");
  event(db, 2, "beuren_listing", "99#b", "Beuren");
  addBookmark(db, HOUSEHOLD_USER_ID, 1, NOW);
  assert.ok(listEvents(db, {}, NOW).some((e) => e.id === 1), "listed before the prune");

  const venues = [{ outingId: 7, family: "beuren_listing" }] as VenueConfig[];
  pruneDepartedVenues(db, venues, {});
  assertRetired(db, 1, 2);
});
