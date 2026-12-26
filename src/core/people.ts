import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { SEALED_COLUMNS } from "../db/seal.ts";
import { HOUSEHOLD_OF } from "./household.ts";
import { MAX_PEOPLE, recordedRows } from "./limits.ts";
import { recordedBy, recordedByNameSql } from "./recorded-by.ts";

/**
 * Who lives here, and who is along today.
 *
 * The one place the roster is read and written, the way core/outings.ts is for outings.
 * src/family.ts still holds the household this started as — that is where the seed in
 * migration 0006 came from — but it is history now: anything that wants to know who is
 * coming asks this module, so the two phones cannot disagree about it.
 *
 * Age is derived from a birth year on every read rather than stored, because a stored age
 * goes stale silently and still looks like an answer. `age` is null when no year was given,
 * which is the normal case for an adult and an honest one for a guest nobody asked.
 *
 * THE ROSTER IS PER HOUSEHOLD (migration 0028). The roster decides the ages written onto a
 * visit and the ages the deck filters by, so it belongs to the people who actually live
 * together: every member of a household reads and edits the same one, and an account in
 * another household — a test account, say — can neither see nor touch it. `user_id` on a row
 * is who added it, shown to the other members as `recordedBy`.
 *
 * A new household starts EMPTY. There is no starter list: the people who can sign in are no
 * longer only this family, and every name in a starter list would be somebody else's child.
 * The front end shows an empty roster as empty and asks for the first person.
 */

export type Person = {
  id: number;
  name: string;
  role: "kid" | "adult";
  bornYear: number | null;
  age: number | null;
  guest: 0 | 1;
  likes: string[];
  note: string | null;
  initial: string;
  /** Who added this person: `null` when it was the viewer, else that member's first name. */
  recordedBy: string | null;
};

type Row = {
  id: number;
  name: string;
  role: string;
  born_year: number | null;
  guest: number;
  likes: string;
  note: string | null;
  user_id: number;
  recorded_by_name: string | null;
};

const SELECT = `SELECT id, unseal(name) AS name, role, CAST(unseal(born_year) AS INTEGER) AS born_year, guest,
                       unseal(likes) AS likes, unseal(note) AS note, user_id,
                       ${recordedByNameSql("person")} AS recorded_by_name
                  FROM person`;

/** The rows of the viewer's household, for a WHERE clause; binds the viewer's id. */
const MINE = `household_id = ${HOUSEHOLD_OF}`;

/**
 * Rejected input, reported with the status the API should answer.
 *
 * 400 for anything the caller could fix by sending something else, 404 for a person who is
 * not there, 409 for a change the roster itself refuses. Carrying the code here keeps the
 * three write endpoints from each re-deciding what a given failure means.
 */
export class PersonError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PersonError";
    this.status = status;
  }
}

function bad(message: string): never {
  throw new PersonError(400, message);
}

const hydrate = (r: Row, year: number, viewerId: number): Person => {
  let likes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(r.likes);
    if (Array.isArray(parsed)) likes = parsed.filter((v): v is string => typeof v === "string");
  } catch {
    // A malformed list of wishes must not lose the person; it only means their chips are
    // missing until someone sets them again.
  }
  return {
    id: r.id,
    name: r.name,
    role: r.role === "adult" ? "adult" : "kid",
    bornYear: r.born_year,
    age: r.born_year === null ? null : year - r.born_year,
    guest: r.guest ? 1 : 0,
    likes,
    note: r.note,
    initial: r.name.charAt(0).toUpperCase(),
    recordedBy: recordedBy(viewerId, r.user_id, r.recorded_by_name),
  };
};

/** The household first, then today's guests; within each, the order they were added. */
export function listPeople(db: Db, userId: number, now: Date = new Date()): Person[] {
  const rows = db
    .prepare(`${SELECT} WHERE ${MINE} ORDER BY guest, sort_order, id`)
    .all(userId) as Row[];
  const year = now.getFullYear();
  return rows.map((r) => hydrate(r, year, userId));
}

function getPerson(db: Db, userId: number, id: number, now: Date = new Date()): Person | null {
  const row = db
    .prepare(`${SELECT} WHERE ${MINE} AND id = ?`)
    .get(userId, id) as Row | undefined;
  return row ? hydrate(row, now.getFullYear(), userId) : null;
}

// Another household's roster entry is not "forbidden", it is "no such person": the id names
// nothing this account can see, and a different answer would confirm that it exists.
function mustGet(db: Db, userId: number, id: number): Person {
  const found = getPerson(db, userId, id);
  if (!found) throw new PersonError(404, "no such person");
  return found;
}

