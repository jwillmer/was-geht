import type { Db } from "../db/index.ts";
import {
  addToCollection,
  addVisit,
  favouritesCollection,
  removeFromCollection,
  snooze,
  SNOOZE_DAYS,
  unsnooze,
  type OutingSummary,
  deleteVisit,
} from "../core/outings.ts";
import { householdOf } from "../core/household.ts";
import { localDay } from "../core/time.ts";

/**
 * What the household's voice assistant may WRITE, with a household key (`assist_key`, created in
 * Einstellungen › Haushalt › Sprachassistent) or, with sign-in off, `WASGEHT_ASSIST_TOKEN`.
 *
 * "Wir waren heute auf der Achalm", "das ist einer unserer Favoriten", "schlag das gerade nicht
 * vor" — said in the kitchen and stored here, in the household, because this app is where the
 * family's own history lives and the assistant keeps no copy of it. A key writes as the member
 * who created it, into their household; the env token writes as `HOUSEHOLD_USER_ID`.
 *
 * EXACTLY THESE ROUTES, by method and path. `app.ts` lets an assist caller through its gate
 * only for an entry of this table (or one of the read token's GETs), so every other write the app
 * has — discards, the roster, lists, push, facts, sync — stays refused, including any route added
 * later. Each handler calls the same core function the app's own route calls; the rules that
 * differ are the ones a voice needs: a visit is one per place and day, a date at most
 * `MAX_PAST_DAYS` back, and an undo that reaches only what the assistant itself wrote.
 *
 * Everything written here is marked `via = 'assist'` (migrations 0026, 0027), and a visit also by
 * `client_ref = 'assist:<outing>:<day>'`, which is how the household's spoken visit of a place
 * and day is found again, whichever member's key said it.
 */
export const ASSIST_WRITES: ReadonlyArray<{ readonly method: "POST"; readonly path: string }> = [
  { method: "POST", path: "/api/assist/visit" },
  { method: "POST", path: "/api/assist/visit/undo" },
  { method: "POST", path: "/api/assist/favourite" },
  { method: "POST", path: "/api/assist/snooze" },
  { method: "POST", path: "/api/assist/unsnooze" },
];

export const isAssistWrite = (method: string | undefined, path: string): boolean =>
  ASSIST_WRITES.some((r) => r.method === method && r.path === path);

/** How far back a visit may be dated by voice. Older ones belong on the phone, with care. */
export const MAX_PAST_DAYS = 60;

/** The marker on everything this module writes. */
export const VIA = "assist";

/** The client reference that makes a spoken visit one per place and day, and findable. */
export const visitRef = (outingId: number, day: string): string => `${VIA}:${outingId}:${day}`;

export type Answer = { status: number; body: unknown };

const bad = (error: string): Answer => ({ status: 400, body: { error } });

/** A positive integer outing id from the body, or a sentence for the 400. */
function outingIdOf(body: Record<string, unknown>): number | string {
  const id = body["outingId"];
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : "outingId must be a place id";
}

/**
 * `visitedOn`, checked: absent means the household's today; otherwise a real calendar day,
 * not after today and not more than `MAX_PAST_DAYS` before it. "Today" is Europe/Berlin's, not
 * UTC's, so a visit logged at 00:30 lands on the day the family lived through.
 */
export function visitDay(raw: unknown, now: Date): string | { error: string } {
  const today = localDay(now);
  if (raw === undefined || raw === null || raw === "") return today;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return { error: "visitedOn must be a date like 2026-09-12" };
  }
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    return { error: "visitedOn is not a calendar date" };
  }
  if (raw > today) return { error: "visitedOn is in the future" };
  const oldest = new Date(`${today}T00:00:00Z`);
  oldest.setUTCDate(oldest.getUTCDate() - MAX_PAST_DAYS);
  if (raw < oldest.toISOString().slice(0, 10)) {
    return { error: `visitedOn is more than ${MAX_PAST_DAYS} days ago` };
  }
  return raw;
}

/** `rating`, checked against the app's scale (1–5, `visit.rating`). Absent is no rating. */
function ratingOf(raw: unknown): number | null | undefined | { error: string } {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 5) return raw;
  return { error: "rating must be a whole number from 1 to 5" };
}

/** The longest snooze a caller may ask for: a year, after which "not now" means "never". */
export const MAX_SNOOZE_DAYS = 365;

/**
 * `days` of a snooze, checked: absent is the app's default (`SNOOZE_DAYS`, what voice sends);
 * the tablet's "Nicht heute" sends 1. A whole number from 1 to `MAX_SNOOZE_DAYS`, nothing else.
 */
function snoozeDaysOf(raw: unknown): number | { error: string } {
  if (raw === undefined) return SNOOZE_DAYS;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_SNOOZE_DAYS) return raw;
  return { error: `days must be a whole number from 1 to ${MAX_SNOOZE_DAYS}` };
}

/**
 * At most `limit` writes per `windowMs`, in memory, for the one assist caller.
 *
 * A sliding window over the timestamps of accepted writes. In memory on purpose: one process,
 * one caller, and a restart forgetting the count costs at most one more window. The clock is
 * passed in so a test never waits for an hour to pass.
 */
