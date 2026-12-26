import { randomBytes } from "node:crypto";
import { canonicalCode, newCode, sha256hex, shown } from "../api/codes.ts";
import type { Db } from "../db/index.ts";
import { tx } from "../db/index.ts";

/**
 * Households (migration 0028): the accounts that share visits, lists, snoozes, bookmarks,
 * answers, discards, the roster and the interaction log.
 *
 * Every account is in exactly one. A new account starts as the owner of a household of one, so
 * until somebody joins another, sharing changes nothing for it.
 */

/** The household `userId` belongs to. Throws, naming the account, when it has none. */
export function householdOf(db: Db, userId: number): number {
  const row = db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").get(userId) as
    | { household_id: number }
    | undefined;
  if (row === undefined) throw new Error(`account ${userId} has no household (household_member)`);
  return row.household_id;
}

/**
 * Make `userId` the owner of a new household of one, named by their first name only ("Haushalt"
 * without one, as migration 0028 names them): the name is shown to whoever gets an invite.
 * Idempotent: an account that already has a household keeps it, and its id is returned.
 */
export function createHouseholdOfOne(db: Db, userId: number, name: string | null, now: string): number {
  return tx(db, () => {
    const existing = db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").get(userId) as
      | { household_id: number }
      | undefined;
    if (existing !== undefined) return existing.household_id;
    const label = firstName(name) ?? "Haushalt";
    const id = Number(
      db.prepare("INSERT INTO household (name, created_at, created_by) VALUES (seal(?), ?, ?)")
        .run(label, now, userId).lastInsertRowid,
    );
    db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
      .run(userId, id, now);
    return id;
  });
}

/**
 * SQL for "the household of the account bound at `?`", for an INSERT's VALUES list.
 *
 * Writes carry the writer's household this way rather than as a second argument, so a caller
 * cannot pass a household that is not the writer's. An account with no household yields NULL,
 * which the 0028 triggers refuse with a message naming the table.
 */
export const HOUSEHOLD_OF = "(SELECT household_id FROM household_member WHERE user_id = ?)";

// ---------------------------------------------------------------- members, invites, joining

/**
 * Joining, leaving and the assistant's keys, as plain functions over the database.
 *
 * The rules, and why:
 * - An invite code is shown once and stored as sha256 only (`api/codes.ts`), like a device's
 *   pairing code. It is valid 24 hours and single use: `join` consumes it with ONE UPDATE that
 *   matches and marks it in the same statement, so two people racing one code cannot both win.
 * - Unknown, expired and used codes are refused with the same reason, so a guesser learns
 *   nothing from which one it was.
 * - Only somebody alone in their household may join another: merging two households of several
 *   people is a decision nobody asked for. They leave first.
 * - Nothing here logs, and no thrown message carries a code, a key or a hash.
 */

export const INVITE_MS = 24 * 3_600_000;
export const MAX_OPEN_INVITES = 3;
/** Live assistant keys per household. Each key has its own write window, so this bounds the total. */
export const MAX_ASSIST_KEYS = 10;
export const MAX_KEY_NAME_LENGTH = 40;
/** Like a device's `last_seen_at`: a write per assistant request is not worth it. */
const KEY_TOUCH_MS = 5 * 60_000;

export type HouseholdErrorReason =
  | "code"
  | "already_member"
  | "not_alone"
  | "invite_limit"
  | "key_limit"
  | "sole_member"
  | "not_owner"
  | "self"
  | "not_member"
  | "name";

/** A refusal the caller turns into a 4xx. The message is safe to show and to log. */
export class HouseholdError extends Error {
  reason: HouseholdErrorReason;
  constructor(reason: HouseholdErrorReason, message: string) {
    super(message);
    this.name = "HouseholdError";
    this.reason = reason;
  }
}

export type Member = { userId: number; name: string | null; role: "owner" | "member"; joinedAt: string };

/** What the joiner's household holds, which `join` brings along (duplicates then fold). */
export type Brings = {
  visits: number;
  lists: number;
  listItems: number;
  snoozes: number;
  bookmarks: number;
  roster: number;
  discards: number;
  answers: number;
};

export type JoinPreview = {
  householdName: string;
  /** The owner's first name: the screens title the household "Haushalt von <owner>". */
  owner: string | null;
  members: string[];
  inviter: string | null;
  brings: Brings;
};

