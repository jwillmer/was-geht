import type { Db } from "../db/index.ts";
import {
  encryptPayload,
  MAX_PLAINTEXT_BYTES,
  unb64u,
  vapidAuthorization,
  type VapidKeys,
} from "./crypto.ts";
import {
  endpointHost,
  forget,
  isPushService,
  MAX_FAILURES,
  recordFailure,
  recordRefusal,
  recordSuccess,
  type Subscription,
} from "./subscriptions.ts";

/**
 * Delivery: one encrypted POST per subscription, and what to believe about the answer.
 *
 * The push service is a third party — Google's FCM for a Chrome subscription, Mozilla's
 * autopush for Firefox — and it is deliberately not trusted with the message. It sees an
 * opaque 100-odd octets and a VAPID token identifying this server, and it forwards them to a
 * phone it can reach and we cannot.
 */

/** What the service worker receives, as JSON, inside the encrypted body. */
export type PushPayload = {
  title: string;
  body: string;
  /**
   * Where a tap should land, as a PATH rather than a URL.
   *
   * Relative on purpose. The origin is fixed at deployment and may change; a notification
   * sitting in a tray for two hours with an absolute URL baked into it would deep-link to
   * wherever the app used to live. The service worker resolves this against its own origin,
   * which is by definition the origin that is serving the app right now.
   */
  path?: string;
  /** Groups replacements in the phone's tray, so a re-sent reminder replaces rather than stacks. */
  tag?: string;
  kind: string;
};

export type SendOutcome =
  | { ok: true; status: number }
  /** The row has been removed: the endpoint is dead, or has failed for too long. */
  | { ok: false; gone: true; status: number; why: string }
  | { ok: false; gone: false; status: number; error: string };

/**
 * How long the push service should hold a message for a phone that is offline.
 *
 * Twelve hours. A reminder for tomorrow evening is still worth delivering when a phone comes
 * back online overnight; it is not worth delivering next week, and the default of "as long as
 * you like" would do exactly that.
 */
const TTL_SECONDS = 12 * 60 * 60;

/**
 * How long one push service may take to answer.
 *
 * They answer in well under a second. Everybody's reminders wait for this one, so a hanging
 * address may not hold the round for long.
 */
const TIMEOUT_MS = 5_000;

/** How many subscriptions are sent to at the same time. */
const CONCURRENCY = 8;

/** A dead endpoint. 404: never existed. 410: existed and is gone. Both are permanent. */
const isGone = (status: number): boolean => status === 404 || status === 410;

/**
 * An answer that is about this address. Not 401 or 403 (our key), 408 or 429 (our pace), a 5xx or
 * no answer at all (their trouble, or our network): those hit every phone at once, and would sign
 * the whole house off for good over something the operator can repair.
 */
const isRefused = (status: number): boolean => status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);

/**
 * Sends one payload to one subscription.
 *
 * Deletes the subscription on a 404 or 410 rather than reporting it upward for someone else
 * to remember to handle: a dead endpoint is dead whoever noticed, and the alternative is a
 * table that only ever grows and a failure count that rises forever.
 */
export async function sendTo(
  db: Db,
  subscription: Subscription,
  payload: PushPayload,
  vapid: VapidKeys,
  fetchImpl: typeof fetch = fetch,
): Promise<SendOutcome> {
  // A row stored before the list of push services existed. Left in place and not counted, so the
  // operator can see from the log what it was.
  if (!isPushService(subscription.endpoint)) {
    return {
      ok: false,
      gone: false,
      status: 0,
      error: `skipped, ${endpointHost(subscription.endpoint)} is not a known push service`,
    };
  }

  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  if (plaintext.length > MAX_PLAINTEXT_BYTES) {
    // Truncating a notification would mean sending a sentence that stops mid-word, so this
    // is a programming error rather than something to paper over at delivery time.
    return {
      ok: false,
      gone: false,
      status: 0,
      error: `payload ${plaintext.length} octets exceeds ${MAX_PLAINTEXT_BYTES}`,
    };
  }

  let body: Buffer;
  try {
    body = encryptPayload(plaintext, {
      p256dh: unb64u(subscription.p256dh),
      auth: unb64u(subscription.auth),
    });
  } catch (err) {
    return refused(db, subscription, 0, (err as Error).message);
  }

  let res: Response;
  try {
    res = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers: {
        authorization: vapidAuthorization(subscription.endpoint, vapid),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(TTL_SECONDS),
        // The message is worth waking a sleeping phone for; that is what a reminder is.
        urgency: "normal",
      },
      body,
      // A push service answers itself. Following a redirect would let it name any other address.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    recordFailure(db, subscription.id);
    return { ok: false, gone: false, status: 0, error: (err as Error).message };
  }

  if (isGone(res.status)) {
    forget(db, subscription.id);
    return { ok: false, gone: true, status: res.status, why: `HTTP ${res.status}` };
  }

  if (res.ok) {
    recordSuccess(db, subscription.id);
    return { ok: true, status: res.status };
  }

  // The body is the only place a push service explains itself, and it is short. Reading it
  // is what turns "410" into "the subscription expired" in the log.
  const detail = await res.text().catch(() => "");
  const error = detail.slice(0, 200) || `HTTP ${res.status}`;
  if (isRefused(res.status)) return refused(db, subscription, res.status, error);
  recordFailure(db, subscription.id);
  return { ok: false, gone: false, status: res.status, error };
}

/** Counts the refusal, and says so when it was the one that cost the subscription its row. */
function refused(db: Db, subscription: Subscription, status: number, error: string): SendOutcome {
  recordFailure(db, subscription.id);
  return recordRefusal(db, subscription.id)
    ? { ok: false, gone: true, status, why: `refused ${MAX_FAILURES} times in a row, last: ${error}` }
    : { ok: false, gone: false, status, error };
}

export type FanOutResult = { sent: number; failed: number; removed: number };

/**
 * Sends one payload to many subscriptions, `CONCURRENCY` at a time.
 *
 * Not one after the other: a phone whose push service hangs would hold up every family behind it
 * in the list. Not all at once either, because the push services rate-limit. One failure never
 * stops the others; each outcome is counted for itself.
 *
 * A subscription refused on `MAX_FAILURES` occasions in a row is dropped (see `recordRefusal`).
 */
export async function fanOut(
  db: Db,
  subscriptions: readonly Subscription[],
  payload: PushPayload,
  vapid: VapidKeys,
  fetchImpl: typeof fetch = fetch,
): Promise<FanOutResult> {
  const result: FanOutResult = { sent: 0, failed: 0, removed: 0 };
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < subscriptions.length) {
      const subscription = subscriptions[next++]!;
      const outcome = await sendTo(db, subscription, payload, vapid, fetchImpl);
      if (outcome.ok) {
        result.sent++;
      } else if (outcome.gone) {
        result.removed++;
        console.log(`push: dropped subscription ${subscription.id} (${outcome.why})`);
      } else {
        result.failed++;
        console.warn(`push: ${subscription.id} failed (${outcome.status}): ${outcome.error}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, subscriptions.length) }, worker));
  return result;
}
