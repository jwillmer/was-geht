import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createDecipheriv, createECDH, createHmac, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { b64u, unb64u, type VapidKeys } from "./crypto.ts";
import { fanOut, sendTo, type PushPayload } from "./send.ts";
import {
  listSubscriptions,
  MAX_FAILURES,
  MAX_SUBSCRIPTIONS,
  recordRefusal,
  recordSuccess,
  subscribe,
  SubscriptionError,
} from "./subscriptions.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

const VAPID: VapidKeys = {
  publicKey: unb64u(
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ),
  privateKey: unb64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
  subject: "mailto:jan@example.invalid",
};

/**
 * A browser, for the purposes of this test: a real P-256 key pair and a real 16-octet
 * authentication secret, generated the way `pushManager.subscribe()` generates them.
 */
function fakeBrowser() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: b64u(ecdh.getPublicKey()),
    auth: b64u(randomBytes(16)),
    privateKey: ecdh.getPrivateKey(),
  };
}

/**
 * The RECEIVER half of RFC 8291, written independently of the sender.
 *
 * This is the point of the test: `crypto.test.ts` proves the sender agrees with the RFC's
 * published vector, and this proves a party holding only the subscription's private key can
 * get the message back out. Between them there is no room for a self-consistent
 * implementation that is wrong in the same way twice — which is the failure a round-trip
 * test written with the sender's own helpers would miss.
 */
function decrypt(body: Buffer, uaPrivate: Buffer, authSecret: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const uaPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(asPublic);

  const hmac = (key: Buffer, data: Buffer): Buffer =>
    createHmac("sha256", key).update(data).digest();
  const hkdf = (s: Buffer, ikm: Buffer, info: Buffer, len: number): Buffer =>
    hmac(hmac(s, ikm), Buffer.concat([info, Buffer.of(1)])).subarray(0, len);
  const label = (s: string): Buffer =>
    Buffer.concat([Buffer.from(s, "ascii"), Buffer.of(0)]);

  const ikm = hkdf(
    authSecret,
    ecdhSecret,
    Buffer.concat([label("WebPush: info"), uaPublic, asPublic]),
    32,
  );
  const cek = hkdf(salt, ikm, label("Content-Encoding: aes128gcm"), 16);
  const nonce = hkdf(salt, ikm, label("Content-Encoding: nonce"), 12);

  const tag = ciphertext.subarray(ciphertext.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);

  // RFC 8291 §4: any delimiter but 0x02 means the message must be discarded.
  assert.equal(padded[padded.length - 1], 0x02, "padding delimiter");
  return padded.subarray(0, padded.length - 1).toString("utf8");
}

/**
 * Captures what was POSTed instead of talking to a push service.
 *
 * Headers are kept as the plain object `sendTo` builds, rather than wrapped in a `Headers`.
 * This project compiles server code without the DOM lib, so `HeadersInit` is not a name that
 * exists here — and the plain record is what is actually being asserted about anyway.
 */
type Captured = { url: string; headers: Record<string, string>; body: Buffer };

function capturingFetch(status = 201): { fetch: typeof fetch; captured: Captured[] } {
  const captured: Captured[] = [];
  const impl = (async (url: string, init: { headers: Record<string, string>; body: Buffer }) => {
    captured.push({ url: String(url), headers: init.headers, body: Buffer.from(init.body) });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetch: impl, captured };
}

test("a subscription's own private key decrypts what we send it", async () => {
  const db = freshDb();
  const browser = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: browser.p256dh,
    auth: browser.auth,
  });

  const payload: PushPayload = {
    title: "Mittelaltermarkt",
    body: "morgen um 15:00 · Waldfreibad Eningen",
    path: "/termine/412",
    tag: "event-412",
    kind: "vorgemerkt",
  };

  const service = capturingFetch();
  const outcome = await sendTo(db, sub, payload, VAPID, service.fetch);
  assert.equal(outcome.ok, true);

  const sent = service.captured[0]!;
  const recovered = JSON.parse(
    decrypt(sent.body, browser.privateKey, unb64u(browser.auth)),
  ) as PushPayload;

  // What Chrome would hand the service worker, byte for byte.
  assert.deepEqual(recovered, payload);
  // Umlauts survive the trip: the payload is UTF-8, not ASCII.
  assert.ok(recovered.body.includes("·"));
});

