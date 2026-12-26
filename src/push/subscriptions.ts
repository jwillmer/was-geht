import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { unb64u } from "./crypto.ts";

/**
 * The push subscription store.
 *
 * A subscription is the browser's half of the delivery path: an endpoint on a push service
 * the phone's vendor runs, plus the two keys that let this server encrypt for it. None of it
 * is useful to the phone — only a server can send — which is why it lives here.
 *
 * A SUBSCRIPTION BELONGS TO WHOEVER IS SIGNED IN ON THAT BROWSER, and the endpoint stays
 * globally unique to say so. A service worker registers against the ORIGIN, not against a
 * login, so signing in as somebody else in the same browser produces the very same endpoint;
 * taking the row over is then the only answer that cannot deliver one account's reminders to
 * another account's screen.
 */

/**
 * The toggles from the notification screen.
 *
 * `wetterfenster` was here and is gone. The weather is shown on the start page and that is
 * all it is for — the household has a weather app and does not want a second one buzzing.
 * The `wetterfenster` COLUMN stays in the table: dropping it would be a migration that buys
 * nothing, and nothing reads it now that it is not a Kind.
 */
export const KINDS = ["vorgemerkt", "tagesueberblick", "neu"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * Which column each toggle is stored in.
 *
 * The German column names match the UI's four labels, and `neu` is the odd one out because
 * "neue_termine" reads better in SQL than "neu" does. Mapped once, here, rather than having
 * two vocabularies drift apart across the scheduler and the API.
 */
const COLUMN: Record<Kind, string> = {
  vorgemerkt: "vorgemerkt",
  tagesueberblick: "tagesueberblick",
  neu: "neue_termine",
};

export type Subscription = {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  device_label: string | null;
  toggles: Record<Kind, boolean>;
  created_at: string;
  last_seen_at: string;
  last_ok_at: string | null;
  fail_count: number;
};

type Row = {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  device_label: string | null;
  vorgemerkt: number;
  tagesueberblick: number;
  neue_termine: number;
  created_at: string;
  last_seen_at: string;
  last_ok_at: string | null;
  fail_count: number;
};

const toSubscription = (r: Row): Subscription => ({
  id: r.id,
  user_id: r.user_id,
  endpoint: r.endpoint,
  p256dh: r.p256dh,
  auth: r.auth,
  device_label: r.device_label,
  toggles: {
    vorgemerkt: r.vorgemerkt === 1,
    tagesueberblick: r.tagesueberblick === 1,
    neu: r.neue_termine === 1,
  },
  created_at: r.created_at,
  last_seen_at: r.last_seen_at,
  last_ok_at: r.last_ok_at,
  fail_count: r.fail_count,
});

// `wetterfenster` is not selected: the column is still in the table and still carries
// whatever the switch last wrote, but it is no longer a Kind and nothing may read it back
// into a toggle map that no longer has that key.
const SELECT = `SELECT id, user_id, unseal(endpoint) AS endpoint, unseal(p256dh) AS p256dh,
                       unseal(auth) AS auth, unseal(device_label) AS device_label, vorgemerkt,
                       tagesueberblick, neue_termine, created_at, last_seen_at, last_ok_at,
                       fail_count
                  FROM push_subscription`;

export class SubscriptionError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "SubscriptionError";
    this.status = status;
  }
}

/**
 * Rejects a subscription whose keys are not what the Push API is specified to produce.
 *
 * Validated on the way IN rather than at send time. A malformed key stored now becomes a
 * failure at six in the evening on a day somebody was relying on the reminder, and by then
 * the phone that could have re-subscribed is not in front of anyone.
 */
function checkKeys(p256dh: string, auth: string): void {
  let point: Buffer;
  let secret: Buffer;
  try {
    point = unb64u(p256dh);
    secret = unb64u(auth);
  } catch {
    throw new SubscriptionError("keys must be base64url");
  }
  if (point.length !== 65 || point[0] !== 0x04) {
    throw new SubscriptionError("p256dh must be a 65-octet uncompressed P-256 point");
  }
  if (secret.length !== 16) throw new SubscriptionError("auth must be 16 octets");
}

/**
 * The push services browsers register with, and the only hosts this server sends to.
 *
 * The endpoint comes from the browser, so whoever is signed in chooses it. Without this list any
 * account could have the server call an address of its choosing, one in the operator's own home
 * network included. Checked when subscribing AND before every send, for rows older than the list.
 *
 * Chrome, Samsung Internet, Brave and Opera use Google's service (`jmt17` is what some Chrome
 * versions hand out), Firefox Mozilla's, Safari and iPhone apps Apple's, Edge Microsoft's.
 * Sources: https://github.com/pushpad/known-push-services, Mozilla's autopush documentation
 * and Microsoft's WNS allow-list. A dot in front means any host under that name.
 */
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  "jmt17.google.com",
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
] as const;