/** Every timestamp this module writes or compares, in one shape, so text order is time order. */
const iso = (at: string): string => new Date(at).toISOString();

/** A display name's first word: what other members see. Never the e-mail. */
const firstName = (displayName: string | null): string | null => displayName?.trim().split(/\s+/)[0] || null;

/** The members of `householdId`, the owner first and then by joining date, with first names only. */
export function members(db: Db, householdId: number): Member[] {
  const rows = db
    .prepare(
      `SELECT m.user_id, unseal(u.display_name) AS display_name, m.role, m.joined_at
         FROM household_member m JOIN app_user u ON u.id = m.user_id
        WHERE m.household_id = ? ORDER BY m.role = 'owner' DESC, m.joined_at, m.user_id`,
    )
    .all(householdId) as Array<{ user_id: number; display_name: string | null; role: Member["role"]; joined_at: string }>;
  return rows.map((r) => ({ userId: r.user_id, name: firstName(r.display_name), role: r.role, joinedAt: r.joined_at }));
}

/** How many accounts share `householdId`; `/auth/me` hands it to the screens for the marks. */
export const memberCount = (db: Db, householdId: number): number =>
  (db.prepare("SELECT count(*) AS n FROM household_member WHERE household_id = ?").get(householdId) as { n: number }).n;