test("German text with umlauts round-trips intact", async () => {
  const db = freshDb();
  const browser = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: browser.p256dh,
    auth: browser.auth,
  });

  const payload: PushPayload = {
    title: "Tagesüberblick",
    body: "Straßenfest, Märchenstunde und Grüße aus Münsingen",
    path: "/termine",
    tag: "tagesueberblick",
    kind: "tagesueberblick",
  };

  const service = capturingFetch();
  await sendTo(db, sub, payload, VAPID, service.fetch);
  assert.deepEqual(
    JSON.parse(decrypt(service.captured[0]!.body, browser.privateKey, unb64u(browser.auth))),
    payload,
  );
});

test("the request carries the headers a push service requires", async () => {
  const db = freshDb();
  const browser = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: browser.p256dh,
    auth: browser.auth,
  });

  const service = capturingFetch();
  await sendTo(db, sub, { title: "x", body: "y", kind: "test" }, VAPID, service.fetch);

  const { headers, body } = service.captured[0]!;
  assert.equal(headers["content-encoding"], "aes128gcm");
  assert.equal(headers["content-type"], "application/octet-stream");
  assert.equal(headers["ttl"], String(12 * 60 * 60));
  assert.match(headers["authorization"] ?? "", /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  // RFC 8291 §4: a push service need not accept more than 4096 octets.
  assert.ok(body.length <= 4096, `body was ${body.length} octets`);
});

test("every send uses a fresh salt and ephemeral key", async () => {
  const db = freshDb();
  const browser = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: browser.p256dh,
    auth: browser.auth,
  });

  const service = capturingFetch();
  const payload: PushPayload = { title: "x", body: "y", kind: "test" };
  await sendTo(db, sub, payload, VAPID, service.fetch);
  await sendTo(db, sub, payload, VAPID, service.fetch);

  const [first, second] = service.captured;
  assert.notDeepEqual(first!.body.subarray(0, 16), second!.body.subarray(0, 16), "salt");
  assert.notDeepEqual(first!.body.subarray(21, 86), second!.body.subarray(21, 86), "keyid");
  // Both must still decrypt, which is what proves the freshness did not break anything.
  for (const sent of service.captured) {
    assert.deepEqual(
      JSON.parse(decrypt(sent.body, browser.privateKey, unb64u(browser.auth))),
      payload,
    );
  }
});

test("a 404 removes the subscription just as a 410 does", async () => {
  for (const status of [404, 410]) {
    const db = freshDb();
    const browser = fakeBrowser();
    const sub = subscribe(db, HOUSEHOLD_USER_ID, {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      p256dh: browser.p256dh,
      auth: browser.auth,
    });

    const outcome = await sendTo(
      db,
      sub,
      { title: "x", body: "y", kind: "test" },
      VAPID,
      capturingFetch(status).fetch,
    );

    assert.equal(outcome.ok, false);
    assert.equal(outcome.gone, true);
    assert.equal(
      (db.prepare("SELECT count(*) n FROM push_subscription").get() as { n: number }).n,
      0,
      `${status} must delete the row`,
    );
  }
});

test("a 500 keeps the subscription and counts the failure", async () => {
  const db = freshDb();
  const browser = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: browser.p256dh,
    auth: browser.auth,
  });

  const outcome = await sendTo(
    db,
    sub,
    { title: "x", body: "y", kind: "test" },
    VAPID,
    capturingFetch(500).fetch,
  );

  assert.equal(outcome.ok, false);
  assert.equal(outcome.gone, false);
  const row = db
    .prepare("SELECT fail_count FROM push_subscription WHERE id = ?")
    .get(sub.id) as { fail_count: number };
  assert.equal(row.fail_count, 1, "a push service's own outage is not the phone's fault");
});

