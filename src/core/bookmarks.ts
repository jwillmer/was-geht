import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { type EventCard, getEvent } from "./events.ts";
import { HOUSEHOLD_OF } from "./household.ts";
import { deviceNamer, recordedBy, recordedByNameSql } from "./recorded-by.ts";

/**
 * Vorgemerkte Termine — the events somebody put a bell on.
 *
 * The bell is the only gesture in the app that schedules something. Everything else records
 * a judgement about a place; this one says "tell me about this on the evening before", and
 * the scheduler reads exactly this table to decide who to tell what.
 *
 * A bookmark belongs to the household that made it (migration 0028), not to the database and
 * not to one account: everybody living there sees the same bells and gets the reminder on
 * their own phones. `user_id` is who set it last. A household of one is the account it was
 * before, so a Termin nobody there marked still never arrives out of nowhere.
 */

/**
 * Adds a bookmark. An existing one for the household stays one bell, now recorded as the
 * caller's.
 *
 * Only for an event that is live and judged suitable — `getEvent` applies both, and returning
 * null here rather than inserting is what stops a bookmark from being created for a Termin
 * that has already happened. A reminder that cannot be honestly generated should not have a
 * row that promises one.
 */
export function addBookmark(
  db: Db,
  userId: number,
  eventId: number,
  now: Date = new Date(),
  /** Who set it: NULL is the app, `device:<id>` a paired device (migration 0027). */
  via?: string,
  /** For the card handed back: free pictures only, for a viewer outside the owner household. */
  opts: { freeImagesOnly?: boolean } = {},
): EventCard | null {
  const event = getEvent(db, eventId, now, opts);
  if (!event) return null;

  db.prepare(
    `INSERT INTO event_bookmark (user_id, household_id, event_id, created_at, via)
     VALUES (?, ${HOUSEHOLD_OF}, ?, ?, ?)
     ON CONFLICT (household_id, event_id) DO UPDATE SET user_id = excluded.user_id, via = excluded.via`,
  ).run(userId, userId, eventId, nowIso(), via ?? null);

  return event;
}

/** Returns true when a bookmark was actually removed. Any member may remove any of the household's. */
export function removeBookmark(db: Db, userId: number, eventId: number): boolean {
  const info = db
    .prepare(`DELETE FROM event_bookmark WHERE household_id = ${HOUSEHOLD_OF} AND event_id = ?`)
    .run(userId, eventId);
  return Number(info.changes) > 0;
}

export function isBookmarked(db: Db, userId: number, eventId: number): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM event_bookmark WHERE household_id = ${HOUSEHOLD_OF} AND event_id = ?`)
      .get(userId, eventId) !== undefined
  );
}

/** Just the ids, for the front end's bell state. Cheap enough to send with any payload. */
export function bookmarkedIds(db: Db, userId: number): number[] {
  return (
    db
      .prepare(`SELECT event_id FROM event_bookmark WHERE household_id = ${HOUSEHOLD_OF} ORDER BY event_id`)
      .all(userId) as Array<{ event_id: number }>
  ).map((r) => r.event_id);
}

/**
 * A bookmarked card, with who set the bell (`null` when it was the viewer), how (`via`: NULL the
 * app, `device:<id>` a paired device) and that device's name (`viaName`, see `deviceNamer`).
 */
export type BookmarkCard = EventCard & { recordedBy: string | null; via: string | null; viaName: string | null };

/**
 * The bookmarked events, as cards, soonest first.
 *
 * Read one at a time through `getEvent` rather than by a join, deliberately. `getEvent` is
 * the only place the live-event window is written down, and a bookmark on a Termin that has
 * since finished must disappear from this list rather than be rendered as if it were still
 * ahead. A join would have to restate that window and could drift from it; a household has a
 * handful of bookmarks, so the loop costs nothing.
 */
export function listBookmarks(
  db: Db,
  userId: number,
  now: Date = new Date(),
  /** Free pictures only; `server.ts` asks for this on every read. */
  opts: { freeImagesOnly?: boolean } = {},
): BookmarkCard[] {
  const rows = db
    .prepare(
      `SELECT b.event_id, b.user_id, b.via, ${recordedByNameSql("b")} AS name
         FROM event_bookmark b WHERE b.household_id = ${HOUSEHOLD_OF} ORDER BY b.event_id`,
    )
    .all(userId) as Array<{ event_id: number; user_id: number; via: string | null; name: string | null }>;
  const viaName = deviceNamer(db, userId);
  return rows
    .flatMap((r) => {
      const event = getEvent(db, r.event_id, now, opts);
      return event
        ? [{ ...event, recordedBy: recordedBy(userId, r.user_id, r.name), via: r.via, viaName: viaName(r.via) }]
        : [];
    })
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
}

/**
 * Every account whose household has at least one bell set, so the scheduler can ask each of
 * them what is due without loading the whole table. A bell set by one member reminds every
 * member: the reminder is per account (its own dedupe key, its own phones), the bell is not.
 */
export function usersWithBookmarks(db: Db): number[] {
  return (
    db
      .prepare(
        `SELECT m.user_id FROM household_member m
          WHERE m.household_id IN (SELECT household_id FROM event_bookmark)
          ORDER BY m.user_id`,
      )
      .all() as Array<{ user_id: number }>
  ).map((r) => r.user_id);
}