/** A new invite to the caller's household. The code is returned here and never again. */
export function createInvite(db: Db, userId: number, now: string): { code: string; expiresAt: string } {
  const at = iso(now);
  return tx(db, () => {
    const household = householdOf(db, userId);
    const open = (
      db.prepare("SELECT count(*) AS n FROM household_invite WHERE household_id = ? AND used_at IS NULL AND expires_at > ?")
        .get(household, at) as { n: number }
    ).n;
    if (open >= MAX_OPEN_INVITES) {
      throw new HouseholdError(
        "invite_limit",
        `Es gibt schon ${MAX_OPEN_INVITES} offene Einladungen. Bitte erst eine zurückziehen.`,
      );
    }
    const code = newCode();
    const expiresAt = new Date(Date.parse(at) + INVITE_MS).toISOString();
    db.prepare(
      `INSERT INTO household_invite (household_id, code_hash, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(household, sha256hex(code), userId, at, expiresAt);
    return { code: shown(code), expiresAt };
  });
}

export type InviteSummary = { id: number; createdBy: string | null; createdAt: string; expiresAt: string };

/** The caller's household's open invites. Never the code: only its hash exists. */
export function listInvites(db: Db, userId: number, now: string): InviteSummary[] {
  const rows = db
    .prepare(
      `SELECT i.id, unseal(u.display_name) AS display_name, i.created_at, i.expires_at
         FROM household_invite i LEFT JOIN app_user u ON u.id = i.created_by
        WHERE i.household_id = ? AND i.used_at IS NULL AND i.expires_at > ?
        ORDER BY i.created_at, i.id`,
    )
    .all(householdOf(db, userId), iso(now)) as Array<{ id: number; display_name: string | null; created_at: string; expires_at: string }>;
  return rows.map((r) => ({ id: r.id, createdBy: firstName(r.display_name), createdAt: r.created_at, expiresAt: r.expires_at }));
}

/** Withdraw an unused invite of the caller's household. False when there is no such invite. */
export function cancelInvite(db: Db, userId: number, inviteId: number): boolean {
  const { changes } = db
    .prepare("DELETE FROM household_invite WHERE id = ? AND household_id = ? AND used_at IS NULL")
    .run(inviteId, householdOf(db, userId));
  return Number(changes) === 1;
}

const CODE_REFUSED = "Der Code ist unbekannt, abgelaufen oder schon benutzt.";

/** The open invite `code` names, or the one refusal for every way it can be wrong. */
function openInvite(db: Db, code: unknown, at: string): { household_id: number; created_by: number | null } {
  const canonical = canonicalCode(code);
  const row = canonical === null
    ? undefined
    : (db
        .prepare("SELECT household_id, created_by FROM household_invite WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?")
        .get(sha256hex(canonical), at) as { household_id: number; created_by: number | null } | undefined);
  if (row === undefined) throw new HouseholdError("code", CODE_REFUSED);
  return row;
}

/** Refuse a join that is not allowed whatever the code: already there, or not alone. */
function checkJoiner(db: Db, from: number, to: number): void {
  if (from === to) throw new HouseholdError("already_member", "Du bist schon in diesem Haushalt.");
  if (memberCount(db, from) > 1) {
    throw new HouseholdError("not_alone", "Du teilst schon einen Haushalt. Bitte erst austreten.");
  }
}

const countIn = (db: Db, sql: string, householdId: number): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(householdId) as { n: number }).n;

function brings(db: Db, from: number): Brings {
  return {
    visits: countIn(db, "visit WHERE household_id = ?", from),
    lists: countIn(db, "collection WHERE household_id = ? AND kind = 'list'", from),
    listItems: countIn(db, "collection_item ci JOIN collection c ON c.id = ci.collection_id WHERE c.household_id = ?", from),
    snoozes: countIn(db, "snooze WHERE household_id = ?", from),
    bookmarks: countIn(db, "event_bookmark WHERE household_id = ?", from),
    roster: countIn(db, "person WHERE household_id = ?", from),
    discards: countIn(db, "exclusion WHERE household_id = ?", from),
    answers: countIn(db, "user_outing_facts WHERE household_id = ?", from),
  };
}

/**
 * What joining with `code` would mean, without using the code up: the household, its members'
 * first names, who invited, and what the joiner brings along.
 */
export function previewJoin(db: Db, userId: number, code: unknown, now: string): JoinPreview {
  const invite = openInvite(db, code, iso(now));
  const from = householdOf(db, userId);
  checkJoiner(db, from, invite.household_id);
  const { name } = db.prepare("SELECT unseal(name) AS name FROM household WHERE id = ?").get(invite.household_id) as { name: string };
  const inviter = invite.created_by === null
    ? null
    : firstName((db.prepare("SELECT unseal(display_name) AS display_name FROM app_user WHERE id = ?").get(invite.created_by) as { display_name: string | null } | undefined)?.display_name ?? null);
  const people = members(db, invite.household_id);
  return {
    householdName: name,
    owner: people.find((m) => m.role === "owner")?.name ?? null,
    members: people.map((m) => m.name ?? "?"),
    inviter,
    brings: brings(db, from),
  };
}

/**
 * Join the household `code` invites to, bringing everything along. One transaction: the code is
 * used, the joiner's household merged in and then deleted. Returns the household joined.
 */
export function join(db: Db, userId: number, code: unknown, now: string): number {
  const at = iso(now);
  return tx(db, () => {
    const invite = openInvite(db, code, at);
    const from = householdOf(db, userId);
    checkJoiner(db, from, invite.household_id);
    const canonical = canonicalCode(code) as string;
    const used = db
      .prepare(
        `UPDATE household_invite SET used_at = ?, used_by = ?
          WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
          RETURNING household_id`,
      )
      .get(at, userId, sha256hex(canonical), at) as { household_id: number } | undefined;
    if (used === undefined) throw new HouseholdError("code", CODE_REFUSED);
    const to = used.household_id;
    mergeInto(db, from, to, userId);
    db.prepare("UPDATE household_member SET household_id = ?, role = 'member', joined_at = ? WHERE user_id = ?")
      .run(to, at, userId);
    // Cascades the old household's invites and assistant keys, and nothing else: it is empty.
    db.prepare("DELETE FROM household WHERE id = ?").run(from);
    return to;
  });
}

/** A household's favourites list as the app finds it (`favouritesCollection` in outings.ts). */
function favouritesOf(db: Db, householdId: number): number | null {
  const row = db
    .prepare(
      `SELECT id FROM collection WHERE household_id = ? AND (kind = 'favourites' OR unseal(name) = 'Favoriten')
        ORDER BY kind = 'favourites' DESC, id LIMIT 1`,
    )
    .get(householdId) as { id: number } | undefined;
  return row?.id ?? null;
}

/** The slug rule of `createCollection` in outings.ts. */
export const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function freeSlug(db: Db, householdId: number, base: string): string {
  const taken = db.prepare("SELECT 1 FROM collection WHERE household_id = ? AND slug = seal_same(?)");
  let slug = base || "liste";
  for (let i = 2; taken.get(householdId, slug) !== undefined; i++) slug = `${base || "liste"}-${i}`;
  return slug;
}

/**
 * Move everything household `from` holds into `to`, by the rules of the plan: visits and
 * interactions all; favourites into the target's list; other lists whole, renamed
 * "<name> (<joiner>)" on a slug clash; the later snooze and the newer answer win; bookmarks and
 * discards fold; roster entries are appended unless the same name and role is already there.
 *
 * `user_id` ("recorded by") is never changed. What does not move (a folded duplicate) is left in
 * `from` for its deletion to take along. Call inside a transaction.
 */
export function mergeInto(db: Db, from: number, to: number, joinerId: number): void {
  db.prepare("UPDATE visit SET household_id = ? WHERE household_id = ?").run(to, from);
  db.prepare("UPDATE deleted_visit SET household_id = ? WHERE household_id = ?").run(to, from);
  db.prepare("UPDATE interaction SET household_id = ? WHERE household_id = ?").run(to, from);

  const theirFav = favouritesOf(db, to);
  const myFav = favouritesOf(db, from);
  if (myFav !== null && theirFav !== null) {
    db.prepare("UPDATE OR IGNORE collection_item SET collection_id = ? WHERE collection_id = ?").run(theirFav, myFav);
    db.prepare("DELETE FROM collection WHERE id = ?").run(myFav);
  }

  const joiner = firstName(
    (db.prepare("SELECT unseal(display_name) AS display_name FROM app_user WHERE id = ?").get(joinerId) as { display_name: string | null } | undefined)
      ?.display_name ?? null,
  );
  const lists = db.prepare("SELECT id, unseal(name) AS name, unseal(slug) AS slug FROM collection WHERE household_id = ? ORDER BY id").all(from) as Array<{
    id: number;
    name: string;
    slug: string;
  }>;
  const clash = db.prepare("SELECT 1 FROM collection WHERE household_id = ? AND slug = seal_same(?)");
  for (const l of lists) {
    let { name, slug } = l;
    if (clash.get(to, slug) !== undefined) {
      name = joiner === null ? name : `${l.name} (${joiner})`;
      slug = freeSlug(db, to, slugOf(name));
    }
    db.prepare("UPDATE collection SET household_id = ?, name = seal(?), slug = seal_same(?) WHERE id = ?").run(to, name, slug, l.id);
  }

  // `reason` is copied sealed, as it is.
  // `WHERE true`: SQLite's upsert after INSERT ... SELECT needs it to parse.
  db.prepare(
    `INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at, via)
     SELECT user_id, ?, outing_id, until, reason, created_at, via FROM snooze WHERE household_id = ? AND true
     ON CONFLICT (household_id, outing_id) DO UPDATE SET
       user_id = excluded.user_id, until = excluded.until, reason = excluded.reason,
       created_at = excluded.created_at, via = excluded.via
     WHERE excluded.until > snooze.until`,
  ).run(to, from);
  db.prepare("DELETE FROM snooze WHERE household_id = ?").run(from);

  db.prepare(
    `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at)
     SELECT user_id, ?, outing_id, field, value, answered_at FROM user_outing_facts WHERE household_id = ? AND true
     ON CONFLICT (household_id, outing_id, field) DO UPDATE SET
       user_id = excluded.user_id, value = excluded.value, answered_at = excluded.answered_at
     WHERE excluded.answered_at > user_outing_facts.answered_at`,
  ).run(to, from);
  db.prepare("DELETE FROM user_outing_facts WHERE household_id = ?").run(from);

  db.prepare("UPDATE OR IGNORE event_bookmark SET household_id = ? WHERE household_id = ?").run(to, from);
  db.prepare("UPDATE OR IGNORE exclusion SET household_id = ? WHERE household_id = ?").run(to, from);

  const { last } = db.prepare("SELECT COALESCE(max(sort_order), -1) AS last FROM person WHERE household_id = ?").get(to) as {
    last: number;
  };
  db.prepare(
    `UPDATE person SET household_id = ?, sort_order = sort_order + ?
      WHERE household_id = ?
        AND NOT EXISTS (SELECT 1 FROM person p WHERE p.household_id = ? AND lower(unseal(p.name)) = lower(unseal(person.name))
                                                AND p.role = person.role)`,
  ).run(to, last + 1, from, to);
}

// ---------------------------------------------------------------- leaving

/**
 * Leave the household for a new, empty one of one. The leaver takes nothing: what they recorded
 * stays, still attributed to them. Their assistant keys and open invites go; their devices
 * follow them (a device belongs to a person). If they were the owner, the longest-standing
 * remaining member takes over. Returns the leaver's new household.
 */
export function leave(db: Db, userId: number, now: string): number {
  const at = iso(now);
  return tx(db, () => {
    const household = householdOf(db, userId);
    if (memberCount(db, household) === 1) {
      throw new HouseholdError("sole_member", "Du bist allein in diesem Haushalt und kannst nicht austreten.");
    }
    const { role } = db.prepare("SELECT role FROM household_member WHERE user_id = ?").get(userId) as { role: Member["role"] };
    db.prepare("UPDATE assist_key SET revoked_at = ? WHERE created_by = ? AND household_id = ? AND revoked_at IS NULL")
      .run(at, userId, household);
    db.prepare("DELETE FROM household_invite WHERE created_by = ? AND household_id = ? AND used_at IS NULL").run(userId, household);
    db.prepare("DELETE FROM household_member WHERE user_id = ?").run(userId);
    if (role === "owner") {
      db.prepare(
        `UPDATE household_member SET role = 'owner'
          WHERE user_id = (SELECT user_id FROM household_member WHERE household_id = ?
                            ORDER BY joined_at, user_id LIMIT 1)`,
      ).run(household);
    }
    const { display_name } = db.prepare("SELECT unseal(display_name) AS display_name FROM app_user WHERE id = ?").get(userId) as { display_name: string | null };
    return createHouseholdOfOne(db, userId, display_name, at);
  });
}

/** The owner removes another member: the same as that member leaving. */
export function removeMember(db: Db, ownerId: number, memberId: number, now: string): number {
  return tx(db, () => {
    if (ownerId === memberId) throw new HouseholdError("self", "Zum Austreten bitte „Austreten“ verwenden.");
    const owner = db.prepare("SELECT household_id, role FROM household_member WHERE user_id = ?").get(ownerId) as
      | { household_id: number; role: Member["role"] }
      | undefined;
    if (owner?.role !== "owner") throw new HouseholdError("not_owner", "Nur der Haushalts-Eigentümer kann Mitglieder entfernen.");
    const member = db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").get(memberId) as
      | { household_id: number }
      | undefined;
    if (member?.household_id !== owner.household_id) {
      throw new HouseholdError("not_member", "Diese Person ist nicht in deinem Haushalt.");
    }
    return leave(db, memberId, now);
  });
}

// ---------------------------------------------------------------- assistant keys

export type AssistKeySummary = {
  id: number;
  name: string;
  createdBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
};

/** A new key for the voice assistant, acting as `userId` in their household. Shown once. */
export function createAssistKey(db: Db, userId: number, name: unknown, now: string): { id: number; key: string } {
  const label = typeof name === "string" ? name.trim() : "";
  const length = [...label].length;
  if (length < 1 || length > MAX_KEY_NAME_LENGTH || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(label)) {
    throw new HouseholdError("name", `Der Name muss 1 bis ${MAX_KEY_NAME_LENGTH} Zeichen lang sein.`);
  }
  const household = householdOf(db, userId);
  const { n } = db
    .prepare("SELECT count(*) AS n FROM assist_key WHERE household_id = ? AND revoked_at IS NULL")
    .get(household) as { n: number };
  if (n >= MAX_ASSIST_KEYS) {
    throw new HouseholdError(
      "key_limit",
      `Es gibt schon ${MAX_ASSIST_KEYS} Schlüssel. Bitte erst einen widerrufen.`,
    );
  }
  const key = randomBytes(32).toString("base64url");
  const at = iso(now);
  const id = Number(
    db.prepare(
      // `last_used_at` stays NULL until the first use: the list says "noch nie benutzt".
      `INSERT INTO assist_key (household_id, created_by, name, key_hash, created_at, last_used_at)
       VALUES (?, ?, seal(?), ?, ?, NULL)`,
    ).run(household, userId, label, sha256hex(key), at).lastInsertRowid,
  );
  return { id, key };
}

/** The caller's household's live keys. Never the key: only its hash exists. */
export function listAssistKeys(db: Db, userId: number): AssistKeySummary[] {
  const rows = db
    .prepare(
      `SELECT k.id, unseal(k.name) AS name, unseal(u.display_name) AS display_name, k.created_at, k.last_used_at
         FROM assist_key k JOIN app_user u ON u.id = k.created_by
        WHERE k.household_id = ? AND k.revoked_at IS NULL ORDER BY k.created_at, k.id`,
    )
    .all(householdOf(db, userId)) as Array<{
    id: number;
    name: string;
    display_name: string | null;
    created_at: string;
    last_used_at: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdBy: firstName(r.display_name),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

/** Revoke a key of the caller's household (any member may). False when there is no such key. */
export function revokeAssistKey(db: Db, userId: number, keyId: number, now: string): boolean {
  const { changes } = db
    .prepare("UPDATE assist_key SET revoked_at = ? WHERE id = ? AND household_id = ? AND revoked_at IS NULL")
    .run(iso(now), keyId, householdOf(db, userId));
  return Number(changes) === 1;
}

/**
 * Who a presented assistant key acts as, or null for an unknown or revoked key, or one whose
 * creator is no longer in its household. Marks it used, at most every few minutes.
 */
export function assistScope(db: Db, key: unknown, now: string): { userId: number; householdId: number } | null {
  if (typeof key !== "string" || key.length < 16 || key.length > 128) return null;
  const at = iso(now);
  const row = db
    .prepare(
      `SELECT k.id, k.created_by, k.household_id, k.last_used_at
         FROM assist_key k JOIN household_member m ON m.user_id = k.created_by AND m.household_id = k.household_id
        WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
    )
    .get(sha256hex(key)) as { id: number; created_by: number; household_id: number; last_used_at: string | null } | undefined;
  if (row === undefined) return null;
  if (row.last_used_at === null || Date.parse(at) - Date.parse(row.last_used_at) >= KEY_TOUCH_MS) {
    db.prepare("UPDATE assist_key SET last_used_at = ? WHERE id = ?").run(at, row.id);
  }
  return { userId: row.created_by, householdId: row.household_id };
}

