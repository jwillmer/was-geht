# Notifications

An OS-level notification that arrives when the app is closed. The headline behaviour: putting
the bell on a Termin schedules a reminder at **18:00 the evening before**.

## What this assumes about the deployment

The app must be served to the phones over **HTTPS**. Service Workers and the Push API do not
exist outside a secure context, so on a plain `http://` address in the home network none of the
APIs this feature is built on are even defined, and no permission prompt will ever appear.
The origin is read once from `APP_ORIGIN` and is used only to warn at startup when it is not
secure — nothing in the request path depends on it, because every deep link is relative and
the service worker resolves it against whatever origin is actually serving it. The one thing
the application cannot check for itself: **the name must resolve, from the phones, to the
machine running this container.** TLS termination, certificates and DNS belong to
whoever runs the server; see `docs/deployment.md`.

## The three kinds

The notification screen has three switches. They are stored per subscription — per handset —
because "does this phone buzz" is the one piece of notification state that is legitimately
per device. What is *bookmarked* is shared across the household (ADR 0003).

| Toggle | When | Built from |
|---|---|---|
| **Vorgemerkte Termine** | 18:00 the evening before | `event_bookmark` joined to the event |
| **Tagesüberblick** | 08:00, only if something is on | `listEvents` for today |
| **Neue Termine** | when a harvest adds events | events not in `event_announced` |

### There was a fourth, and it was removed

**Wetterfenster is gone, and the reason is not technical.** The forecast is connected —
`src/core/weather.ts` reads Deutscher Wetterdienst open data through Bright Sky, `GET
/api/weather` serves it, and the start page shows it. Building the notification was never the
hard part.

What was missing was a rule saying which window is good enough to interrupt somebody for, and
that is a judgement about the family rather than about the sky. Asked directly, the answer was
that **the weather is for looking at in the app and nothing else** — the household already has
a weather app and does not want a second one buzzing. So the toggle was deleted rather than
left dead on the settings screen.

`wetterfenster` is no longer in `KINDS`. The **column stays** in `push_subscription`: dropping
it would be a migration that buys nothing, `SELECT` no longer reads it, and `readToggles`
whitelists `KINDS`, so a handset that still has the key in its stored preferences sends
something the server quietly ignores.

The same rule governs the other three. If nothing is on today, the Tagesüberblick is not sent
— not "keine Termine heute". A notification that says there is nothing to say is worse than
silence.

## How the 18:00 job survives a restart

A notification is identified by **what it is**, not by when it was computed. The dedupe key
for the reminder about event 412 on the 12th is `vorgemerkt:412:2026-09-12` whether it is
derived at 18:00:00 or at 18:04:59. Claiming that key is a `UNIQUE` insert into
`notification_log`, so exactly one attempt wins.

- **Must not re-send:** a restart recomputes the same key and the claim loses.
- **Must not skip:** a notification stays due for six hours after its moment, so a container
  that was down at 18:00 and came back at 18:05 still finds it due. Six hours also means a
  container that was off all night does *not* deliver a "morgen" reminder at seven the next
  morning, when it would be describing today and would simply be wrong.

Rows are kept for 30 days but the tray shows only today. That gap is deliberate: deleting
yesterday's reminder at midnight would free its dedupe key while the event is still ahead,
and it would fire a second time.

There is no browser-side alternative to a server timer. The Notification Triggers API —
`showTrigger: new TimestampTrigger(...)` — was specified, prototyped behind a flag, and never
shipped. Waking a closed page at a wall-clock time is something only the always-on container
can do.

## The cryptography, and why it is hand-rolled

Sending a push message needs a VAPID JWT (RFC 8292) for authorisation and an `aes128gcm`
encrypted payload (RFC 8291). Both are `node:crypto` work — ECDH on P-256, HKDF-SHA256,
AES-128-GCM, ES256 — so this adds **no dependency**, and the project's four-dependency
discipline is a stated value rather than an accident.

That is only defensible because it is checked against known-good vectors, which is what
`src/push/crypto.test.ts` and `src/push/send.test.ts` do:

- **RFC 8291 §5** — the published worked example, reproduced byte for byte, plus every
  intermediate in Appendix A asserted separately so a failure names the step that broke.
- **A round trip through an independently written receiver.** `send.test.ts` implements the
  *decrypting* half from the specification and recovers the payload using only a
  subscription's private key. Between the two there is no room for an implementation that is
  self-consistently wrong.

If those tests ever fail, the fix is to correct the code or adopt `web-push` — never to adjust
the expectations.

