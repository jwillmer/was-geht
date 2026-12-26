/**
 * The browser half of notifications, driven through the interleavings that broke it.
 *
 * `public/push-client.js` is not a module — it is an IIFE that hangs itself off `window` — so
 * it is loaded here into a `node:vm` context with the handful of browser globals it touches
 * stubbed out. That is worth the small amount of scaffolding: every bug this file has had has
 * been a promise-ordering bug between three pieces of state that must agree — what the browser
 * holds, what the server recorded, and what the switch on the screen says — and none of those
 * are reachable from a unit test of anything smaller.
 *
 * The two scenarios below are regressions, both found by review after the first fix landed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = readFileSync(
  join(fileURLToPath(import.meta.url), "../../../public/push-client.js"),
  "utf8",
);

type Server = { toggles: Record<string, boolean> | null; endpoints: Set<string> };

type Harness = {
  wgPush: any;
  server: Server;
  /** Grants the permission dialog, now and for any later one. */
  grant: () => void;
  /** Refuses whatever dialog is open. */
  deny: () => void;
  /** How many times the browser was asked to create a subscription. */
  subscribeCalls: () => number;
  /** Whether the browser currently holds one. */
  browserHasSubscription: () => boolean;
  /** Fail the next N calls to this path. */
  failNext: (path: string, times: number) => void;
  /** What was fetched, in order. */
  fetched: string[];
};

/**
 * A context with just enough browser to run the file.
 *
 * `fetch` is a small router rather than a mock library, so the assertions are about what the
 * server ends up holding rather than about which calls were made in which order — the latter
 * is what the implementation is free to change.
 */