// ---------------------------------------------------------------- one-off activation

/**
 * Move `fromUserId`'s visits and favourites into `toUserId`'s household, recorded as
 * `toUserId`, without changing anybody's membership (first activation, plan section 7: the
 * sentinel's rows go to the owner). Only rows in `fromUserId`'s CURRENT household move: a visit
 * they recorded in a household they have since left is that household's. A favourite or a visit
 * `toUserId` already has stays where it was. Returns how many moved.
 *
 * ONLY for the one-off activation script (`db/household-activate.ts`). It re-attributes rows,
 * which no route of the app may ever do.
 */
export function adoptRows(db: Db, fromUserId: number, toUserId: number, now: string): { visits: number; favourites: number } {
  return tx(db, () => {
    const to = householdOf(db, toUserId);
    const from = householdOf(db, fromUserId);
    const visits = Number(
      db.prepare(`UPDATE OR IGNORE visit SET household_id = ?, user_id = ? WHERE user_id = ? AND household_id = ?`)
        .run(to, toUserId, fromUserId, from).changes,
    );
    const fromFav = favouritesOf(db, from);
    if (fromFav === null) return { visits, favourites: 0 };
    let toFav = favouritesOf(db, to);
    if (toFav === null) {
      toFav = Number(
        db.prepare(
          `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at)
           VALUES (?, ?, seal('Favoriten'), seal_same(?), 'favourites', ?)`,
        ).run(toUserId, to, freeSlug(db, to, "favoriten"), iso(now)).lastInsertRowid,
      );
    }
    const favourites = Number(
      db.prepare("UPDATE OR IGNORE collection_item SET collection_id = ? WHERE collection_id = ?").run(toFav, fromFav).changes,
    );
    return { visits, favourites };
  });
}

