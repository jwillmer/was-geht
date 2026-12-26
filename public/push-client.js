/**
 * The browser half of notifications: register the worker, subscribe, carry the three toggles.
 *
 * Deliberately OUTSIDE `js/`, which belongs to the front end proper. This file owns the Push
 * API and nothing else; the interface — the bell, the counter, the tray, the three switches —
 * calls into `window.wgPush` and never touches `navigator.serviceWorker` itself.
 *
 * Everything here is idempotent and safe to call on every page load.
 */
(() => {
  "use strict";

  const api = {};
  /** Cached so the toggles can be rendered without asking the push service again. */
  let current = null;
  /** The server's last answer about push. The key does not change while a page is open. */
  let known = null;
  /** The worker's registration. Kept, because `ready` alone waits for ever when it failed. */
  let registering = null;

  const supported = () =>
    "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  /**
   * Why push is unavailable, in the household's words, or null when it is available.
   *
   * THE ORIGIN IS CHECKED BEFORE THE BROWSER, and the order is the whole point. Outside a
   * secure context `navigator.serviceWorker` is simply not there, so `supported()` is false
   * and the honest-looking message is "this browser cannot do notifications" — which is
   * wrong, and wrong in a way that sends somebody looking for a different phone. The same
   * phone works perfectly on the https address.
   *
   * This matters here specifically because both doors stay open: the reverse proxy serves
   * `https://…` and the published port stays reachable as `http://192.168.x.x:8735` on the
   * home wifi. Opening the bookmark that happens to be the LAN one is an ordinary mistake,
   * and it should read as one.
   */
  const unavailable = () => {
    if (!window.isSecureContext) {
      return "Diese Seite ist über http geöffnet. Benachrichtigungen brauchen die https-Adresse "
        + "— dasselbe Telefon kann es dort.";
    }
    if (!supported()) return "Dieser Browser kann keine Benachrichtigungen empfangen.";
    return null;
  };

  const json = async (url, options) => {
    const res = await fetch(url, options);
    if (!res.ok) {
      const err = new Error(`${options?.method ?? "GET"} ${url} -> ${res.status}`);
      // Carried so a caller can tell "this server has never heard of my endpoint" (404, which
      // is recoverable by registering again) from every other failure (which is not).
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  };

  /**
   * One registration change at a time, in the order the switches were tapped.
   *
   * WITHOUT THIS, A DOUBLE TAP LEAVES THE SWITCH AND THE SERVER DISAGREEING. The first tap on
   * an unregistered phone calls `doSubscribe`, which blocks on the permission dialog — a wait
   * with no upper bound, because a human is looking at it. A second tap meanwhile finds no
   * subscription yet, so it is a no-op that resolves immediately; the switch renders OFF. The
   * dialog is then granted and the FIRST call proceeds with the toggle map it captured before
   * the second tap existed, and POSTs it. The screen says off; the phone buzzes.
   *
   * Queueing makes the second tap wait for the first to finish. It then finds the
   * subscription the first one created and PATCHes the toggles as they stand now, which is
   * the state the switch is showing. Eventually consistent, and consistent with the screen.
   *
   * The chain continues past a rejection — `catch` on the stored promise, not on the returned
   * one — so one refused permission does not wedge every later tap.
   */
  let queue = Promise.resolve();
  const serial = (run) => {
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  };

  const post = (url, body) =>
    json(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  /** base64url from the server, raw bytes for `applicationServerKey`. */
  function keyBytes(value) {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  /**
   * A name for this handset, so "Jans Handy" can be switched off without guessing.
   *
   * The user agent string is the only thing a browser will say about the device, and it is a
   * poor name. It is stored once per phone and can be replaced by the interface later.
   */
  function deviceLabel() {
    try {
      const saved = localStorage.getItem("wg.device");
      if (saved) return saved;
    } catch {
      /* private mode: fall through to the guess */
    }
    const ua = navigator.userAgent;
    const guess = /iPhone/.test(ua)
      ? "iPhone"
      : /iPad/.test(ua)
        ? "iPad"
        : /Android/.test(ua)
          ? "Android-Handy"
          : "Browser";
    try {
      localStorage.setItem("wg.device", guess);
    } catch {
      /* nothing to do; the label is a convenience */
    }
    return guess;
  }

  const registration = () => Promise.resolve(registering).then(() => navigator.serviceWorker.ready);

  /**
   * What the notification screen needs to render itself.
   *
   * Answers honestly in every unhappy case rather than throwing: push may be unsupported by
   * the browser, unconfigured on the server, blocked by the user, or simply not set up on
   * this phone yet, and the interface says something different for each.
   */
  api.state = async function state() {
    const why = unavailable();
    // Asked first: a phone that could do it with the app on its home screen is told so only when
    // this server sends anything at all.
    const config = known = await json("/api/push/config");
    if (why) {
      return {
        supported: false, enabled: config.enabled, permission: "unsupported", subscribed: false,
        secureOrigin: window.isSecureContext, reason: why,
      };
    }
    const reg = await registration();
    const subscription = await reg.pushManager.getSubscription();

    current = subscription;
    let toggles = null;
    if (subscription) {
      const known = await json("/api/push/subscriptions");
      const mine = known.subscriptions.find((s) => s.endpoint === subscription.endpoint);
      toggles = mine ? mine.toggles : null;
    }

    return {
      supported: true,
      enabled: config.enabled,
      secureOrigin: config.secureOrigin,
      permission: Notification.permission,
      subscribed: Boolean(subscription) && Boolean(toggles),
      kinds: config.kinds,
      toggles,
    };
  };

  /**
   * The work of `api.subscribe`. What `state()` heard from the server is used again, so that
   * nothing is waited for between the tap and the permission prompt.
   */
  async function doSubscribe(toggles) {
    const why = unavailable();
    if (why) throw new Error(why);

    const config = known?.enabled ? known : known = await json("/api/push/config");
    if (!config.enabled) throw new Error("Auf dem Server sind keine Push-Schlüssel hinterlegt.");
    // The server answers this from the request rather than from a fixed setting, so it is a
    // second opinion about the same origin `isSecureContext` just reported on, not a
    // deployment-wide claim. Kept as a belt-and-braces check: if the two ever disagree,
    // refusing is the safe direction.
    if (!config.secureOrigin) throw new Error("Benachrichtigungen brauchen die https-Adresse.");

    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Benachrichtigungen wurden nicht erlaubt.");

    const reg = await registration();
    // Held separately from `subscription` because the rollback below turns on which of the two
    // this is: one we just created may be destroyed, one that was already there may not.
    const existing = await reg.pushManager.getSubscription();
    const subscription = existing || (await reg.pushManager.subscribe({
      // Required by Chrome: every push must result in something the user can see. This
      // app has no use for a silent push anyway.
      userVisibleOnly: true,
      applicationServerKey: keyBytes(config.publicKey),
    }));

    const body = subscription.toJSON();
    try {
      const saved = await post("/api/push/subscribe", {
        endpoint: body.endpoint,
        keys: body.keys,
        deviceLabel: deviceLabel(),
        ...(toggles ? { toggles } : {}),
      });
      // ONLY NOW. Setting `current` before the POST was confirmed left the browser holding a
      // real subscription the server had never recorded — and browsers persist those across
      // reloads, so every later call found a subscription, took the PATCH branch, and got a
      // 404 forever with no way back. One dropped request stranded the phone permanently.
      current = subscription;
      return saved.subscription;
    } catch (err) {
      // Undo our half so the two sides agree again. Only what THIS call created: a
      // subscription that was already there belongs to a registration that may well be fine,
      // and destroying it would turn a failed toggle into a broken phone.
      if (!existing) await subscription.unsubscribe().catch(() => {});
      current = null;
      throw err;
    }
  }

  /**
   * Ask for permission and register this phone.
   *
   * MUST be called from a click. Chrome ignores a permission request that did not come from a
   * gesture, and iOS refuses it outright — so this belongs behind the bell or behind the
   * switch, never on page load.
   */
  api.subscribe = (toggles) => serial(() => doSubscribe(toggles));

  /** Stop notifications on this phone, on both sides. */
  api.unsubscribe = () => serial(async () => {
    if (!supported()) return false;
    const reg = await registration();
    const subscription = await reg.pushManager.getSubscription();
    if (!subscription) return false;

    await post("/api/push/unsubscribe", { endpoint: subscription.endpoint }).catch(() => {});
    await subscription.unsubscribe();
    current = null;
    return true;
  });

  async function doSetToggles(kinds, { register = false } = {}) {
    const why = unavailable();
    if (why) throw new Error(why);
    const subscription = current || (await (await registration()).pushManager.getSubscription());

    // FIRST SWITCH ON THIS PHONE. Nothing is registered yet, and a toggle has nowhere to hang
    // until an endpoint exists — so the switch itself is what registers the device. This is
    // the only caller `subscribe` has, and it is a legitimate one: `prefRow` calls in from a
    // click, which is the gesture Chrome and iOS require for the permission ask.
    //
    // `register` is the caller saying the switch went ON. It cannot be inferred from `kinds`,
    // which is the whole map and starts out all-true: switching one OFF would still leave the
    // others set, and asking for notification permission because somebody turned something
    // off is the wrong way round. An unregistered phone with a switch going off is already
    // telling the truth, so that stays a no-op.
    if (!subscription) {
      if (!register) return null;
      return doSubscribe(kinds);
    }
    // Registered once, but the permission is gone: the server would take the switch, and the phone
    // would stay silent. So this asks again, or fails.
    if (register && Notification.permission !== "granted") return doSubscribe(kinds);

    try {
      const saved = await json("/api/push/toggles", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint, ...kinds }),
      });
      return saved.subscription;
    } catch (err) {
      if (err.status !== 404) throw err;
      // The browser has an endpoint this server has never heard of. Recoverable, and worth
      // recovering from rather than reporting: it is what a lost registration POST leaves
      // behind, and it is also what happens if the database is ever restored from a backup
      // taken before this phone registered. Re-register instead of handing the family a 404.
      current = null;
      return doSubscribe(kinds);
    }
  }

  /**
   * Turn one or more of the kinds on or off for this phone.
   *
   * `kinds` is a subset of { vorgemerkt, tagesueberblick, neu }. Anything not named is left as
   * it was, so a single switch does not reset the others.
   */
  api.setToggles = (kinds, options) => serial(() => doSetToggles(kinds, options));

  /** Today's messages, for the tray. Older ones are not kept. */
  api.notifications = () => json("/api/notifications").then((r) => r.items);

  /** The bell, per event. */
  api.bookmarks = () => json("/api/bookmarks");
  api.bookmark = (eventId) => post(`/api/events/${eventId}/bookmark`, {});
  api.unbookmark = (eventId) =>
    json(`/api/events/${eventId}/bookmark`, { method: "DELETE" });

  /** Sends one test notification to every registered phone. */
  api.test = () => post("/api/push/test", {});

  window.wgPush = api;

  if (!supported()) return;

  registering = navigator.serviceWorker.register("/sw.js");
  registering.catch((err) => {
    // A failure here is almost always the same thing: the page is not on a secure origin, so
    // the API does not exist. Worth saying out loud rather than failing silently.
    console.warn("service worker registration failed", err);
  });

  /**
   * A tap on a notification, when the app was already open.
   *
   * The worker cannot route the front end, so it posts the path and the app decides. Re-fired
   * as a DOM event so the interface can listen for one thing and not know about workers.
   */
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type !== "navigate") return;
    window.dispatchEvent(new CustomEvent("wg:navigate", { detail: { path: event.data.path } }));
  });
})();
