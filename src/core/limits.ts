import type { Db } from "../db/index.ts";

/**
 * How much one account may store.
 *
 * With public sign-up anybody with a Google account writes into the same database file, and the
 * nightly backup keeps fourteen copies of it. The numbers are far past anything a family reaches
 * in years; they are there for a script. They are counted by who recorded a row, so somebody
 * joining a household never uses up what the others may still add.
 *
 * Everything not named here is bounded already: a snooze, an answer or a bell is one row for each
 * place or Termin.
 */
export const MAX_VISITS = 10_000;
export const MAX_LISTS = 200;
/** Places in a household's own lists together. The favourites hold each place once and need no cap. */
export const MAX_LIST_ITEMS = 10_000;
export const MAX_PEOPLE = 100;
/** "Zuletzt angesehen": the oldest go first, nothing is refused. */
export const MAX_INTERACTIONS = 20_000;
export const MAX_GUEST_IMPORTS = 500;

/** A page of text. Longer than anybody types on a phone, so an entry made offline is not lost to it. */
export const MAX_NOTE_LENGTH = 5_000;
export const MAX_SHORT_TEXT = 200;
export const MAX_LIST_NAME = 100;

/** What was sent cannot be stored. The message is German, for the person who sent it. */
export class LimitError extends Error {
  status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.name = "LimitError";
    this.status = status;
  }
}

/** How many rows of `table` this account recorded. The name is always a constant of ours. */
export const recordedRows = (db: Db, table: "visit" | "collection" | "person" | "guest_import", userId: number): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as { n: number }).n;

export const listItemRows = (db: Db, householdId: number): number =>
  (
    db
      .prepare(
        `SELECT count(*) AS n FROM collection_item ci JOIN collection c ON c.id = ci.collection_id
          WHERE c.household_id = ? AND c.kind <> 'favourites'`,
      )
      .get(householdId) as { n: number }
  ).n;

/** Refuses text longer than `max`. Refused, not cut: half a note is not what somebody wrote. */
export function checkText(what: string, text: string | null | undefined, max: number): void {
  if (text != null && text.length > max) throw new LimitError(400, `${what}: höchstens ${max} Zeichen.`);
}

/** A calendar day `YYYY-MM-DD` that exists. */
export function isCalendarDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}