// ---------------------------------------------------------------- deleting an account

export type DeletedAccount = {
  /** Shared rows that stay with the households they are in, by table. */
  stays: Record<string, number>;
  /** Rows that go with the account, by table; in a household it was alone in, everybody's. */
  goes: Record<string, number>;
  /** Of `goes`, what former members recorded, who left it to this household. */
  goesOfOthers: number;
  /** Accounts left in the household, 0 when it went too. */
  membersLeft: number;
  /** Uploaded pictures nobody has reviewed: `photo_submission.file_stem`, whose files the caller deletes. */
  pendingPhotos: string[];
};

/** What an account records for its whole household. */
const SHARED_TABLES = ["visit", "collection", "person", "snooze", "event_bookmark", "user_outing_facts", "exclusion"] as const;
/** What is only about the account itself. */
const OWN_TABLES = ["interaction", "push_subscription", "device", "session", "photo_submission"] as const;

/**
 * Delete the account `userId` and everything only it had.
 *
 * What it recorded in a household that has other people in it stays with them: the family's visits
 * and lists are theirs too. That includes a household it has left, where its rows would otherwise
 * go down with `app_user`. Those rows need somebody as "recorded by", and get the household's
 * owner. A household it was alone in goes with everything in it. An approved photo stays, under
 * the name it was published with, as its licence says.
 *
 * ONLY for the script behind a deletion request (`db/account-delete.ts`). Call it in a transaction.
 */