function harness({ secureContext = true } = {}): Harness {
  const server: Server = { toggles: null, endpoints: new Set() };
  const ENDPOINT = "https://push.example/abc";

  let subscribeCalls = 0;
  const fetched: string[] = [];
  let held: any = null;
  const failures = new Map<string, number>();

  // The permission dialog, as a latch rather than a one-shot callback. `grant()` is called
  // from the test at a point where the dialog may not be open yet — `doSubscribe` fetches the
  // config first — so granting has to be a state the next request honours, not a resolve of
  // something that has to already exist. Getting this wrong hangs rather than fails.
  let verdict: string | null = null;
  let waiting: Array<(v: string) => void> = [];
  const answer = (given: string) => {
    verdict = given;
    const pending = waiting;
    waiting = [];
    for (const resolve of pending) resolve(given);
  };

  const subscription = () => ({
    endpoint: ENDPOINT,
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: async () => {
      held = null;
      return true;
    },
  });

  const pushManager = {
    getSubscription: async () => held,
    subscribe: async () => {
      subscribeCalls += 1;
      held = subscription();
      return held;
    },
  };

  const fetchImpl = async (url: string, options?: { method?: string; body?: string }) => {
    const path = String(url);
    fetched.push(path);
    const left = failures.get(path) ?? 0;
    if (left > 0) {
      failures.set(path, left - 1);
      throw new Error("network down");
    }
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

    if (path === "/api/push/config") {
      return ok({ enabled: true, publicKey: "QQ", kinds: [], secureOrigin: true });
    }
    if (path === "/api/push/subscribe") {
      const body = JSON.parse(options!.body!);
      server.endpoints.add(body.endpoint);
      server.toggles = body.toggles ?? null;
      return ok({ subscription: { endpoint: body.endpoint, toggles: server.toggles } });
    }
    if (path === "/api/push/toggles") {
      const body = JSON.parse(options!.body!);
      // The real server answers 404 for an endpoint it has no row for. That branch is the
      // whole point of one of the tests below.
      if (!server.endpoints.has(body.endpoint)) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      const { endpoint, ...kinds } = body;
      server.toggles = { ...server.toggles, ...kinds };
      return ok({ subscription: { endpoint, toggles: server.toggles } });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    fetch: fetchImpl,
    atob: (b64: string) => Buffer.from(b64, "base64").toString("binary"),
    Notification: {
      permission: "default",
      requestPermission: () =>
        new Promise<string>((resolve) => {
          if (verdict) resolve(verdict);
          else waiting.push(resolve);
        }),
    },
    PushManager: function PushManager() {},
    navigator: {
      userAgent: "test",
      serviceWorker: {
        register: async () => ({ pushManager }),
        ready: Promise.resolve({ pushManager }),
        addEventListener: () => {},
      },
    },
  };
  sandbox["window"] = sandbox;
  sandbox["self"] = sandbox;
  sandbox["globalThis"] = sandbox;
  sandbox["isSecureContext"] = secureContext;
  sandbox["CustomEvent"] = class {};
  sandbox["dispatchEvent"] = () => {};

  const ctx = createContext(sandbox);
  runInContext(SOURCE, ctx);

  return {
    wgPush: (sandbox as any).wgPush,
    server,
    grant: () => answer("granted"),
    deny: () => answer("denied"),
    subscribeCalls: () => subscribeCalls,
    browserHasSubscription: () => held !== null,
    failNext: (path, times) => failures.set(path, times),
    fetched,
  };
}

test("a second tap during the permission dialog does not lose to a stale toggle map", async () => {
  // THE REGRESSION. Tap one switch on, and while the permission dialog is still open, tap it
  // off again. The first call captured `{vorgemerkt: true}` before the second tap existed; if
  // the two are allowed to run concurrently the second resolves immediately as a no-op (there
  // is no subscription yet), the switch renders OFF, and then the first call registers with
  // its stale `true`. The screen says off and the phone buzzes.
  const h = harness();

  const tapOn = h.wgPush.setToggles({ vorgemerkt: true }, { register: true });
  const tapOff = h.wgPush.setToggles({ vorgemerkt: false }, { register: false });

  h.grant();
  await Promise.all([tapOn, tapOff]);

  assert.equal(
    h.server.toggles?.["vorgemerkt"],
    false,
    "the server must end up agreeing with the switch the family is looking at",
  );
});

test("a failed registration POST does not strand the phone", async () => {
  // `pushManager.subscribe()` succeeds and the POST that records it does not. The browser
  // keeps push subscriptions across reloads, so leaving that one in place meant every later
  // call found it, took the PATCH branch, and got a 404 for ever.
  const h = harness();
  h.failNext("/api/push/subscribe", 1);

  const first = h.wgPush.setToggles({ vorgemerkt: true }, { register: true });
  h.grant();
  await assert.rejects(first, /network down/);

  assert.equal(h.browserHasSubscription(), false, "our half must be rolled back");
  assert.equal(h.server.endpoints.size, 0);

  // And the next tap works rather than inheriting a broken state.
  const second = h.wgPush.setToggles({ vorgemerkt: true }, { register: true });
  h.grant();
  await second;

  assert.equal(h.server.toggles?.["vorgemerkt"], true);
  assert.equal(h.subscribeCalls(), 2, "it registered again rather than reusing a dead endpoint");
});

test("an endpoint the server has never heard of re-registers instead of reporting 404", async () => {
  // What a restored backup looks like from the phone: the browser still holds a valid
  // subscription, the server has no row for it. Recoverable, so recover.
  const h = harness();

  const first = h.wgPush.setToggles({ vorgemerkt: true }, { register: true });
  h.grant();
  await first;

  h.server.endpoints.clear();
  h.server.toggles = null;

  const second = h.wgPush.setToggles({ vorgemerkt: false }, { register: false });
  h.grant();
  await second;

  assert.equal(h.server.toggles?.["vorgemerkt"], false, "re-registered with the current toggles");
  assert.equal(h.server.endpoints.size, 1);
});

test("switching off on an unregistered phone asks for no permission", async () => {
  // An unregistered phone with a switch going off is already telling the truth. Prompting for
  // notification permission because somebody turned something OFF is the wrong way round.
  const h = harness();
  assert.equal(await h.wgPush.setToggles({ vorgemerkt: false }, { register: false }), null);
  assert.equal(h.subscribeCalls(), 0);
  assert.equal(h.server.endpoints.size, 0);
});

test("a refused permission does not wedge every later tap", async () => {
  // The queue must continue past a rejection, or one "Blockieren" in the permission dialog
  // leaves the switches dead until the page is reloaded.
  const h = harness();

  const refused = h.wgPush.setToggles({ vorgemerkt: true }, { register: true });
  h.deny();
  await assert.rejects(refused, /nicht erlaubt/);

  const after = h.wgPush.setToggles({ neu: true }, { register: true });
  h.grant();
  await after;

  assert.equal(h.server.toggles?.["neu"], true, "the queue kept running after the refusal");
});

test("an http origin says so, rather than blaming the browser", async () => {
  // `serviceWorker` is simply absent outside a secure context, so the honest-looking message
  // is "this browser cannot" — which is wrong, and sends somebody looking for another phone.
  const h = harness({ secureContext: false });
  await assert.rejects(
    h.wgPush.setToggles({ vorgemerkt: true }, { register: true }),
    /https/,
  );
});

test("an address without https still hears whether this server sends anything at all", async () => {
  const state = await harness({ secureContext: false }).wgPush.state();
  assert.equal(state.supported, false);
  assert.equal(state.enabled, true);
});

test("once the page knows the server, nothing is loaded between the tap and the permission prompt", async () => {
  // Safari shows the prompt only while it still counts as the answer to a tap.
  const h = harness();
  await h.wgPush.state();
  const before = h.fetched.length;
  const tap = h.wgPush.setToggles({ vorgemerkt: true }, { register: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.fetched.slice(before), []);
  h.grant();
  await tap;
});

test("a phone whose push address changes keeps the switches it had", async () => {
  const run = async (list: unknown) => {
    const sent: any[] = [];
    let changed: any;
    const sandbox: any = {
      URL, atob: (b64: string) => Buffer.from(b64, "base64").toString("binary"),
      caches: {},
      fetch: async (url: string, options?: { body?: string }) => {
        if (url === "/api/push/subscribe") sent.push(JSON.parse(options!.body!));
        return { ok: true, json: async () => url === "/api/push/config" ? { enabled: true, publicKey: "QQ" } : list };
      },
      registration: { pushManager: { subscribe: async () => ({ toJSON: () => ({ endpoint: "https://push.example/new" }) }) } },
      addEventListener: (name: string, fn: any) => { if (name === "pushsubscriptionchange") changed = fn; },
      location: { origin: "https://app.example" },
    };
    sandbox.self = sandbox;
    runInContext(readFileSync(join(fileURLToPath(import.meta.url), "../../../public/sw.js"), "utf8"), createContext(sandbox));
    let done: Promise<void> | undefined;
    changed({ oldSubscription: { endpoint: "https://push.example/old" }, waitUntil: (p: Promise<void>) => { done = p; } });
    await done;
    return sent[0].toggles;
  };
  const had = { vorgemerkt: false, tagesueberblick: true, neu: false };
  assert.deepEqual({ ...await run({ subscriptions: [{ endpoint: "https://push.example/old", toggles: had }] }) }, had);
  assert.deepEqual({ ...await run({ subscriptions: [] }) }, { vorgemerkt: true, tagesueberblick: false, neu: false });
});

test("a phone whose permission is gone does not switch on in silence", async () => {
  const h = harness();
  const first = h.wgPush.setToggles({ vorgemerkt: false, neu: true }, { register: true });
  h.grant();
  await first;
  h.deny();
  await assert.rejects(h.wgPush.setToggles({ vorgemerkt: true }, { register: true }), /nicht erlaubt/);
  assert.equal(h.server.toggles?.["vorgemerkt"], false);
});
