import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso, tx } from "../db/index.ts";
// Crosses the core→pipeline line on purpose: an imported discard must carry byte-identical keys
// and reasons to the ones POST /api/outings/:id/discard writes, and a copy would drift.
import { HARD_REASONS, SOFT_REASONS, isHard, subjectKeys, type Reason } from "../pipeline/exclusions.ts";
import { getEvent } from "./events.ts";
import { coerceFact } from "./facts.ts";
import {
  GUEST_DISCARD_NOTE_MAX,
  GUEST_IMPORT_KINDS,
  GUEST_IMPORT_MAX_ID_LENGTH,
  GUEST_IMPORT_MAX_ROWS,
  GUEST_IMPORT_VERSION,
  GUEST_IMPORT_VIA,
  type GuestImportCounts,
  type ImportResult,
} from "./guest-types.ts";
import { createHouseholdOfOne, mergeInto, slugOf } from "./household.ts";
import {
  LimitError,
  MAX_GUEST_IMPORTS,
  MAX_LIST_ITEMS,
  MAX_LIST_NAME,
  MAX_LISTS,
  MAX_VISITS,
  listItemRows,
  recordedRows,
} from "./limits.ts";
import { NEXT_VISIT_ID, checkVisit } from "./outings.ts";
import { PersonError, createPerson } from "./people.ts";

/**
 * A guest's browser store, merged into the account's household at their first sign-in.
 *
 * The rules, and why:
 * - Idempotent by (importId, account): the browser may post the same store twice, and the
 *   second post gets the stored answer back and writes nothing.
 * - A store that grew after an import whose answer was lost comes again whole, as `<id>.2`. What
 *   is there already is not doubled: a visit by its `clientRef`, a person by name and role, a
 *   list by the browser's id for it (`list_ids` in the stored result).
 * - Everything or nothing, in ONE transaction. A store half imported would be posted again,
 *   and its second half would then fold into the first in ways nobody could predict.
 * - The browser is not trusted. A row naming an outing that is not published, or an event that
 *   is not live, is skipped and counted; so is a malformed row. Only a payload that is not a
 *   guest store at all (wrong version, not arrays, over the caps) is refused whole.
 * - Rows land first in a scratch household of their own, recorded as the account, and that
 *   household is then merged with `mergeInto`: the same rules as joining a household (later
 *   snooze wins, newer answer wins, lists renamed on a slug clash, favourites folded), so an
 *   import can never do anything a join could not.
 * - A discard is always the household's private exclusion, whatever its reason. A guest never
 *   curates the corpus.
 * - The roster goes through `createPerson`, the same validator the roster screen uses, straight
 *   into the household, skipping a name and role it already has (the `mergeInto` rule).
 */

export type GuestImportErrorReason = "payload" | "version" | "too_large";

/** A payload refused whole. The caller answers 400 (413 for `too_large`); the message is safe to show. */
export class GuestImportError extends Error {
  reason: GuestImportErrorReason;
  constructor(reason: GuestImportErrorReason, message: string) {
    super(message);
    this.name = "GuestImportError";
    this.reason = reason;
  }
}

const zero = (): GuestImportCounts =>
  Object.fromEntries([...GUEST_IMPORT_KINDS, "listItems"].map((k) => [k, 0])) as GuestImportCounts;

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const optText = (v: unknown): v is string | null | undefined => v === undefined || v === null || typeof v === "string";

/** What `guest_import` keeps: the answer, and which list each of the browser's lists became. */
type StoredResult = ImportResult & { list_ids?: Record<string, number> };

/** Whether the visit route would take it. */
function visitOk(v: Parameters<typeof checkVisit>[0]): boolean {
  try {
    checkVisit(v);
    return true;
  } catch (err) {
    if (err instanceof LimitError) return false;
    throw err;
  }
}