export function deleteAccount(db: Db, userId: number, now: string): DeletedAccount {
  const household = householdOf(db, userId);
  const alone = memberCount(db, household) === 1;
  // Leaves for a household of one, which hands over the owner's role and withdraws its codes.
  const own = alone ? household : leave(db, userId, now);

  const count = (sql: string, ...args: number[]): number =>
    (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...args) as { n: number }).n;
  const stays: Record<string, number> = {};
  const goes: Record<string, number> = {};
  let goesOfOthers = 0;
  for (const table of SHARED_TABLES) {
    stays[table] = count(`${table} WHERE user_id = ? AND household_id <> ?`, userId, own);
    goes[table] = count(`${table} WHERE household_id = ?`, own);
    goesOfOthers += count(`${table} WHERE household_id = ? AND user_id <> ?`, own, userId);
  }
  for (const table of OWN_TABLES) {
    goes[table] = count(`${table} WHERE user_id = ?`, userId);
  }

  // The device goes, and its number may be given to somebody else's later.
  db.prepare("UPDATE collection_item SET via = NULL WHERE added_by = ? AND via LIKE 'device:%'").run(userId);
  // The phone's own mark for an entry is unique per recorder, and has done its work. By the
  // assistant's (`assist:…`) the household finds a spoken visit again, whoever recorded it.
  db.prepare(
    `UPDATE visit SET client_ref = NULL
      WHERE user_id = ? AND household_id <> ?
        AND (client_ref NOT LIKE 'assist:%'
             OR EXISTS (SELECT 1 FROM visit v WHERE v.household_id = visit.household_id
                                                AND v.client_ref = visit.client_ref AND v.id <> visit.id))`,
  ).run(userId, own);
  for (const table of SHARED_TABLES) {
    const via = table === "visit" || table === "snooze" || table === "event_bookmark"
      ? ", via = CASE WHEN via LIKE 'device:%' THEN NULL ELSE via END"
      : "";
    db.prepare(
      `UPDATE ${table}
          SET user_id = (SELECT m.user_id FROM household_member m
                          WHERE m.household_id = ${table}.household_id
                          ORDER BY m.role = 'owner' DESC, m.joined_at, m.user_id LIMIT 1)${via}
        WHERE user_id = ? AND household_id <> ?`,
    ).run(userId, own);
  }

  // A household is named after whoever made it.
  const named = db.prepare("SELECT id FROM household WHERE created_by = ? AND id <> ?").all(userId, own) as Array<{ id: number }>;
  for (const { id } of named) {
    db.prepare("UPDATE household SET name = seal(?), created_by = NULL WHERE id = ?").run(members(db, id)[0]?.name ?? "Haushalt", id);
  }

  const pendingPhotos = (
    db.prepare("SELECT file_stem FROM photo_submission WHERE user_id = ? AND file_stem IS NOT NULL").all(userId) as Array<{
      file_stem: string;
    }>
  ).map((r) => r.file_stem);

  // A visit refuses to go down with its household (RESTRICT), so it goes first.
  db.prepare("DELETE FROM visit WHERE household_id = ?").run(own);
  db.prepare("DELETE FROM household WHERE id = ?").run(own);
  db.prepare("DELETE FROM app_user WHERE id = ?").run(userId);
  return { stays, goes, goesOfOthers, membersLeft: alone ? 0 : memberCount(db, household), pendingPhotos };
}
