import { randomBytes } from "node:crypto";
import type { Db } from "../db/index.ts";
import { canonicalCode, newCode, sha256hex, shown } from "./codes.ts";

/**
 * Device accounts ("Geräte"): a wall tablet that browses the app as one user without a Google
 * sign-in.
 *
 * A signed-in user creates a device and gets a one-time PAIRING CODE; the tablet redeems it and
 * is handed a long random DEVICE TOKEN in the `wg_device` cookie. From then on `viewerFor` treats
 * that cookie as the user, with `kind: 'device'`, and `routes.ts` narrows what it may do.
 *
 * The rules, and why:
 * - Both secrets are stored as sha256 only, exactly as `session` stores its cookie: a stolen
 *   database file is neither a set of live tablets nor a set of codes that still redeem.
 * - A code is 10 Crockford base32 characters (50 bits), valid 15 minutes, and single use by
 *   construction: `redeem` is ONE UPDATE that clears the code in the same statement that matches
 *   it, so two tablets racing the same code cannot both win.
 * - Revocation is immediate: every request reads `revoked_at`. An idle device (no request for
 *   180 days) stops working, as a phone's session would.
 * - Nothing here logs, and no thrown message carries a code or a token: the catch-all in
 *   `server.ts` prints `err.message`.
 */

export const DEVICE_COOKIE = "wg_device";
export const MAX_DEVICES = 10;
export const MAX_NAME_LENGTH = 40;
const PAIRING_MS = 15 * 60_000;
const IDLE_MS = 180 * 86_400_000;
/** Like a session's `last_seen_at`: precision inside a 180-day window is not worth a write per asset. */
const REFRESH_AFTER_MS = 5 * 60_000;
/** Longer than the idle expiry, so it is the row that decides, not the browser. Chrome caps at 400. */
const COOKIE_MAX_AGE_S = 400 * 86_400;

export type DeviceErrorReason = "name" | "limit";

/** A refusal the caller turns into a 400 / 409. The message is safe to show and to log. */
export class DeviceError extends Error {
  reason: DeviceErrorReason;
  constructor(reason: DeviceErrorReason, message: string) {
    super(message);
    this.name = "DeviceError";
    this.reason = reason;
  }
}

export type Pairing = { code: string; expiresAt: string };

export type DeviceSummary = {
  id: number;
  name: string;
  createdAt: string;
  pairedAt: string | null;
  lastSeenAt: string | null;
  /** Set while an unredeemed, unexpired code is waiting; null otherwise. */
  pairingExpiresAt: string | null;
};

/** What `viewerFor` needs to build a device viewer. */
export type DeviceIdentity = {
  userId: number;
  deviceId: number;
  deviceName: string;
  userName: string | null;
  /** The user's household and part in it (0028), read with the device on every request. */
  householdId: number;
  role: "owner" | "member";
  /** True when this request slid `last_seen_at` forward, so the caller re-issues the cookie. */
  renewed: boolean;
};

/** Trimmed, 1–40 characters, no control or line-separator characters; else a DeviceError. */
function validName(name: unknown): string {
  if (typeof name !== "string") throw new DeviceError("name", "Der Name fehlt.");
  const trimmed = name.trim();
  const length = [...trimmed].length;
  if (length < 1 || length > MAX_NAME_LENGTH) {
    throw new DeviceError("name", `Der Name muss 1 bis ${MAX_NAME_LENGTH} Zeichen lang sein.`);
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(trimmed)) {
    throw new DeviceError("name", "Der Name darf keine Steuerzeichen enthalten.");
  }
  return trimmed;
}

/**
 * A new device for `userId`, with its first pairing code. The code is returned once and never
 * stored; only its hash is.
 */
export function createDevice(
  db: Db,
  userId: number,
  name: unknown,
  now: Date = new Date(),
): { id: number; name: string } & Pairing {
  const clean = validName(name);
  const { n } = db
    .prepare("SELECT count(*) AS n FROM device WHERE user_id = ? AND revoked_at IS NULL")
    .get(userId) as { n: number };
  if (n >= MAX_DEVICES) {
    throw new DeviceError("limit", `Höchstens ${MAX_DEVICES} Geräte pro Konto.`);
  }
  const id = Number(
    db.prepare("INSERT INTO device (user_id, name, created_at) VALUES (?, seal(?), ?)")
      .run(userId, clean, now.toISOString()).lastInsertRowid,
  );
  const pairing = newPairing(db, userId, id, now);
  if (pairing === null) throw new Error(`device ${id} vanished while it was being created`);
  return { id, name: clean, ...pairing };
}

