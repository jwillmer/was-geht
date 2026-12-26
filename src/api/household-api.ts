import type { Db } from "../db/index.ts";
import {
  HouseholdError,
  cancelInvite,
  createAssistKey,
  createInvite,
  householdOf,
  join,
  leave,
  listAssistKeys,
  listInvites,
  members,
  previewJoin,
  removeMember,
  revokeAssistKey,
  type HouseholdErrorReason,
} from "../core/household.ts";
import type { pairingFailureLimit } from "./devices.ts";

/**
 * The household routes' answers (`/api/household/...`), as plain functions over the database.
 *
 * `app.ts` matches the paths, refuses everybody but a signed-in person, and reads the body;
 * these turn that into a status and a body. Nothing here logs, and no answer carries an e-mail,
 * a code hash or a key hash: names are first names (`core/household.ts`), and a code or a key
 * is in exactly one answer, the one that made it.
 */

export type Answer = { status: number; body?: unknown; retryAfterSeconds?: number };
export type CodeLimit = ReturnType<typeof pairingFailureLimit>;

const STATUS: Record<HouseholdErrorReason, number> = {
  code: 404,
  already_member: 409,
  not_alone: 409,
  invite_limit: 409,
  key_limit: 409,
  sole_member: 409,
  not_owner: 403,
  self: 409,
  not_member: 404,
  name: 400,
};

/** A `HouseholdError` as its answer; anything else is a real failure and goes on up. */
function refused(err: unknown): Answer {
  if (!(err instanceof HouseholdError)) throw err;
  return { status: STATUS[err.reason], body: { error: err.message, reason: err.reason } };
}

const iso = (now: number): string => new Date(now).toISOString();
const tooMany = (retryAfterSeconds: number): Answer => ({
  status: 429,
  body: { error: "Zu viele Versuche. Bitte später noch einmal.", reason: "rate", retryAfterSeconds },
  retryAfterSeconds,
});

/** `GET /api/household`: who is in it, the open invites, the assistant's keys. */
export function householdView(db: Db, userId: number, now: number): Answer {
  const id = householdOf(db, userId);
  const { name } = db.prepare("SELECT unseal(name) AS name FROM household WHERE id = ?").get(id) as { name: string };
  const people = members(db, id);
  return {
    status: 200,
    body: {
      id,
      name,
      role: people.find((m) => m.userId === userId)?.role ?? "member",
      members: people.map((m) => ({ ...m, me: m.userId === userId })),
      invites: listInvites(db, userId, iso(now)),
      assistKeys: listAssistKeys(db, userId),
    },
  };
}

/** `POST /api/household/invites`: a new code, shown here once, and the link that carries it. */
export function inviteCreate(db: Db, userId: number, now: number, appOrigin: string): Answer {
  try {
    const { code, expiresAt } = createInvite(db, userId, iso(now));
    // The code rides in the FRAGMENT: it never reaches a server log, a proxy or a Referer.
    return { status: 201, body: { code, link: `${appOrigin.replace(/\/+$/, "")}/haushalt#code=${code}`, expiresAt } };
  } catch (err) {
    return refused(err);
  }
}

export function inviteCancel(db: Db, userId: number, inviteId: number): Answer {
  return cancelInvite(db, userId, inviteId)
    ? { status: 204 }
    : { status: 404, body: { error: "Diese Einladung gibt es nicht (mehr).", reason: "not_found" } };
}

/**
 * Preview and join share the failure limit of device pairing (`pairingFailureLimit`, its own
 * instance): a caller who is waiting is refused before the code is even read, and only a wrong
 * code counts, so "already a member" or a missing confirmation is never mistaken for guessing.
 */
function withCodeLimit(limit: CodeLimit, caller: string, now: number, attempt: () => Answer): Answer {
  const waiting = limit.waitFor(caller, now);
  if (waiting > 0) return tooMany(waiting);
  try {
    return attempt();
  } catch (err) {
    const answer = refused(err);
    if (err instanceof HouseholdError && err.reason === "code") {
      const retryAfterSeconds = limit.fail(caller, now);
      if (retryAfterSeconds > 0) return tooMany(retryAfterSeconds);
    }
    return answer;
  }
}

/** `POST /api/household/invite/preview {code}`: what joining would mean. Does not use the code up. */
export function invitePreview(
  db: Db,
  limit: CodeLimit,
  caller: string,
  userId: number,
  body: Record<string, unknown>,
  now: number,
): Answer {
  return withCodeLimit(limit, caller, now, () => ({ status: 200, body: previewJoin(db, userId, body["code"], iso(now)) }));
}

/** `POST /api/household/join {code, confirm: true}`: uses the code up and moves the caller in. */
export function householdJoin(
  db: Db,
  limit: CodeLimit,
  caller: string,
  userId: number,
  body: Record<string, unknown>,
  now: number,
): Answer {
  if (body["confirm"] !== true) {
    return { status: 400, body: { error: "Bitte den Beitritt ausdrücklich bestätigen.", reason: "confirm" } };
  }
  return withCodeLimit(limit, caller, now, () => ({
    status: 200,
    body: { householdId: join(db, userId, body["code"], iso(now)) },
  }));
}

export function householdLeave(db: Db, userId: number, now: number): Answer {
  try {
    return { status: 200, body: { householdId: leave(db, userId, iso(now)) } };
  } catch (err) {
    return refused(err);
  }
}

export function memberRemove(db: Db, userId: number, memberId: number, now: number): Answer {
  try {
    removeMember(db, userId, memberId, iso(now));
    return { status: 204 };
  } catch (err) {
    return refused(err);
  }
}

/** `POST /api/household/assist-keys {name}`: the key is in this answer and nowhere else, ever. */
export function assistKeyCreate(db: Db, userId: number, body: Record<string, unknown>, now: number): Answer {
  try {
    return { status: 201, body: createAssistKey(db, userId, body["name"], iso(now)) };
  } catch (err) {
    return refused(err);
  }
}

export function assistKeyRevoke(db: Db, userId: number, keyId: number, now: number): Answer {
  return revokeAssistKey(db, userId, keyId, iso(now))
    ? { status: 204 }
    : { status: 404, body: { error: "Diesen Schlüssel gibt es nicht (mehr).", reason: "not_found" } };
}