export function rateLimiter(limit: number, windowMs: number) {
  const seen: number[] = [];
  return (now: number): { ok: true } | { ok: false; retryAfterSeconds: number } => {
    while (seen.length > 0 && seen[0]! <= now - windowMs) seen.shift();
    if (seen.length >= limit) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((seen[0]! + windowMs - now) / 1000)) };
    }
    seen.push(now);
    return { ok: true };
  };
}

export const ASSIST_WRITES_PER_HOUR = 30;

/**
 * `rateLimiter` per caller: one window for each household key, so one busy kitchen cannot spend
 * another key's writes. `id` is never the key itself (the caller passes its hash); an entry
 * exists only for a key that was accepted.
 */
export function keyedRateLimiter(limit: number, windowMs: number) {
  const perKey = new Map<string, ReturnType<typeof rateLimiter>>();
  return (id: string, now: number) => {
    let take = perKey.get(id);
    if (take === undefined) perKey.set(id, (take = rateLimiter(limit, windowMs)));
    return take(now);
  };
}

/**
 * One assist write, as `userId` (the key's creator, or `HOUSEHOLD_USER_ID` for the env token) in
 * their household. `path` has already been matched against `ASSIST_WRITES` by the caller, and
 * the caller has already counted it against the rate limit.
 */
export function assistWrite(
  db: Db,
  userId: number,
  path: string,
  body: Record<string, unknown>,
  now: Date,
): Answer {
  const outingId = outingIdOf(body);
  if (typeof outingId === "string") return bad(outingId);
  const place = db.prepare("SELECT 1 FROM outing WHERE id = ?").get(outingId);
  if (place === undefined) return { status: 404, body: { error: "no such outing" } };
  const household = householdOf(db, userId);

  switch (path) {
    case "/api/assist/visit": {
      const day = visitDay(body["visitedOn"], now);
      if (typeof day !== "string") return bad(day.error);
      const rating = ratingOf(body["rating"]);
      if (rating !== null && typeof rating === "object") return bad(rating.error);
      const clientRef = visitRef(outingId, day);
      // One spoken visit per place and day for the HOUSEHOLD: Ben's key saying it after Anna's
      // finds hers, and it stays hers. `addVisit`'s own check is per account only.
      const said = db
        .prepare("SELECT id FROM visit WHERE household_id = ? AND client_ref = ?")
        .get(household, clientRef) as { id: number } | undefined;
      const visit =
        said !== undefined
          ? { id: said.id, duplicate: true }
          : addVisit(
              db,
              userId,
              { outingId, visitedOn: day, clientRef, ...(rating === undefined ? {} : { rating }) },
              VIA,
            );
      // Said twice is one visit — but "and it was great" said the second time is still news.
      // Only a number replaces it: an absent or null rating on a repeat keeps what was said first.
      // Who recorded it (`user_id`) is never changed.
      if (visit.duplicate && typeof rating === "number") {
        db.prepare("UPDATE visit SET rating = ? WHERE id = ? AND household_id = ?").run(rating, visit.id, household);
      }
      const row = db.prepare("SELECT rating FROM visit WHERE id = ? AND household_id = ?").get(visit.id, household) as {
        rating: number | null;
      };
      return {
        status: visit.duplicate ? 200 : 201,
        body: { outingId, visitedOn: day, rating: row.rating, duplicate: visit.duplicate },
      };
    }

    case "/api/assist/visit/undo": {
      const day = visitDay(body["visitedOn"], now);
      if (typeof day !== "string") return bad(day.error);
      // Only the visit the ASSISTANT wrote for this household, place and day, by any member's key:
      // a visit the family logged on a phone is not the assistant's to take back.
      const visit = db
        .prepare("SELECT id FROM visit WHERE household_id = ? AND client_ref = ?")
        .get(household, visitRef(outingId, day)) as { id: number } | undefined;
      if (visit === undefined || !deleteVisit(db, userId, visit.id)) {
        return { status: 404, body: { error: "no visit recorded by the assistant for that place and day" } };
      }
      return { status: 200, body: { outingId, visitedOn: day, removed: true } };
    }

    case "/api/assist/favourite": {
      const on = body["favourite"];
      if (typeof on !== "boolean") return bad("favourite must be true or false");
      const list = favouritesCollection(db, userId, on);
      if (list !== null) {
        if (on) addToCollection(db, userId, list, outingId, VIA);
        else removeFromCollection(db, userId, list, outingId);
      }
      return { status: 200, body: { outingId, favourite: on } };
    }

    case "/api/assist/snooze": {
      const days = snoozeDaysOf(body["days"]);
      if (typeof days === "object") return bad(days.error);
      const until = snooze(db, userId, outingId, days, undefined, VIA);
      return { status: 200, body: { outingId, snoozed: true, until } };
    }

    case "/api/assist/unsnooze": {
      unsnooze(db, userId, outingId);
      return { status: 200, body: { outingId, snoozed: false } };
    }
  }
  return { status: 404, body: { error: "not found" } };
}

/**
 * The household's answers about one place, for the assist caller only: `visited`, `last_visit`
 * (the day, already a date), `favourite`, `snoozed`. Added to the card, never in place of it, so
 * the read token's answer is unchanged; no visit list, no notes, nobody else's data.
 */
export const withHousehold = (
  o: OutingSummary,
  favourites: ReadonlySet<number>,
): OutingSummary & { visited: boolean; favourite: boolean; snoozed: boolean } => ({
  ...o,
  visited: o.visits > 0,
  favourite: favourites.has(o.id),
  snoozed: o.snoozed_until !== null,
});