/**
 * A fresh code for one of `userId`'s own live devices, replacing any code still waiting. Null for
 * a device that is not theirs, does not exist, or is revoked — the caller answers 404 to all three.
 *
 * The device's current token stays valid until the new code is redeemed: "Neu koppeln" on a
 * tablet that still works must not log it out before the new pairing has happened.
 */
export function newPairing(db: Db, userId: number, deviceId: number, now: Date = new Date()): Pairing | null {
  const code = newCode();
  const expiresAt = new Date(now.getTime() + PAIRING_MS).toISOString();
  const { changes } = db
    .prepare(
      `UPDATE device SET pairing_hash = ?, pairing_expires_at = ?
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    )
    .run(sha256hex(code), expiresAt, deviceId, userId);
  return Number(changes) === 1 ? { code: shown(code), expiresAt } : null;
}

/**
 * Spend a code. Returns the new device token (for the cookie only) or null for a code that is
 * unknown, malformed, expired, already used, or belongs to a revoked device. The caller does not
 * learn which, and neither does whoever typed it.
 *
 * The single UPDATE is the whole guarantee: it matches the code and clears it at once, and it
 * replaces `token_hash`, so a re-paired device's previous cookie stops working here.
 */
export function redeem(
  db: Db,
  code: unknown,
  now: Date = new Date(),
): { deviceId: number; userId: number; token: string } | null {
  const canonical = canonicalCode(code);
  if (canonical === null) return null;
  const token = randomBytes(32).toString("base64url");
  const at = now.toISOString();
  const row = db
    .prepare(
      `UPDATE device
          SET pairing_hash = NULL, pairing_expires_at = NULL, token_hash = ?, paired_at = ?,
              last_seen_at = ?
        WHERE pairing_hash = ? AND pairing_expires_at > ? AND revoked_at IS NULL
       RETURNING id, user_id`,
    )
    .get(sha256hex(token), at, at, sha256hex(canonical), at) as { id: number; user_id: number } | undefined;
  return row === undefined ? null : { deviceId: row.id, userId: row.user_id, token };
}

/**
 * The device a `wg_device` cookie value belongs to, or null: unknown, revoked, or idle for more
 * than 180 days, or whose user `mayStillSignIn` refuses. An idle device's token is cleared, so it stays dead even if the clock is later
 * wound back; it can be paired again.
 */
export function deviceViewer(
  db: Db,
  cookieToken: string,
  now: Date = new Date(),
  mayStillSignIn: (email: string) => boolean = () => true,
): DeviceIdentity | null {
  const hash = sha256hex(cookieToken);
  const row = db
    .prepare(
      `SELECT d.id, d.user_id, unseal(d.name) AS name, d.paired_at, d.last_seen_at,
              unseal(u.display_name) AS display_name, unseal(u.email) AS email,
              m.household_id, m.role
         FROM device d JOIN app_user u ON u.id = d.user_id
         JOIN household_member m ON m.user_id = d.user_id
        WHERE d.token_hash = ? AND d.revoked_at IS NULL`,
    )
    .get(hash) as
    | { id: number; user_id: number; name: string; paired_at: string | null; last_seen_at: string | null;
        display_name: string | null; email: string; household_id: number; role: "owner" | "member" }
    | undefined;
  if (row === undefined) return null;
  // A device is its user's: once the user is off the allowed list, so is the tablet. The row
  // stays, but the tablet's browser drops its cookie on its next page load (the dead-cookie
  // redirect), so a tablet that was open meanwhile has to be paired again.
  if (!mayStillSignIn(row.email)) return null;

  const seen = row.last_seen_at ?? row.paired_at;
  if (seen === null || seen < new Date(now.getTime() - IDLE_MS).toISOString()) {
    db.prepare("UPDATE device SET token_hash = NULL WHERE id = ?").run(row.id);
    return null;
  }
  const renewed = seen < new Date(now.getTime() - REFRESH_AFTER_MS).toISOString();
  if (renewed) {
    db.prepare("UPDATE device SET last_seen_at = ? WHERE id = ?").run(now.toISOString(), row.id);
  }
  return {
    userId: row.user_id,
    deviceId: row.id,
    deviceName: row.name,
    userName: row.display_name,
    householdId: row.household_id,
    role: row.role,
    renewed,
  };
}

/**
 * Switch a device off, at once. Only `userId`'s own: false for anybody else's, an unknown id, or
 * one already revoked (the caller answers 404). The row stays, so `via = 'device:<id>'` on what
 * it wrote can still be named; its secrets go.
 */
export function revoke(db: Db, userId: number, deviceId: number, now: Date = new Date()): boolean {
  const { changes } = db
    .prepare(
      `UPDATE device
          SET revoked_at = ?, token_hash = NULL, pairing_hash = NULL, pairing_expires_at = NULL
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    )
    .run(now.toISOString(), deviceId, userId);
  return Number(changes) === 1;
}