test("a network failure is survived rather than thrown", async () => {
  const db = freshDb();
  const browser = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: browser.p256dh,
    auth: browser.auth,
  });

  const dead = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;

  const result = await fanOut(db, [sub], { title: "x", body: "y", kind: "test" }, VAPID, dead);
  assert.deepEqual(result, { sent: 0, failed: 1, removed: 0 });
});

test("one dead phone does not stop the other one being told", async () => {
  const db = freshDb();
  const a = fakeBrowser();
  const b = fakeBrowser();
  const subA = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/aaa",
    p256dh: a.p256dh,
    auth: a.auth,
  });
  const subB = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/bbb",
    p256dh: b.p256dh,
    auth: b.auth,
  });

  const impl = (async (url: string | URL) =>
    new Response(null, { status: String(url).endsWith("aaa") ? 410 : 201 })) as unknown as typeof fetch;

  const result = await fanOut(db, [subA, subB], { title: "x", body: "y", kind: "test" }, VAPID, impl);
  assert.deepEqual(result, { sent: 1, failed: 0, removed: 1 });
});

test("a hanging phone does not hold up the others, and no more than eight are asked at once", async () => {
  const db = freshDb();
  const b = fakeBrowser();
  const one = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/0", p256dh: b.p256dh, auth: b.auth,
  });
  const subs = Array.from({ length: 20 }, (_, i) => ({ ...one, endpoint: `https://fcm.googleapis.com/fcm/send/${i}` }));
  let release = (): void => {};
  const hanging = new Promise<void>((resolve) => (release = resolve));
  let open = 0;
  let most = 0;
  let done = 0;
  const impl = (async (url: string | URL) => {
    most = Math.max(most, ++open);
    if (String(url).endsWith("/0")) await hanging;
    else await new Promise((resolve) => setImmediate(resolve));
    open--;
    // Everybody else has been served while the first is still hanging: let it go.
    if (++done === 19) release();
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const result = await fanOut(db, subs, { title: "x", body: "y", kind: "test" }, VAPID, impl);
  assert.deepEqual(result, { sent: 20, failed: 0, removed: 0 });
  assert.equal(most, 8);
});

test("a subscription is dropped after failing on many occasions, never over one outage", () => {
  const db = freshDb();
  const b = fakeBrowser();
  const { id } = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: b.p256dh, auth: b.auth,
  });
  const HOUR = 3_600_000;
  const rows = () => (db.prepare("SELECT count(*) n FROM push_subscription").get() as { n: number }).n;

  // A push service down for five hours, retried every minute, is one occasion.
  for (let minute = 0; minute < 300; minute++) assert.equal(recordRefusal(db, id, minute * 60_000), false);
  assert.equal(rows(), 1);

  // One success starts the count again.
  recordSuccess(db, id);
  for (let i = 1; i < MAX_FAILURES; i++) assert.equal(recordRefusal(db, id, i * 24 * HOUR), false);
  assert.equal(rows(), 1);
  assert.equal(recordRefusal(db, id, MAX_FAILURES * 24 * HOUR), true);
  assert.equal(rows(), 0);
});

test("only a refusal of the address itself counts against a phone, whatever an old row had counted", async (t) => {
  const db = freshDb();
  const b = fakeBrowser();
  const sub = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/a", p256dh: b.p256dh, auth: b.auth,
  });
  db.prepare("UPDATE push_subscription SET fail_count = 300").run();
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-09-01T10:00:00Z") });
  /** The next `times` days' reminders, each answered with `status` (0: no answer at all). */
  const days = async (status: number, times: number): Promise<number> => {
    let removed = 0;
    for (let i = 0; i < times; i++) {
      t.mock.timers.tick(24 * 60 * 60 * 1000);
      const impl = (async () => {
        if (status === 0) throw new Error("no network");
        return new Response("no", { status });
      }) as unknown as typeof fetch;
      removed += (await fanOut(db, [sub], { title: "x", body: "y", kind: "test" }, VAPID, impl)).removed;
    }
    return removed;
  };

  for (const ours of [0, 401, 403, 429, 503]) assert.equal(await days(ours, MAX_FAILURES + 1), 0, String(ours));
  assert.equal(await days(400, MAX_FAILURES - 1), 0);
  assert.equal(await days(400, 1), 1);
  assert.equal(listSubscriptions(db, HOUSEHOLD_USER_ID).length, 0);
});