// ---- validation --------------------------------------------------------------------

const MAX_NAME = 40;
const MAX_NOTE = 200;
/** Far more wishes than there are payoff tags, and each longer than any tag's key. */
const MAX_LIKES = 50;
const MAX_LIKE = 60;

type Columns = {
  name: string;
  role: string;
  born_year: number | null;
  guest: number;
  likes: string;
  note: string | null;
};

function cleanName(raw: unknown): string {
  if (typeof raw !== "string") bad("name must be text");
  const name = raw.trim();
  if (name.length === 0) bad("name is required");
  if (name.length > MAX_NAME) bad(`name must be at most ${MAX_NAME} characters`);
  return name;
}

function cleanRole(raw: unknown): string {
  if (raw !== "kid" && raw !== "adult") bad("role must be 'kid' or 'adult'");
  return raw;
}

/**
 * A year, not a birthday, and not an age.
 *
 * The lower bound is deliberately loose — a great-grandmother along for the afternoon is a
 * real guest — and the upper bound is this year, because a child born next year is not yet
 * anyone we can record an age for.
 */
function cleanBornYear(raw: unknown): number | null {
  if (raw === null || raw === "") return null;
  const year = Number(raw);
  const thisYear = new Date().getFullYear();
  if (!Number.isInteger(year) || year < 1900 || year > thisYear) {
    bad(`bornYear must be a year between 1900 and ${thisYear}, or null`);
  }
  return year;
}

function cleanGuest(raw: unknown): number {
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (raw === 0 || raw === 1 || raw === "0" || raw === "1") return Number(raw);
  return bad("guest must be true or false");
}

function cleanLikes(raw: unknown): string[] {
  if (!Array.isArray(raw)) bad("likes must be a list of payoff tag keys");
  const likes: string[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== "string") bad("likes must be a list of payoff tag keys");
    const key = entry.trim();
    if (key.length > MAX_LIKE) bad("likes must be a list of payoff tag keys");
    if (key.length > 0 && !likes.includes(key)) likes.push(key);
    if (likes.length > MAX_LIKES) bad(`likes must be at most ${MAX_LIKES}`);
  }
  return likes;
}

function cleanNote(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") bad("note must be text");
  const note = raw.trim();
  if (note.length > MAX_NOTE) bad(`note must be at most ${MAX_NOTE} characters`);
  return note.length === 0 ? null : note;
}

/**
 * Whatever of a person was actually sent, checked and translated to columns.
 *
 * An unrecognised key refuses rather than being dropped, because the caller is a phone
 * posting JSON: a silently ignored `bornyear` looks exactly like a save that worked. The
 * fields we hand back but do not accept — id, age, initial and recordedBy — are the exception,
 * ignored rather than refused, so that reading a person, changing one thing and sending the
 * whole object back does the obvious thing instead of failing on our own output.
 */
const DERIVED = new Set(["id", "age", "initial", "recordedBy"]);

function readPatch(input: Record<string, unknown>): Partial<Columns> {
  // The body is whatever JSON.parse returned, which can be a bare null, a number or an
  // array. That is a bad request, not a crash.
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    bad("expected an object describing a person");
  }

  const values: Partial<Columns> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (DERIVED.has(key)) continue;
    switch (key) {
      case "name":
        values.name = cleanName(raw);
        break;
      case "role":
        values.role = cleanRole(raw);
        break;
      case "bornYear":
        values.born_year = cleanBornYear(raw);
        break;
      case "guest":
        values.guest = cleanGuest(raw);
        break;
      case "likes":
        values.likes = JSON.stringify(cleanLikes(raw));
        break;
      case "note":
        values.note = cleanNote(raw);
        break;
      default:
        bad(`${key} is not a person field`);
    }
  }
  return values;
}

// ---- writes ------------------------------------------------------------------------

