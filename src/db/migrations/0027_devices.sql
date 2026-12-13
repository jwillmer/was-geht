-- 0027_devices — device accounts ("Geräte"), the interaction log, and `via` on visits and bookmarks.
--
-- A wall tablet cannot do a Google sign-in, and should not hold an adult's Google session if it
-- could. So a signed-in user creates a DEVICE: a named, revocable credential that browses the
-- app as that user, inside a narrow allow-list (`src/api/routes.ts`), and whose writes are marked
-- `via = 'device:<id>'` in the user's own tables.
--
-- Hashes only, as `session` (0022) does it: `token_hash` is the sha256 of the `wg_device` cookie
-- and `pairing_hash` the sha256 of the one-time pairing code. A stolen database file is neither a
-- set of live tablets nor a set of codes that can still be redeemed. `token_hash` is NULL until
-- the device is paired; `pairing_hash` is NULL once the code is used (single use is the one
-- atomic UPDATE in `src/api/devices.ts`). Revocation is `revoked_at`, checked on every request.
CREATE TABLE device (
  id                 INTEGER PRIMARY KEY,
  user_id            INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  name               TEXT    NOT NULL,
  token_hash         TEXT    UNIQUE,
  pairing_hash       TEXT    UNIQUE,
  pairing_expires_at TEXT,
  created_at         TEXT    NOT NULL,
  paired_at          TEXT,
  last_seen_at       TEXT,
  revoked_at         TEXT
);

CREATE INDEX device_user ON device (user_id);

-- Which device a visit or a bookmark came from. NULL is the app on a phone (and every existing
-- row); 'device:<id>' a paired device. Computed by the server from the viewer, never the body.
ALTER TABLE visit ADD COLUMN via TEXT;
ALTER TABLE event_bookmark ADD COLUMN via TEXT;

-- What was shown or opened, per user, for "Zuletzt angesehen". Exactly one of outing / event.
-- `device_id` is NULL on a phone; a removed device leaves its history behind, unattributed.
CREATE TABLE interaction (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  device_id  INTEGER REFERENCES device(id) ON DELETE SET NULL,
  kind       TEXT    NOT NULL CHECK (kind IN ('shown', 'opened')),
  outing_id  INTEGER REFERENCES outing(id) ON DELETE CASCADE,
  event_id   INTEGER REFERENCES event(id) ON DELETE CASCADE,
  at         TEXT    NOT NULL,
  CHECK ((outing_id IS NULL) <> (event_id IS NULL))
);

CREATE INDEX interaction_user_at ON interaction (user_id, at);