/** An ISO timestamp in the one shape the household tables compare as text, or null. */
function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Every top-level array, checked for shape and size. Missing arrays are empty. */
function arraysOf(payload: Record<string, unknown>): Record<(typeof GUEST_IMPORT_KINDS)[number], unknown[]> {
  const out = {} as Record<(typeof GUEST_IMPORT_KINDS)[number], unknown[]>;
  for (const kind of GUEST_IMPORT_KINDS) {
    const value = payload[kind] ?? [];
    if (!Array.isArray(value)) throw new GuestImportError("payload", `${kind} must be a list`);
    if (value.length > GUEST_IMPORT_MAX_ROWS) {
      throw new GuestImportError("too_large", `${kind} has ${value.length} entries; at most ${GUEST_IMPORT_MAX_ROWS} are accepted`);
    }
    out[kind] = value;
  }
  // All lists together, not each: 2000 lists of 2000 places would hold the one writer for minutes.
  const listItems = out.lists.reduce<number>(
    (sum, list) => sum + (isObject(list) && Array.isArray(list["items"]) ? list["items"].length : 0),
    0,
  );
  if (listItems > GUEST_IMPORT_MAX_ROWS) {
    throw new GuestImportError("too_large", `the lists hold ${listItems} places together; at most ${GUEST_IMPORT_MAX_ROWS} are accepted`);
  }
  return out;
}

/** The text an imported answer is stored as, or null when the value is not one this field takes. */
function factValue(field: string, raw: unknown): string | null {
  // The same rules the fact route writes by (facts.ts `coerce`): a refused value or one that
  // would clear the field is not imported.
  try {
    const v = coerceFact(field, raw);
    return v === null ? null : String(v);
  } catch {
    return null;
  }
}

/**
 * Merge a guest's store into `userId`'s household. A replay of an `importId` this account has
 * already imported returns the stored result and writes nothing. Throws `GuestImportError` for a
 * payload refused whole; anything else thrown rolls the whole import back.
 */