/** Accepts `{ name, role, bornYear?, guest?, likes?, note? }`; name and role are required. */
export function createPerson(db: Db, userId: number, input: Record<string, unknown>): Person {
  const values = readPatch(input);
  if (values.name === undefined) bad("name is required");
  if (values.role === undefined) bad("role is required");

  if (recordedRows(db, "person", userId) >= MAX_PEOPLE) {
    throw new PersonError(409, `Es sind schon ${MAX_PEOPLE} Personen eingetragen. Mehr geht nicht.`);
  }

  const now = nowIso();
  const res = db
    .prepare(
      `INSERT INTO person (user_id, household_id, name, role, born_year, guest, likes, note,
                           sort_order, created_at, updated_at)
       VALUES (?, ${HOUSEHOLD_OF}, seal(?), ?, seal(?), ?, seal(?), seal(?),
               (SELECT coalesce(max(sort_order), 0) + 1 FROM person WHERE ${MINE}), ?, ?)`,
    )
    .run(
      userId,
      userId,
      values.name,
      values.role,
      values.born_year ?? null,
      values.guest ?? 0,
      values.likes ?? "[]",
      values.note ?? null,
      userId,
      now,
      now,
    );
  return mustGet(db, userId, Number(res.lastInsertRowid));
}

/**
 * Non-guest adults: the one thing the roster is never allowed to run out of.
 *
 * A household made only of guests is a household nobody lives in, and the app would carry on
 * offering to record afternoons for a family that, as far as it knows, is not here. Both
 * writers below consult this, in the same terms, so they cannot drift apart — an edit can
 * empty the household exactly as surely as a delete can.
 */
const isResident = (role: string, guest: number): boolean => role === "adult" && guest === 0;

const residentAdults = (db: Db, userId: number): number =>
  (
    db
      .prepare(
        `SELECT count(*) AS n FROM person WHERE ${MINE} AND role = 'adult' AND guest = 0`,
      )
      .get(userId) as { n: number }
  ).n;

const SEALED = SEALED_COLUMNS.find((s) => s.table === "person")!.columns;

/** Any subset of the same fields. Only what was sent is touched. */
export function updatePerson(
  db: Db,
  userId: number,
  id: number,
  patch: Record<string, unknown>,
): Person {
  // 404 before 400: "who?" is the more useful answer to a phone holding a stale roster.
  const before = mustGet(db, userId, id);
  const values = readPatch(patch);
  const columns = Object.keys(values) as Array<keyof Columns>;
  if (columns.length === 0) bad("nothing to update");

  // Demoting the last adult to a kid, or marking them a guest, leaves nobody living here —
  // the same hole deletePerson refuses to dig, reached with a different verb.
  const stays = isResident(values.role ?? before.role, values.guest ?? before.guest);
  if (isResident(before.role, before.guest) && !stays && residentAdults(db, userId) === 1) {
    throw new PersonError(409, "at least one adult has to stay in the household");
  }

  db.prepare(
    `UPDATE person SET ${columns.map((c) => `${c} = ${SEALED.includes(c) ? "seal(?)" : "?"}`).join(", ")}, updated_at = ?
      WHERE ${MINE} AND id = ?`,
  ).run(...columns.map((c) => values[c] ?? null), nowIso(), userId, id);

  return mustGet(db, userId, id);
}

/**
 * Two deletions are refused, both because they would leave the app with no household.
 *
 * A logged visit takes its kids' ages from this table and the deck filters on them; an empty
 * roster leaves both with nothing to read, and the phone with an empty list and no obvious
 * way back. Removing the last resident adult is the same thing one step earlier. Both are
 * far more likely to be a mis-tap than an intention, so they refuse rather than ask.
 *
 * The adult rule is asked only of a deletion that actually removes one. A roster that has
 * somehow already run out of adults must still be editable — refusing every delete until an
 * adult reappears would lock the family out of the one screen that could fix it.
 */
export function deletePerson(db: Db, userId: number, id: number): void {
  const person = mustGet(db, userId, id);
  const total = (
    db.prepare(`SELECT count(*) AS n FROM person WHERE ${MINE}`).get(userId) as { n: number }
  ).n;

  if (total === 1) throw new PersonError(409, "the household cannot be empty");
  if (isResident(person.role, person.guest) && residentAdults(db, userId) === 1) {
    throw new PersonError(409, "at least one adult has to stay in the household");
  }

  db.prepare(`DELETE FROM person WHERE ${MINE} AND id = ?`).run(userId, id);
}

/**
 * The ages that go on a visit by default, youngest first.
 *
 * Guests are left out: the record is of who the family is, not of who happened to come
 * along, and a visiting cousin's age would misread as a fourth child forever after. A kid
 * with no birth year contributes nothing rather than a guess (ADR 0002).
 */
export function kidAgesFrom(db: Db, userId: number, now: Date = new Date()): number[] {
  return listPeople(db, userId, now)
    .filter((p) => p.guest === 0 && p.role === "kid" && p.age !== null)
    .map((p) => p.age as number)
    .sort((a, b) => a - b);
}