test("only the browsers' own push services can be registered", () => {
  const db = freshDb();
  const b = fakeBrowser();
  const register = (endpoint: string) =>
    subscribe(db, HOUSEHOLD_USER_ID, { endpoint, p256dh: b.p256dh, auth: b.auth });

  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://jmt17.google.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://db5p.notify.windows.com/w/?token=abc",
  ]) {
    assert.equal(register(endpoint).endpoint, endpoint);
  }
  for (const endpoint of [
    "",
    "not a url",
    "https://192.168.1.1/admin",
    "https://[::1]/",
    "https://localhost/",
    "https://example.com/push",
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://fcm.googleapis.com@192.168.1.1/",
    "https://user:pw@fcm.googleapis.com/",
    "https://fcm.googleapis.com.example.com/",
    "https://evilpush.apple.com/",
    "https://evil-notify.windows.com/",
  ]) {
    assert.throws(() => register(endpoint), SubscriptionError, endpoint);
  }
});

test("a stored address outside the list is skipped and named by host only; the others are served", async (t) => {
  const db = freshDb();
  const b = fakeBrowser();
  const good = subscribe(db, HOUSEHOLD_USER_ID, {
    endpoint: "https://fcm.googleapis.com/fcm/send/good", p256dh: b.p256dh, auth: b.auth,
  });
  db.prepare(
    `INSERT INTO push_subscription (user_id, endpoint, p256dh, auth, created_at, last_seen_at)
     VALUES (?, 'https://192.168.1.1:8443/secret-path', ?, ?, '2026-09-01', '2026-09-01'),
            (?, 'secret nonsense', ?, ?, '2026-09-01', '2026-09-01')`,
  ).run(HOUSEHOLD_USER_ID, b.p256dh, b.auth, HOUSEHOLD_USER_ID, b.p256dh, b.auth);
  const warn = t.mock.method(console, "warn", () => {});

  const asked: string[] = [];
  const impl = (async (url: string | URL, init: RequestInit) => {
    asked.push(String(url));
    assert.equal(init.redirect, "error", "a redirect could point anywhere");
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const result = await fanOut(
    db, listSubscriptions(db, HOUSEHOLD_USER_ID), { title: "x", body: "y", kind: "test" }, VAPID, impl,
  );

  assert.deepEqual(result, { sent: 1, failed: 2, removed: 0 });
  assert.deepEqual(asked, [good.endpoint]);
  const log = warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
  assert.match(log, /192\.168\.1\.1:8443 is not a known push service/);
  assert.doesNotMatch(log, /secret/);
});

test("an account keeps at most ten phones, and the one just registered is among them", () => {
  const db = freshDb();
  const b = fakeBrowser();
  for (let i = 0; i < MAX_SUBSCRIPTIONS + 5; i++) {
    subscribe(db, HOUSEHOLD_USER_ID, {
      endpoint: `https://fcm.googleapis.com/fcm/send/${i}`, p256dh: b.p256dh, auth: b.auth,
    });
  }
  const kept = listSubscriptions(db, HOUSEHOLD_USER_ID).map((s) => s.endpoint);
  assert.equal(kept.length, MAX_SUBSCRIPTIONS);
  assert.ok(kept.includes(`https://fcm.googleapis.com/fcm/send/${MAX_SUBSCRIPTIONS + 4}`));
  assert.ok(!kept.includes("https://fcm.googleapis.com/fcm/send/0"), "the one seen longest ago went");
});