The VAPID **private** key is a credential. It lives in `.env`, which is git-ignored, is read
from the environment only, and is never logged or stored in the database. Rotating it
invalidates every existing subscription and all the phones must re-subscribe. The **public**
key is served from `/api/push/config`, which is what it is for: the browser passes it to
`pushManager.subscribe()`.

Leaving the keys unset is a supported state — the app runs, the screen says push is
unavailable, and nothing throws.

## Dead subscriptions

A `404` or `410` from a push service means the endpoint will never work again: the app was
removed, site data was cleared, the subscription expired. The row is deleted immediately
rather than retried forever. `pushsubscriptionchange` in the service worker handles the other
direction — the browser rotating a subscription — by re-registering, which is what stops a
phone from going quiet with no error anywhere.

## iOS

Chrome is the target and iOS was to be supported only if it fell out of a correct manifest.
It does, so it is:

- `display: standalone`, icons, name and theme colour in `manifest.webmanifest`
- `apple-touch-icon` and the `apple-mobile-web-app-*` meta tags in `index.html`, because iOS
  reads those for the Home Screen rather than the manifest's icons

**The one manual step iOS needs: Share → "Zum Home-Bildschirm".** On iOS, `PushManager` exists
*only* for a site added to the Home Screen (16.4+). Opened as a normal Safari tab there is no
push, and that is Apple's rule, not something this app can work around.

What was deliberately **not** built: Safari 18.4's Declarative Web Push, which delivers a
notification from a JSON payload with no service worker involved. It would be a second code
path — a different payload shape and a separate send path alongside the RFC 8291 one — for a
platform that already works via the standard route. If it is ever wanted, it is roughly: send
`Content-Encoding: aes128gcm` as now but with a payload whose top level is
`{"web_push": 8030, "notification": {...}}`, and let Safari render it directly.

## The API

Read paths:

| | |
|---|---|
| `GET /api/push/config` | `{ enabled, publicKey, kinds, origin, secureOrigin }` |
| `GET /api/push/subscriptions` | registered devices and their toggles |
| `GET /api/notifications` | today's messages, for the tray |
| `GET /api/bookmarks` | `{ ids, items }` — bell state plus the cards |

Writes:

| | |
|---|---|
| `POST /api/push/subscribe` | `{ endpoint, keys: { p256dh, auth }, deviceLabel?, toggles? }`, upserted on endpoint |
| `POST /api/push/unsubscribe` | `{ endpoint }` |
| `PATCH /api/push/toggles` | `{ endpoint, ...any of the three }` — absent keys are left alone |
| `POST /api/push/test` | one test notification to every device |
| `POST /api/events/:id/bookmark` | 404 for an event that has already finished |
| `DELETE /api/events/:id/bookmark` | |

### For the interface

`public/push-client.js` owns the Push API so the front end does not have to. It exposes
`window.wgPush`, and every call is safe on any page load:

```js
await wgPush.state();            // { supported, enabled, secureOrigin, permission, subscribed, toggles }
await wgPush.subscribe(toggles); // MUST be called from a click — see below
await wgPush.unsubscribe();
await wgPush.setToggles({ tagesueberblick: true }); // only the named ones change
await wgPush.notifications();    // today's tray
await wgPush.bookmarks();        // { ids, items }
await wgPush.bookmark(eventId);
await wgPush.unbookmark(eventId);
await wgPush.test();
```

`subscribe()` must be called from a user gesture. Chrome ignores a permission request that did
not come from one and iOS refuses it outright, so it belongs behind the bell or behind the
switch — never on page load.

When a notification is tapped while the app is already open, the service worker cannot route
the front end, so it posts the path and `push-client.js` re-fires it as a DOM event:

```js
window.addEventListener("wg:navigate", (e) => router.go(e.detail.path));  // e.g. "/termine/412"
```

`state()` distinguishes the unhappy cases so the screen can say the right thing: browser
unsupported, no keys on the server, origin not secure, permission denied, or simply not set up
on this phone yet.

## Files

```
src/push/crypto.ts         VAPID JWT + RFC 8291 encryption, node:crypto only
src/push/subscriptions.ts  the subscription store and the three toggles
src/push/send.ts           delivery, and what to believe about the response
src/push/schedule.ts       when things are due, and the idempotency
src/core/bookmarks.ts      vorgemerkte Termine
src/db/migrations/0016_push.sql
public/sw.js               push + notificationclick + pushsubscriptionchange
public/push-client.js      window.wgPush
public/manifest.webmanifest
scripts/make-icons.mjs     regenerates public/icons from the favicon glyph
```