/** Real endpoints stay well under this. */
const MAX_ENDPOINT_LENGTH = 2_000;

export function isPushService(endpoint: string): boolean {
  if (endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false;
  return PUSH_HOSTS.some((h) => (h.startsWith(".") ? url.hostname.endsWith(h) : url.hostname === h));
}

/** The endpoint's host for a log line. Never the path: it is what lets anybody send to that phone. */
export function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "not a URL";
  }
}

/** Phones and browsers one account may have registered. */
export const MAX_SUBSCRIPTIONS = 10;
const MAX_LABEL_LENGTH = 100;

/**
 * Keeps the account under `MAX_SUBSCRIPTIONS` by letting go of the ones seen longest ago.
 *
 * Not a refusal: reinstalled apps and old phones leave rows behind that nobody can see or
 * remove, and the phone in somebody's hand is the one that matters.
 */
function makeRoom(db: Db, userId: number): void {
  db.prepare(
    `DELETE FROM push_subscription
      WHERE user_id = ? AND id NOT IN (SELECT id FROM push_subscription WHERE user_id = ?
                                        ORDER BY last_seen_at DESC, id DESC LIMIT ?)`,
  ).run(userId, userId, MAX_SUBSCRIPTIONS - 1);
}

export type SubscribeInput = {
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel?: string | null;
  toggles?: Partial<Record<Kind, boolean>>;
};

/**
 * Records a subscription, or refreshes the one that endpoint already has.
 *
 * UPSERT rather than insert, because a browser hands back the same endpoint on every page
 * load. `created_at` and the toggles survive a refresh — re-opening the app is not a reason
 * to forget that somebody turned the Tagesüberblick on — while the keys are overwritten,
 * since a re-subscribe after expiry keeps the endpoint and rotates the keys.
 */
export function subscribe(db: Db, userId: number, input: SubscribeInput): Subscription {
  if (!isPushService(input.endpoint)) {
    throw new SubscriptionError("Dieser Browser nutzt einen Benachrichtigungsdienst, den wir nicht kennen.");
  }
  checkKeys(input.p256dh, input.auth);

  const now = nowIso();
  const existing = db
    .prepare("SELECT user_id FROM push_subscription WHERE endpoint = seal_same(?)")
    .get(input.endpoint) as { user_id: number } | undefined;
  if (existing?.user_id !== userId) makeRoom(db, userId);

  if (existing) {
    // `user_id` is overwritten rather than matched on. The row is keyed by the endpoint, the
    // endpoint is the browser, and the browser is now this person's — see the note at the top.
    db.prepare(
      `UPDATE push_subscription
          SET user_id = ?, p256dh = seal(?), auth = seal(?),
              device_label = coalesce(seal(?), device_label),
              last_seen_at = ?, fail_count = 0
        WHERE endpoint = seal_same(?)`,
    ).run(userId, input.p256dh, input.auth, input.deviceLabel?.slice(0, MAX_LABEL_LENGTH) ?? null, now, input.endpoint);
  } else {
    db.prepare(
      `INSERT INTO push_subscription (user_id, endpoint, p256dh, auth, device_label, created_at,
                                      last_seen_at)
       VALUES (?, seal_same(?), seal(?), seal(?), seal(?), ?, ?)`,
    ).run(userId, input.endpoint, input.p256dh, input.auth, input.deviceLabel?.slice(0, MAX_LABEL_LENGTH) ?? null, now, now);
  }

  if (input.toggles) setToggles(db, userId, input.endpoint, input.toggles);

  return byEndpoint(db, input.endpoint)!;
}

/** Sets some or all of the four toggles. Absent keys are left alone. */
export function setToggles(
  db: Db,
  userId: number,
  endpoint: string,
  toggles: Partial<Record<Kind, boolean>>,
): Subscription | null {
  const assignments: string[] = [];
  const values: number[] = [];
  for (const kind of KINDS) {
    const value = toggles[kind];
    if (value === undefined) continue;
    // The column name comes from the KINDS whitelist, never from the request body.
    assignments.push(`${COLUMN[kind]} = ?`);
    values.push(value ? 1 : 0);
  }
  if (assignments.length === 0) return byUser(db, userId, endpoint);

  db.prepare(
    `UPDATE push_subscription SET ${assignments.join(", ")}, last_seen_at = ?
      WHERE user_id = ? AND endpoint = seal_same(?)`,
  ).run(...values, nowIso(), userId, endpoint);

  return byUser(db, userId, endpoint);
}

export function byEndpoint(db: Db, endpoint: string): Subscription | null {
  const row = db.prepare(`${SELECT} WHERE endpoint = seal_same(?)`).get(endpoint) as Row | undefined;
  return row ? toSubscription(row) : null;
}

