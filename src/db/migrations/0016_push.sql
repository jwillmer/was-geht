-- 0016_push — notifications that arrive when the app is closed.
--
-- Four tables, and the reason there are four rather than one is that they answer four
-- different questions with four different lifetimes.
--
-- WHY A SERVER TABLE AT ALL. A Web Push subscription is issued by the browser and is useless
-- to the browser that holds it: only a server that knows the endpoint, the two keys and the
-- VAPID private key can deliver anything. Storing it on the phone would mean the phone could
-- never be told anything while closed, which is the entire feature.
--
-- WHY THE 18:00 REMINDER IS A SERVER TIMER. The browser-side answer would have been the
-- Notification Triggers API — `showTrigger: new TimestampTrigger(...)` — which was specified,
-- prototyped in Chrome behind a flag, and never shipped. There is no other way to wake a
-- closed page at a wall-clock time. So the always-on container holds the clock, and that is
-- not a workaround but the only mechanism that exists.

-- One row per browser that asked to be told things.
--
-- KEYED BY ENDPOINT, which is what makes re-subscription safe. A browser re-issues the same
-- subscription on every page load and a rotated one after it expires; upserting on the
-- endpoint means the common case updates a row rather than accumulating duplicates that
-- would each deliver the same notification to the same phone.
--
-- The two keys are stored base64url exactly as `PushSubscription.getKey()` produced them, so
-- nothing is re-encoded on the way in or out and there is one representation to be wrong
-- about. They are not secrets in the VAPID sense — they are the phone's public key and a
-- shared authentication secret, and the pair is worthless without the endpoint.
CREATE TABLE push_subscription (
  id            INTEGER PRIMARY KEY,
  endpoint      TEXT    NOT NULL UNIQUE,
  p256dh        TEXT    NOT NULL,           -- base64url, uncompressed P-256 point (65 octets)
  auth          TEXT    NOT NULL,           -- base64url, 16 octets

  -- Which handset this is, so the family can turn one off without guessing. Free text the
  -- phone supplies; null when it did not.
  device_label  TEXT,

  -- The four toggles from the notification screen, one column each rather than a JSON blob:
  -- the scheduler filters on them in SQL, and `WHERE vorgemerkt = 1` is the whole query.
  -- Only `vorgemerkt` defaults on — it is the one the bell gesture implies consent for.
  vorgemerkt      INTEGER NOT NULL DEFAULT 1,
  tagesueberblick INTEGER NOT NULL DEFAULT 0,
  wetterfenster   INTEGER NOT NULL DEFAULT 0,
  neue_termine    INTEGER NOT NULL DEFAULT 0,

  created_at    TEXT    NOT NULL,
  last_seen_at  TEXT    NOT NULL,           -- refreshed whenever the page re-registers
  -- When the push service last accepted a message. A subscription that has never succeeded
  -- and is weeks old is the signature of a phone that granted permission once and was wiped.
  last_ok_at    TEXT,
  -- Consecutive soft failures. A 404 or 410 deletes the row outright rather than counting;
  -- this counts the 5xx and network cases, which are the push service's problem, not ours.
  fail_count    INTEGER NOT NULL DEFAULT 0
);

-- The events the household put a bell on. "Vorgemerkte Termine".
--
-- ONE ROW PER EVENT, NOT PER DEVICE. There are no accounts and two phones share one
-- household (ADR 0003); a Termin Jan marks on the way out of the door is marked for the
-- family, and the reminder goes to every phone that has the toggle on. Per-device bookmarks
-- would be the same silent divergence that decided ADR 0003 in the first place.
--
-- ON DELETE CASCADE because an event is the one thing in this database that expires. When a
-- vanished event is eventually cleaned out, a bookmark pointing at nothing must go with it,
-- and a reminder for a Termin that no longer exists must never be constructible.
CREATE TABLE event_bookmark (
  event_id   INTEGER PRIMARY KEY REFERENCES event(id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL
);

-- What has been sent, and the reason a restart at 18:05 neither re-sends nor skips.
--
-- `dedupe_key` is the whole mechanism. Before anything is delivered the scheduler INSERTs the
-- key; SQLite's UNIQUE constraint decides whether this process is the one that gets to send.
-- A second process, a second tick, or a container that restarted mid-evening loses the race
-- and sends nothing. The key states what the notification IS -- 'termin:412:2026-09-12' --
-- not when it was generated, so the same reminder computed at 18:00 and again at 18:05
-- collides by construction.
--
-- `sent_at` is separate from the row's existence on purpose. Claiming and sending cannot be
-- one atomic act across a network, so the row is claimed first and stamped after: if delivery
-- fails outright the row stays unsent and a later tick retries it while the reminder is still
-- worth having. Claim-first also means the failure mode is at worst one lost notification,
-- never the alternative -- a send that succeeded, a write that did not, and the same message
-- again every minute until the family turns it off.
--
-- RETAINED FOR 30 DAYS, DISPLAYED FOR ONE. The tray shows only today (that is the mock's
-- rule) but the rows must outlive that: deleting yesterday's reminder at midnight would free
-- its dedupe key while the event is still ahead, and it would fire a second time.
CREATE TABLE notification_log (
  id          INTEGER PRIMARY KEY,
  dedupe_key  TEXT    NOT NULL UNIQUE,
  kind        TEXT    NOT NULL,             -- vorgemerkt | tagesueberblick | wetterfenster | neu
  event_id    INTEGER REFERENCES event(id) ON DELETE SET NULL,
  title       TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  url         TEXT,                         -- where notificationclick should land
  created_at  TEXT    NOT NULL,             -- when it was claimed
  sent_at     TEXT,                         -- when a push service first accepted it
  sent_count  INTEGER NOT NULL DEFAULT 0,   -- subscriptions that accepted
  failed_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX notification_log_day ON notification_log (created_at);

-- Which events the family has already been told about, so "neue Termine" can mean it.
--
-- A watermark over `event.first_seen_at` would have been smaller and is the obvious design,
-- but it is wrong in the way that matters: a harvest that half-finishes, a clock that steps,
-- or two harvests in one minute all move the watermark past rows nobody was told about, and
-- the failure is silent and permanent. A row per announced event says exactly what happened
-- and cannot skip.
--
-- Separate from `notification_log` because the batching differs: fifty new events produce
-- fifty rows here and ONE notification, since fifty pushes for one pipeline run is not a
-- notification, it is a punishment.
CREATE TABLE event_announced (
  event_id     INTEGER PRIMARY KEY REFERENCES event(id) ON DELETE CASCADE,
  announced_at TEXT    NOT NULL
);
