-- 0022_accounts — Google accounts and server-side sessions, superseding "no login" from ADR 0003.
--
-- ADR 0003 decided there would be no accounts: "everyone who can reach the app is trusted." That
-- held while the app was one household on one wifi. Two requirements broke it: a second adult who
-- wants their own lists and searches, and — the one that actually forces the shape — a TEST
-- ACCOUNT that can be used without touching the household's real data. A test account is only
-- meaningful if what a user writes is genuinely theirs, so separation is the point, not a bonus.
--
-- This migration adds only IDENTITY. It deliberately does NOT scope visits, exclusions, snoozes,
-- collections, the roster or human facts yet: that is a wide, mechanical change across ~92 query
-- sites in 8 files, and doing it in the same step as the login flow would mean neither could be
-- reviewed. Until it lands, an authenticated app behaves exactly as it does today.
--
-- WHY NO ALLOWLIST COLUMN. Who may sign in is decided by Google's test-user list on the OAuth
-- consent screen, by the household's choice. Storing a second copy here would create two answers
-- to one question, and the stale one would eventually win.

-- A person who has signed in. `google_sub` is the subject claim: Google's stable identifier for
-- an account, which — unlike the address — never changes when someone renames their mailbox. The
-- email is kept for display only, and is refreshed on every sign-in rather than trusted as a key.
CREATE TABLE app_user (
  id            INTEGER PRIMARY KEY,
  google_sub    TEXT    NOT NULL UNIQUE,
  email         TEXT    NOT NULL,
  display_name  TEXT,
  picture_url   TEXT,

  -- The first account to sign in owns everything that existed before accounts did. Exactly one
  -- row may hold 1, enforced by the partial index below, so "who inherits the household" can
  -- never become ambiguous later.
  is_owner      INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),

  created_at    TEXT    NOT NULL,
  last_login_at TEXT    NOT NULL
);

CREATE UNIQUE INDEX app_user_one_owner ON app_user (is_owner) WHERE is_owner = 1;

-- Server-side sessions, not signed cookies. The cookie carries an opaque random token and nothing
-- else: no claims to verify, no key to rotate, and logout is a DELETE that actually ends the
-- session rather than asking the client to forget something.
--
-- `token` stores the SHA-256 of what the browser holds, for the same reason a password is not
-- stored in plain text: a stolen database file should not be a set of live sessions. Whoever reads
-- this table cannot mint a cookie from it.
CREATE TABLE session (
  token       TEXT    PRIMARY KEY,          -- sha256 hex of the cookie value
  user_id     INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  created_at  TEXT    NOT NULL,
  expires_at  TEXT    NOT NULL,
  -- Refreshed on use, so a phone in daily use is never logged out; see `WASGEHT_SESSION_DAYS`.
  last_seen_at TEXT   NOT NULL,
  user_agent  TEXT
);

CREATE INDEX session_user ON session (user_id);
CREATE INDEX session_expiry ON session (expires_at);

-- The short-lived half of an OAuth round trip: the `state` we sent Google and the PKCE verifier we
-- must not send until the code comes back. In the database rather than in a cookie because the
-- callback has to be able to REFUSE a state it never issued — that refusal is the CSRF defence,
-- and a cookie the attacker also controls cannot provide it.
CREATE TABLE auth_flow (
  state         TEXT    PRIMARY KEY,
  code_verifier TEXT    NOT NULL,
  redirect_to   TEXT,                       -- where the browser was heading before the login
  created_at    TEXT    NOT NULL,
  expires_at    TEXT    NOT NULL
);

CREATE INDEX auth_flow_expiry ON auth_flow (expires_at);