/** The same, refusing to answer about a phone registered to somebody else. */
function byUser(db: Db, userId: number, endpoint: string): Subscription | null {
  const row = db
    .prepare(`${SELECT} WHERE user_id = ? AND endpoint = seal_same(?)`)
    .get(userId, endpoint) as Row | undefined;
  return row ? toSubscription(row) : null;
}

/** This account's registered phones, for the "which handsets are on" screen. */
export function listSubscriptions(db: Db, userId: number): Subscription[] {
  return (
    db.prepare(`${SELECT} WHERE user_id = ? ORDER BY created_at`).all(userId) as Row[]
  ).map(toSubscription);
}

export const isKind = (value: string): value is Kind => (KINDS as readonly string[]).includes(value);

/**
 * Everyone who has this kind of notification switched on.
 *
 * The kind reaches a column name, so an unrecognised one is refused rather than interpolated.
 * It cannot arrive from a request — the API whitelists first — but it CAN arrive from a
 * `notification_log` row written by an older version, and `WHERE undefined = 1` is a confusing
 * way to find that out.
 *
 * `userId` null means every phone, and it is not a shortcut: the Tagesüberblick and "neue
 * Termine" are read straight off the global event corpus and say nothing about anyone's own
 * data, so they are computed once for the house. A reminder for a bookmarked Termin is the
 * opposite — it exists because one account put a bell on something — and is always addressed.
 */
export function subscribersFor(db: Db, kind: Kind, userId: number | null): Subscription[] {
  if (!isKind(kind)) throw new Error(`unknown notification kind: ${kind}`);
  const scope = userId === null ? "" : "user_id = ? AND ";
  return (
    db
      .prepare(`${SELECT} WHERE ${scope}${COLUMN[kind]} = 1 ORDER BY id`)
      .all(...(userId === null ? [] : [userId])) as Row[]
  ).map(toSubscription);
}

/** Returns true when a row was actually removed, so the API can answer 404 honestly. */
export function unsubscribe(db: Db, userId: number, endpoint: string): boolean {
  const info = db
    .prepare("DELETE FROM push_subscription WHERE user_id = ? AND endpoint = seal_same(?)")
    .run(userId, endpoint);
  return Number(info.changes) > 0;
}

/**
 * Forgets a subscription the push service has declared dead.
 *
 * A 404 or 410 means the endpoint will never work again — the app was uninstalled, site data
 * was cleared, the subscription expired. Keeping the row would mean retrying it forever and
 * counting a permanent failure as a transient one on every send.
 */
export function forget(db: Db, id: number): void {
  db.prepare("DELETE FROM push_subscription WHERE id = ?").run(id);
}

export function recordSuccess(db: Db, id: number): void {
  const now = nowIso();
  occasions.get(db)?.delete(id);
  db.prepare(
    "UPDATE push_subscription SET last_ok_at = ?, last_seen_at = ?, fail_count = 0 WHERE id = ?",
  ).run(now, now, id);
}

/** A subscription that failed this often in a row, on as many occasions, is given up. */
export const MAX_FAILURES = 10;

/**
 * Failures closer together than this are one occasion.
 *
 * The scheduler retries an undelivered reminder every minute for six hours. Counting each of
 * those would drop every phone in the house over a push service that was down for ten minutes;
 * counted per occasion, ten of them are days of failures without one success in between.
 */
const FAILURE_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * The occasions of each subscription, and when the last one was. In memory, not `fail_count`: that
 * column went up once a minute before occasions existed, so an old row may hold any number. A
 * restart only means a bad address is tried for some days longer.
 */
const occasions = new WeakMap<Db, Map<number, { count: number; at: number }>>();

/** Counts any failed attempt since the last success, for whoever looks into the table. */
export function recordFailure(db: Db, id: number): void {
  db.prepare("UPDATE push_subscription SET fail_count = fail_count + 1 WHERE id = ?").run(id);
}

/**
 * Counts an occasion on which the push service refused this address, and drops the subscription at
 * `MAX_FAILURES`. Returns true when it did. `sendTo` decides what counts: the phone's owner has to
 * switch notifications on again after this, so our own fault must never lead here.
 */
export function recordRefusal(db: Db, id: number, now: number = Date.now()): boolean {
  let known = occasions.get(db);
  if (known === undefined) occasions.set(db, (known = new Map()));
  const last = known.get(id);
  if (last !== undefined && now - last.at < FAILURE_WINDOW_MS) return false;
  const count = (last?.count ?? 0) + 1;
  known.set(id, { count, at: now });
  if (count < MAX_FAILURES) return false;
  known.delete(id);
  forget(db, id);
  return true;
}
