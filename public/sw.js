/**
 * The service worker: the only thing that can show a notification when the app is closed.
 *
 * DELIBERATELY NO `fetch` HANDLER, AND THAT IS NOT AN OMISSION. This worker exists to receive
 * push messages, nothing else. A caching fetch handler would put a second, invisible copy of
 * the front end in front of every request, and the failure mode — a phone quietly running
 * last week's JavaScript against this week's API, with a hard refresh as the only cure — is
 * a bad trade for an app that is only ever used on the home wifi a few metres from the
 * machine serving it. Chrome has not required a fetch handler for installability for years.
 *
 * Offline support, if it is ever wanted, is a deliberate piece of work with a versioned cache
 * and a cache-busting story, not a handler added here in passing.
 */

// Take over as soon as a new version is deployed. Without these two the family would keep
// the previous worker until every tab was closed, which on a phone is approximately never.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

/**
 * A push message arrived.
 *
 * The payload is the JSON the server encrypted; see PushPayload in src/push/send.ts. Nothing
 * is invented here — if the payload cannot be read, the worker shows the app's name and
 * nothing more rather than composing a message the server did not send.
 */
self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }

  const title = payload.title || "Wohin heute?";
  const options = {
    body: payload.body || "",
    icon: "/icons/icon-192.png",
    badge: "/icons/badge-96.png",
    // Replaces rather than stacks: a reminder re-sent after a failed delivery should not
    // appear twice in the tray.
    tag: payload.tag || payload.kind || "was-geht",
    renotify: true,
    lang: "de",
    // `path` is relative on purpose — see the comment on PushPayload.path. Resolving it here
    // against this worker's own origin is what makes a stored notification survive a change
    // of domain.
    data: { path: payload.path || "/", kind: payload.kind || null },
  };

  // waitUntil keeps the worker alive until the notification is actually on screen; without
  // it the browser may kill the worker first and the push is silently dropped.
  event.waitUntil(self.registration.showNotification(title, options));
});

/**
 * A tap on a notification: land on the thing it was about.
 *
 * Prefers an existing window over a new one. A family that already has the app open should
 * not end up with two copies of it, and `navigate()` on a focused client is what turns the
 * reminder into "the Termin is now on screen" rather than "the app is now open".
 */
self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const target = new URL(event.notification.data?.path || "/", self.location.origin);

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      for (const client of clients) {
        if (new URL(client.url).origin !== target.origin) continue;
        await client.focus();
        // Not every browser implements navigate() on a WindowClient; falling back to a
        // message lets the front end route itself.
        if ("navigate" in client) {
          try {
            await client.navigate(target.href);
            return;
          } catch {
            /* fall through to the message */
          }
        }
        client.postMessage({ type: "navigate", path: target.pathname + target.search });
        return;
      }

      await self.clients.openWindow(target.href);
    })(),
  );
});

/**
 * The browser rotated this subscription.
 *
 * Chrome fires this when a subscription expires or is refreshed. Without handling it the old
 * endpoint simply stops working and the phone goes quiet with no error anywhere — the exact
 * failure that is hardest to notice, because nothing appears to be wrong until a reminder
 * does not arrive.
 */
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const config = await fetch("/api/push/config").then((r) => r.json());
      if (!config.enabled || !config.publicKey) return;

      const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(config.publicKey),
      });

      const body = subscription.toJSON();
      // The new address keeps the switches of the old one. Without any the server would turn
      // everything on, so where they cannot be read only the reminder stays.
      const old = event.oldSubscription?.endpoint;
      const known = old
        ? await fetch("/api/push/subscriptions").then((r) => r.json()).catch(() => null)
        : null;
      const toggles = known?.subscriptions?.find((s) => s.endpoint === old)?.toggles
        ?? { vorgemerkt: true, tagesueberblick: false, neu: false };
      // The old endpoint is dead; tell the server so it is not retried until a push service
      // eventually answers 410.
      if (event.oldSubscription) {
        await fetch("/api/push/unsubscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: event.oldSubscription.endpoint }),
        }).catch(() => {});
      }

      await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, toggles }),
      });
    })(),
  );
});

/** The VAPID public key arrives as base64url; `applicationServerKey` wants raw bytes. */
function base64UrlToUint8Array(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
