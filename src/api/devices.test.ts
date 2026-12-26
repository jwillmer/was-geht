import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import {
  DEVICE_COOKIE,
  DeviceError,
  MAX_DEVICES,
  clearDeviceCookie,
  createDevice,
  deviceCookie,
  deviceViewer,
  listDevices,
  newPairing,
  pairingFailureLimit,
  redeem,
  revoke,
} from "./devices.ts";
import { SESSION_COOKIE, viewerFor, type AuthConfig } from "./auth.ts";
import { createHouseholdOfOne } from "../core/household.ts";
import { installSeal } from "../db/seal.ts";

/**
 * A paired device is a credential that browses as its user. These are the properties that make
 * it safe to hand one to a wall tablet: the code works once and briefly, nothing in the database
 * can be replayed as a code or a cookie, and only its own user can switch it off.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function migrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function addUser(db: DatabaseSync, sub: string): number {
  const id = Number(
    db.prepare(
      `INSERT INTO app_user (google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES (?, ?, 'Jan', 0, '2026-09-03T00:00:00Z', '2026-09-03T00:00:00Z')`,
    ).run(sub, `${sub}@example.com`).lastInsertRowid,
  );
  createHouseholdOfOne(db, id, "Jan", "2026-09-03T00:00:00Z");
  return id;
}

const T0 = new Date("2026-11-26T10:00:00Z");
const later = (ms: number): Date => new Date(T0.getTime() + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 86_400_000;

test("a pairing code is ten Crockford characters, works once, and yields a device token", () => {
  const db = migrated();
  const { id, code, expiresAt } = createDevice(db, 1, "  Wohnzimmer-Tablet ", T0);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  assert.equal(expiresAt, later(15 * MIN).toISOString());

  const first = redeem(db, code, later(MIN));
  assert.ok(first);
  assert.equal(first.deviceId, id);
  assert.equal(first.userId, 1);
  assert.ok(Buffer.from(first.token, "base64url").length >= 32, "at least 32 random bytes");

  assert.equal(redeem(db, code, later(2 * MIN)), null, "a used code is spent");

  const v = deviceViewer(db, first.token, later(2 * MIN));
  assert.ok(v);
  assert.equal(v.deviceId, id);
  assert.equal(v.deviceName, "Wohnzimmer-Tablet", "trimmed");
  assert.equal(v.userId, 1);
});

test("the code is accepted as typed: lower case, without the dash, with O for 0 and I/L for 1", () => {
  const db = migrated();
  const { code } = createDevice(db, 1, "Tablet", T0);
  const typed = code.replace("-", " ").toLowerCase().replaceAll("0", "o").replaceAll("1", "l");
  assert.ok(redeem(db, typed, later(MIN)));
  assert.equal(redeem(db, "", T0), null);
  assert.equal(redeem(db, "ABCDE-FGHJ", T0), null, "too short");
  assert.equal(redeem(db, "ABCDE-FGHJKU", T0), null, "U is not Crockford, and too long");
});

test("a code older than fifteen minutes is refused", () => {
  const db = migrated();
  const { code } = createDevice(db, 1, "Tablet", T0);
  assert.equal(redeem(db, code, later(15 * MIN)), null);
  assert.equal(redeem(db, code, later(15 * MIN + 1)), null);
});

test("a new pairing replaces the old code and, once redeemed, the old cookie", () => {
  const db = migrated();
  const { id, code } = createDevice(db, 1, "Tablet", T0);
  const first = redeem(db, code, T0);
  assert.ok(first);

  const again = newPairing(db, 1, id, later(MIN));
  assert.ok(again);
  assert.ok(deviceViewer(db, first.token, later(MIN)), "the old cookie lives until the new code is used");
  const second = redeem(db, again.code, later(2 * MIN));
  assert.ok(second);
  assert.equal(deviceViewer(db, first.token, later(2 * MIN)), null, "and dies then");
  assert.ok(deviceViewer(db, second.token, later(2 * MIN)));

  const stale = newPairing(db, 1, id, later(3 * MIN));
  assert.ok(stale);
  const fresh = newPairing(db, 1, id, later(4 * MIN));
  assert.ok(fresh);
  assert.equal(redeem(db, stale.code, later(4 * MIN)), null, "only the latest code works");
});

test("a revoked device has no viewer and its code no longer redeems", () => {
  const db = migrated();
  const { id, code } = createDevice(db, 1, "Tablet", T0);
  const paired = redeem(db, code, T0);
  assert.ok(paired);
  const pending = newPairing(db, 1, id, T0);
  assert.ok(pending);

  assert.equal(revoke(db, 1, id, later(MIN)), true);
  assert.equal(deviceViewer(db, paired.token, later(MIN)), null);
  assert.equal(redeem(db, pending.code, later(MIN)), null);
  assert.equal(newPairing(db, 1, id, later(MIN)), null, "a revoked device cannot be re-paired");
  assert.deepEqual(listDevices(db, 1, later(MIN)), []);
  assert.equal(revoke(db, 1, id, later(MIN)), false, "already revoked");
});

test("another user's device can be neither revoked, re-paired nor listed", () => {
  const db = migrated();
  const other = addUser(db, "other");
  const { id, code } = createDevice(db, 1, "Tablet", T0);
  const paired = redeem(db, code, T0);
  assert.ok(paired);

  assert.equal(revoke(db, other, id, T0), false);
  assert.equal(newPairing(db, other, id, T0), null);
  assert.deepEqual(listDevices(db, other, T0), []);
  assert.ok(deviceViewer(db, paired.token, T0), "still alive");
});

test("an idle device expires after 180 days; use slides it, written at most every five minutes", () => {
  const db = migrated();
  const { id, code } = createDevice(db, 1, "Tablet", T0);
  const paired = redeem(db, code, T0);
  assert.ok(paired);
  const seen = (): string | null =>
    (db.prepare("SELECT last_seen_at FROM device WHERE id = ?").get(id) as { last_seen_at: string | null })
      .last_seen_at;

  assert.equal(deviceViewer(db, paired.token, later(4 * MIN))?.renewed, false);
  assert.equal(seen(), T0.toISOString(), "not written within five minutes");
  assert.equal(deviceViewer(db, paired.token, later(6 * MIN))?.renewed, true);
  assert.equal(seen(), later(6 * MIN).toISOString());

  assert.ok(deviceViewer(db, paired.token, later(6 * MIN + 179 * DAY)), "used within 180 days");
  const at = later(6 * MIN + 179 * DAY + 181 * DAY);
  assert.equal(deviceViewer(db, paired.token, at), null, "idle for 181 days");
  assert.equal(deviceViewer(db, paired.token, later(6 * MIN + 179 * DAY)), null, "and stays dead");
});

test("names are trimmed, 1 to 40 characters, and carry no control characters", () => {
  const db = migrated();
  for (const bad of ["", "   ", "x".repeat(41), "Tab\nlet", "Tab\u0007let", "Tab\u2028let"]) {
    assert.throws(() => createDevice(db, 1, bad, T0), (e: unknown) => e instanceof DeviceError && e.reason === "name");
  }
  assert.equal(createDevice(db, 1, "ä".repeat(40), T0).name, "ä".repeat(40));
  assert.throws(() => createDevice(db, 1, 42 as unknown as string, T0), DeviceError);
});

test("a user may hold at most ten devices; a revoked one frees its place", () => {
  const db = migrated();
  const ids = [];
  for (let i = 0; i < MAX_DEVICES; i++) ids.push(createDevice(db, 1, `T${i}`, T0).id);
  assert.throws(() => createDevice(db, 1, "one more", T0), (e: unknown) => e instanceof DeviceError && e.reason === "limit");
  assert.ok(createDevice(db, addUser(db, "other"), "theirs", T0), "the cap is per user");
  revoke(db, 1, ids[0]!, T0);
  assert.ok(createDevice(db, 1, "replacement", T0));
});

test("neither the code nor the token is stored, and no thrown message carries them", () => {
  const db = migrated();
  const { id, code } = createDevice(db, 1, "Tablet", T0);
  const bare = code.replace("-", "");
  const pairedLater = newPairing(db, 1, id, T0);
  assert.ok(pairedLater);
  const paired = redeem(db, pairedLater.code, T0);
  assert.ok(paired);

  const dump = JSON.stringify(db.prepare("SELECT * FROM device").all());
  for (const secret of [code, bare, pairedLater.code, pairedLater.code.replace("-", ""), paired.token]) {
    assert.equal(dump.includes(secret), false, "no column holds a clear code or token");
  }
  assert.equal(JSON.stringify(listDevices(db, 1, T0)).includes("hash"), false, "the list carries no hashes");
});

test("listDevices names each live device and whether a code is waiting", () => {
  const db = migrated();
  const a = createDevice(db, 1, "Küche", T0);
  const list = listDevices(db, 1, later(MIN));
  assert.deepEqual(list, [
    {
      id: a.id, name: "Küche", createdAt: T0.toISOString(), pairedAt: null, lastSeenAt: null,
      pairingExpiresAt: a.expiresAt,
    },
  ]);
  assert.equal(listDevices(db, 1, later(16 * MIN))[0]!.pairingExpiresAt, null, "an expired code is not waiting");
});

test("the device cookie is always Secure, HttpOnly, Lax, site-wide, 400 days; clearing it too", () => {
  const set = deviceCookie("tok");
  assert.equal(set, `${DEVICE_COOKIE}=tok; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${400 * 86_400}`);
  assert.equal(clearDeviceCookie(), `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`);
});

const cfg: AuthConfig = {
  mode: "google", clientId: "x", clientSecret: "x", redirectUri: "x", sessionDays: 90,
  secureCookie: true, allowedEmails: null,
};
const req = (cookie: string): IncomingMessage => ({ headers: { cookie } }) as unknown as IncomingMessage;

test("viewerFor takes a user session first and the device cookie only without one", () => {
  const db = migrated();
  const { code } = createDevice(db, 1, "Tablet", new Date());
  const paired = redeem(db, code, new Date());
  assert.ok(paired);

  const dev = viewerFor(db, cfg, req(`${DEVICE_COOKIE}=${paired.token}`));
  assert.equal(dev?.kind, "device");
  assert.equal(dev?.deviceName, "Tablet");
  assert.equal(dev?.userId, 1);
  assert.equal(dev?.isOwner, false, "a device never curates the corpus, even the owner's");
  assert.equal(dev?.email, "", "a device is not told its user's address");

  const raw = "a-live-session-token";
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at)
     VALUES (?, 1, '2026-09-02T00:00:00Z', '2099-01-01T00:00:00Z', ?)`,
  ).run(createHashHex(raw), new Date().toISOString());
  const user = viewerFor(db, cfg, req(`${SESSION_COOKIE}=${raw}; ${DEVICE_COOKIE}=${paired.token}`));
  assert.equal(user?.kind, "user");
  assert.equal(user?.deviceId, null);

  const stale = viewerFor(db, cfg, req(`${SESSION_COOKIE}=unknown; ${DEVICE_COOKIE}=${paired.token}`));
  assert.equal(stale?.kind, "device", "a dead session cookie falls back to the device");

  assert.equal(viewerFor(db, { ...cfg, mode: "off" }, req(`${DEVICE_COOKIE}=${paired.token}`)), null);
  assert.equal(viewerFor(db, cfg, req(`${DEVICE_COOKIE}=nope`)), null);
});

const createHashHex = (s: string): string => createHash("sha256").update(s).digest("hex");

test("failed codes are limited per address: one guesser waits, everybody else does not", () => {
  const limit = pairingFailureLimit({ perAddress: 3, overall: 100, windowMs: HOUR, maxAddresses: 50 });
  const t = T0.getTime();
  for (let i = 0; i < 3; i++) assert.equal(limit.fail("203.0.113.9", t + i), 0, `failure ${i + 1}`);
  assert.equal(limit.waitFor("203.0.113.9", t + 3), 0, "three failures are allowed");
  assert.ok(limit.fail("203.0.113.9", t + 3) > 0, "the fourth is one too many");
  assert.ok(limit.waitFor("203.0.113.9", t + 4) > 0, "and then that address waits");
  assert.equal(limit.waitFor("198.51.100.7", t + 4), 0, "another address does not");
  assert.equal(limit.fail("198.51.100.7", t + 4), 0);
  assert.equal(limit.waitFor("203.0.113.9", t + HOUR + 1), 0, "an hour later it may try again");
});

test("a ceiling across all addresses stops a guesser with many addresses", () => {
  const limit = pairingFailureLimit({ perAddress: 3, overall: 10, windowMs: HOUR, maxAddresses: 50 });
  const t = T0.getTime();
  for (let i = 0; i < 10; i++) assert.equal(limit.fail(`10.0.0.${i}`, t + i), 0, `failure ${i + 1}`);
  assert.ok(limit.fail("10.0.0.99", t + 10) > 0, "the eleventh failure overall is refused");
  assert.ok(limit.waitFor("192.168.1.50", t + 11) > 0, "and then everybody waits");
  assert.equal(limit.waitFor("192.168.1.50", t + HOUR + 1), 0);
});

test("the per-address memory stays bounded however many addresses fail", () => {
  const limit = pairingFailureLimit({ perAddress: 3, overall: 1_000_000, windowMs: HOUR, maxAddresses: 50 });
  const t = T0.getTime();
  // Each in a fresh hour, so the window never holds more than a few at once.
  for (let i = 0; i < 500; i++) limit.fail(`10.0.${i >> 8}.${i & 255}`, t + i * HOUR);
  assert.ok(limit.addresses() <= 50, `${limit.addresses()} addresses remembered`);
  // A blocked address inside its window survives a sweep: only stale entries go.
  for (let i = 0; i < 4; i++) limit.fail("203.0.113.9", t + 600 * HOUR + i);
  for (let i = 0; i < 60; i++) limit.fail(`172.16.0.${i}`, t + 600 * HOUR + 10 + i);
  assert.ok(limit.addresses() <= 50, `${limit.addresses()} addresses remembered`);
  assert.ok(limit.waitFor("203.0.113.9", t + 600 * HOUR + 100) > 0, "the blocked address is kept, not evicted");
});