export function importGuest(
  db: Db,
  { userId, payload, now = nowIso() }: { userId: number; payload: unknown; now?: string },
): ImportResult {
  if (!isObject(payload)) throw new GuestImportError("payload", "expected the guest store as an object");
  if (payload["version"] !== GUEST_IMPORT_VERSION) {
    throw new GuestImportError("version", `unsupported guest store version; expected ${GUEST_IMPORT_VERSION}`);
  }
  const importId = payload["importId"];
  if (typeof importId !== "string" || importId.trim() === "" || importId.length > GUEST_IMPORT_MAX_ID_LENGTH) {
    throw new GuestImportError("payload", "importId is missing or malformed");
  }
  const rows = arraysOf(payload);
  const at = new Date(now).toISOString();

  return tx(db, () => {
    const stored = db.prepare("SELECT result_json FROM guest_import WHERE import_id = ? AND user_id = ?").get(importId, userId) as
      | { result_json: string }
      | undefined;
    if (stored !== undefined) {
      const { list_ids: _, ...result } = JSON.parse(stored.result_json) as StoredResult;
      return result;
    }

    // An account without a household gets one the way sign-in makes it (auth.ts).
    const user = db.prepare("SELECT unseal(display_name) AS display_name FROM app_user WHERE id = ?").get(userId) as { display_name: string | null } | undefined;
    if (user === undefined) throw new Error(`guest import: account ${userId} does not exist (app_user)`);
    const target = createHouseholdOfOne(db, userId, user.display_name, at);

    const imported = zero();
    const unknown = zero();
    const invalid = zero();
    let expiredSnoozes = 0;
    let duplicateVisits = 0;
    let duplicatePeople = 0;

    const outingStmt = db.prepare("SELECT id, lat, lon, name FROM outing WHERE id = ? AND status = 'published'");
    const outings = new Map<number, { id: number; lat: number; lon: number; name: string } | null>();
    const outing = (id: number) => {
      if (!outings.has(id)) outings.set(id, (outingStmt.get(id) as { id: number; lat: number; lon: number; name: string } | undefined) ?? null);
      return outings.get(id) ?? null;
    };
    const events = new Map<number, boolean>();
    const liveEvent = (id: number): boolean => {
      if (!events.has(id)) events.set(id, getEvent(db, id, new Date(at)) !== null);
      return events.get(id) as boolean;
    };
    /** Sorts a row naming an outing into invalid, unknown or usable. */
    const usableOuting = (kind: keyof GuestImportCounts, id: unknown) => {
      if (!isId(id)) {
        invalid[kind]++;
        return null;
      }
      const found = outing(id);
      if (found === null) unknown[kind]++;
      return found;
    };

    // No member: nobody's reads ever see it, and it is deleted before the transaction ends.
    const scratch = Number(
      db.prepare("INSERT INTO household (name, created_at, created_by) VALUES (seal('guest-import'), ?, ?)").run(at, userId).lastInsertRowid,
    );

    // ---------------------------------------------------------------- favourites and lists
    const newList = db.prepare(
      `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ?, seal(?), seal_same(?), ?, ?)`,
    );
    const addItem = db.prepare(
      `INSERT INTO collection_item (collection_id, outing_id, added_at, via, added_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    );
    const fill = (collectionId: number, items: unknown[], kind: "favourites" | "listItems"): void => {
      for (const id of items) {
        if (usableOuting(kind, id) === null) continue;
        imported[kind] += Number(addItem.run(collectionId, id as number, at, GUEST_IMPORT_VIA, userId).changes);
      }
    };

    // Also when only a guest list is NAMED "Favoriten": `mergeInto` (favouritesOf) would otherwise
    // take that list for the favourites and fold it away.
    const namedFavourites = rows.lists.some((l) => isObject(l) && typeof l["name"] === "string" && l["name"].trim() === "Favoriten");
    if (rows.favourites.length > 0 || namedFavourites) {
      const fav = Number(newList.run(userId, scratch, "Favoriten", "favoriten", "favourites", at).lastInsertRowid);
      fill(fav, rows.favourites, "favourites");
    }

    // Which list each of the browser's lists became when this same store came before. By the
    // browser's id, so a list renamed since, on either side, is still that list.
    const listIds: Record<string, number> = {};
    const first = importId.replace(/\.\d+$/, "");
    const before = db.prepare(
      `SELECT result_json FROM guest_import
        WHERE user_id = $user AND (import_id = $first OR substr(import_id, 1, length($first) + 1) = $first || '.')
        ORDER BY at, rowid`,
    ).all({ user: userId, first }) as Array<{ result_json: string }>;
    for (const { result_json } of before) Object.assign(listIds, (JSON.parse(result_json) as StoredResult).list_ids);
    const isOurs = db.prepare("SELECT 1 FROM collection WHERE id = ? AND household_id = ? AND kind = 'list'");

    const slugTaken = db.prepare("SELECT 1 FROM collection WHERE household_id = ? AND slug = seal_same(?)");
    for (const list of rows.lists) {
      const name = isObject(list) && typeof list["name"] === "string" ? list["name"].trim().slice(0, MAX_LIST_NAME) : "";
      if (!isObject(list) || name === "" || !Array.isArray(list["items"])) {
        invalid.lists++;
        continue;
      }
      const key = Number.isInteger(list["id"]) ? String(list["id"]) : null;
      const earlier = key === null ? undefined : listIds[key];
      if (earlier !== undefined && isOurs.get(earlier, target) !== undefined) {
        fill(earlier, list["items"] as unknown[], "listItems");
        continue;
      }
      // Two guest lists may make the same slug; the scratch household needs them apart. A clash
      // with the target's lists is `mergeInto`'s to rename.
      const base = slugOf(name) || "liste";
      let slug = base;
      for (let i = 2; slugTaken.get(scratch, slug) !== undefined; i++) slug = `${base}-${i}`;
      const id = Number(newList.run(userId, scratch, name, slug, "list", at).lastInsertRowid);
      if (key !== null) listIds[key] = id;
      imported.lists++;
      fill(id, list["items"] as unknown[], "listItems");
    }

    // ---------------------------------------------------------------- visits
    // Per household, whoever recorded it: a ref the household has, or has deleted, is the same tap, replayed.
    const refKnown = db.prepare(
      `SELECT 1 FROM visit WHERE household_id = $household AND client_ref = $ref
        UNION ALL SELECT 1 FROM deleted_visit WHERE household_id = $household AND client_ref = $ref`,
    );
    const known = (household: number, ref: string): boolean => refKnown.get({ household, ref }) !== undefined;
    const addVisit = db.prepare(
      `INSERT INTO visit (id, user_id, household_id, outing_id, visited_on, rating, kids_ages, weather, note,
                          client_ref, created_at, via)
       VALUES (${NEXT_VISIT_ID}, ?, ?, ?, ?, ?, seal(?), ?, seal(?), ?, ?, ?)`,
    );
    for (const v of rows.visits) {
      if (!isObject(v)) {
        invalid.visits++;
        continue;
      }
      const { clientRef, visitedOn, rating, note, weather, kidsAges } = v;
      if (typeof clientRef !== "string" || clientRef === "" || typeof visitedOn !== "string" || !optText(note) || !optText(weather) ||
          !visitOk({ clientRef, visitedOn, rating, note, weather, kidsAges } as Parameters<typeof checkVisit>[0])) {
        invalid.visits++;
        continue;
      }
      if (usableOuting("visits", v["outingId"]) === null) continue;
      if (known(target, clientRef) || known(scratch, clientRef)) {
        duplicateVisits++;
        continue;
      }
      addVisit.run(
        userId, scratch, v["outingId"] as number, visitedOn, (rating as number | null | undefined) ?? null,
        // Unknown ages stay unknown: the guest's roster is not this household's.
        Array.isArray(kidsAges) ? JSON.stringify(kidsAges) : null,
        (weather as string | null | undefined) ?? null, (note as string | null | undefined) ?? null,
        clientRef, at, GUEST_IMPORT_VIA,
      );
      imported.visits++;
    }

    // ---------------------------------------------------------------- snoozes
    const addSnooze = db.prepare(
      `INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at, via)
       VALUES (?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT (household_id, outing_id) DO UPDATE SET until = excluded.until WHERE excluded.until > snooze.until`,
    );
    for (const s of rows.snoozes) {
      const until = isObject(s) ? isoOrNull(s["until"]) : null;
      if (!isObject(s) || until === null) {
        invalid.snoozes++;
        continue;
      }
      if (usableOuting("snoozes", s["outingId"]) === null) continue;
      if (until <= at) {
        expiredSnoozes++;
        continue;
      }
      addSnooze.run(userId, scratch, s["outingId"] as number, until, at, GUEST_IMPORT_VIA);
      imported.snoozes++;
    }

    // ---------------------------------------------------------------- discards (private only)
    const reasons = [...HARD_REASONS, ...SOFT_REASONS] as readonly string[];
    const addExclusion = db.prepare(
      `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, note, group_id, decided_at, decided_by)
       VALUES (?, ?, ?, ?, ?, ?, seal(?), ?, ?, 'human')
       ON CONFLICT (key_kind, key, household_id) WHERE household_id IS NOT NULL DO NOTHING`,
    );
    for (const d of rows.discards) {
      const note = isObject(d) && typeof d["note"] === "string" ? d["note"].trim() : null;
      if (!isObject(d) || typeof d["reason"] !== "string" || !reasons.includes(d["reason"]) ||
          (d["note"] !== undefined && d["note"] !== null && typeof d["note"] !== "string") ||
          (note !== null && note.length > GUEST_DISCARD_NOTE_MAX)) {
        invalid.discards++;
        continue;
      }
      const found = usableOuting("discards", d["outingId"]);
      if (found === null) continue;
      const reason = d["reason"] as Reason;
      const group = randomUUID();
      for (const k of subjectKeys({ outingId: found.id, lat: found.lat, lon: found.lon, name: found.name })) {
        addExclusion.run(userId, scratch, k.kind, k.key, reason, isHard(reason) ? 1 : 0, note || null, group, at);
      }
      imported.discards++;
    }

    // ---------------------------------------------------------------- answers
    const addFact = db.prepare(
      `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (household_id, outing_id, field) DO UPDATE SET value = excluded.value, answered_at = excluded.answered_at
       WHERE excluded.answered_at > user_outing_facts.answered_at`,
    );
    for (const f of rows.facts) {
      const value = isObject(f) && typeof f["fact"] === "string" ? factValue(f["fact"], f["value"]) : null;
      const answeredAt = isObject(f) && f["answeredAt"] !== undefined ? isoOrNull(f["answeredAt"]) : at;
      if (!isObject(f) || value === null || answeredAt === null) {
        invalid.facts++;
        continue;
      }
      if (usableOuting("facts", f["outingId"]) === null) continue;
      // A clock running ahead must not make a guest's answer win every merge to come.
      addFact.run(userId, scratch, f["outingId"] as number, f["fact"] as string, value, answeredAt > at ? at : answeredAt);
      imported.facts++;
    }

    // ---------------------------------------------------------------- bookmarks and recent
    const addBookmark = db.prepare(
      `INSERT INTO event_bookmark (user_id, household_id, event_id, created_at, via) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    );
    for (const id of rows.bookmarks) {
      if (!isId(id)) {
        invalid.bookmarks++;
        continue;
      }
      if (!liveEvent(id)) {
        unknown.bookmarks++;
        continue;
      }
      imported.bookmarks += Number(addBookmark.run(userId, scratch, id, at, GUEST_IMPORT_VIA).changes);
    }

    const addInteraction = db.prepare(
      `INSERT INTO interaction (user_id, household_id, device_id, kind, outing_id, event_id, at)
       VALUES (?, ?, NULL, 'opened', ?, ?, ?)`,
    );
    for (const r of rows.recent) {
      const when = isObject(r) ? isoOrNull(r["at"]) : null;
      const hasOuting = isObject(r) && r["outingId"] !== undefined;
      const hasEvent = isObject(r) && r["eventId"] !== undefined;
      if (!isObject(r) || when === null || hasOuting === hasEvent) {
        invalid.recent++;
        continue;
      }
      if (hasOuting) {
        if (usableOuting("recent", r["outingId"]) === null) continue;
      } else if (!isId(r["eventId"])) {
        invalid.recent++;
        continue;
      } else if (!liveEvent(r["eventId"])) {
        unknown.recent++;
        continue;
      }
      addInteraction.run(
        userId, scratch, hasOuting ? (r["outingId"] as number) : null, hasEvent ? (r["eventId"] as number) : null,
        when > at ? at : when,
      );
      imported.recent++;
    }

    // ---------------------------------------------------------------- merge
    mergeInto(db, scratch, target, userId);
    // Takes along only what folded into a duplicate; every visit has moved (RESTRICT says so).
    db.prepare("DELETE FROM household WHERE id = ?").run(scratch);

    // The same totals as one entry at a time (limits.ts): an import must not be the way round them.
    if (recordedRows(db, "visit", userId) > MAX_VISITS || recordedRows(db, "collection", userId) > MAX_LISTS + 1 ||
        listItemRows(db, target) > MAX_LIST_ITEMS || recordedRows(db, "guest_import", userId) >= MAX_GUEST_IMPORTS) {
      throw new GuestImportError("too_large", "the account would hold more than one account may");
    }

    // ---------------------------------------------------------------- roster
    const rosterHas = db.prepare("SELECT 1 FROM person WHERE household_id = ? AND lower(unseal(name)) = lower(?) AND role = ?");
    for (const p of rows.people) {
      if (!isObject(p)) {
        invalid.people++;
        continue;
      }
      const input: Record<string, unknown> = {};
      for (const key of ["name", "role", "bornYear", "guest", "likes", "note"]) {
        if (p[key] !== undefined) input[key] = p[key];
      }
      if (typeof input["name"] === "string" && typeof input["role"] === "string" &&
          rosterHas.get(target, input["name"].trim(), input["role"]) !== undefined) {
        duplicatePeople++;
        continue;
      }
      try {
        createPerson(db, userId, input);
        imported.people++;
      } catch (err) {
        if (!(err instanceof PersonError)) throw err;
        invalid.people++;
      }
    }

    const result: ImportResult = {
      importId,
      householdId: target,
      imported,
      skipped: { unknown, invalid, expiredSnoozes, duplicateVisits, duplicatePeople },
    };
    db.prepare("INSERT INTO guest_import (import_id, user_id, household_id, at, result_json) VALUES (?, ?, ?, ?, ?)")
      .run(importId, userId, target, at, JSON.stringify({ ...result, list_ids: listIds } satisfies StoredResult));
    return result;
  });
}