/** `userId`'s live devices, oldest first. Never a hash. */
export function listDevices(db: Db, userId: number, now: Date = new Date()): DeviceSummary[] {
  const rows = db
    .prepare(
      `SELECT id, unseal(name) AS name, created_at, paired_at, last_seen_at, pairing_expires_at
         FROM device WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at, id`,
    )
    .all(userId) as Array<{
      id: number; name: string; created_at: string; paired_at: string | null;
      last_seen_at: string | null; pairing_expires_at: string | null;
    }>;
  const at = now.toISOString();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    pairedAt: r.paired_at,
    lastSeenAt: r.last_seen_at,
    pairingExpiresAt: r.pairing_expires_at !== null && r.pairing_expires_at > at ? r.pairing_expires_at : null,
  }));
}

/**
 * Failed pairing codes, counted per caller address and across all callers.
 *
 * Per address, so one stranger guessing codes cannot switch pairing off for the family; with a
 * ceiling across all addresses, because the address is only as trustworthy as the proxy in front
 * (`clientAddress`) and a guesser with many addresses must still run out of guesses. Once either
 * says "too many", that caller (or everybody) waits out the window, right code included — a 200
 * among the 429s would still answer a guess.
 *
 * In memory, like `rateLimiter`: a restart forgets the count, which costs at most one more window.
 * The per-address map is bounded by `maxAddresses`: stale entries go first, then the oldest one
 * not currently blocked. With the defaults the ceiling (1000 an hour) keeps the live entries well
 * under the bound, so eviction never frees a blocked guesser. The clock is passed in.
 */
export function pairingFailureLimit({
  perAddress = 20,
  overall = 1000,
  windowMs = 3_600_000,
  maxAddresses = 4096,
}: { perAddress?: number; overall?: number; windowMs?: number; maxAddresses?: number } = {}) {
  type Slot = { seen: number[]; blockedUntil: number };
  const everybody: Slot = { seen: [], blockedUntil: 0 };
  const byAddress = new Map<string, Slot>();

  const prune = (slot: Slot, now: number): void => {
    while (slot.seen.length > 0 && slot.seen[0]! <= now - windowMs) slot.seen.shift();
  };
  const seconds = (until: number, now: number): number => Math.max(1, Math.ceil((until - now) / 1000));
  const block = (slot: Slot, now: number): number => {
    slot.blockedUntil = slot.seen[0]! + windowMs;
    return seconds(slot.blockedUntil, now);
  };

  const makeRoom = (now: number): void => {
    if (byAddress.size < maxAddresses) return;
    for (const [address, slot] of byAddress) {
      prune(slot, now);
      if (slot.seen.length === 0 && slot.blockedUntil <= now) byAddress.delete(address);
    }
    if (byAddress.size < maxAddresses) return;
    // Every entry is live: give up the oldest that is not blocked, or failing that the oldest.
    const victim = [...byAddress].find(([, slot]) => slot.blockedUntil <= now)?.[0] ?? byAddress.keys().next().value;
    if (victim !== undefined) byAddress.delete(victim);
  };

  return {
    /** Seconds this address has to wait before a code is even read, or 0. */
    waitFor(address: string, now: number): number {
      const until = Math.max(everybody.blockedUntil, byAddress.get(address)?.blockedUntil ?? 0);
      return now < until ? seconds(until, now) : 0;
    },
    /** Count one failed code. Seconds to wait when it was one too many, else 0. */
    fail(address: string, now: number): number {
      let slot = byAddress.get(address);
      if (slot === undefined) {
        makeRoom(now);
        slot = { seen: [], blockedUntil: 0 };
        byAddress.set(address, slot);
      }
      prune(slot, now);
      if (slot.seen.length >= perAddress) return block(slot, now);
      prune(everybody, now);
      if (everybody.seen.length >= overall) return block(everybody, now);
      slot.seen.push(now);
      everybody.seen.push(now);
      return 0;
    },
    /** How many addresses are remembered; for the tests. */
    addresses: (): number => byAddress.size,
  };
}

/**
 * The `wg_device` cookie. ALWAYS Secure, whatever `secureCookie` says: a device token is a
 * 400-day credential, and pairing is https-only, so there is no plain-http variant to fall back to.
 */
export function deviceCookie(token: string): string {
  return `${DEVICE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${COOKIE_MAX_AGE_S}`;
}

/** Tells the browser to forget the device cookie. */
export function clearDeviceCookie(): string {
  return `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;
}
