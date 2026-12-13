-- 0023_per_user_data — what a person writes becomes theirs; the corpus stays everyone's.
--
-- Migration 0022 added identity and stopped there, on purpose: the login flow and a ~92-site
-- scoping change could not be reviewed in one step. This is the second half. Every table the
-- family writes into gains a `user_id`, so the TEST ACCOUNT that motivated accounts in the
-- first place can rate, snooze, list and answer without any of it reaching the household.
--
-- WHAT IS PER USER: visit, snooze, collection (and through it collection_item),
-- event_bookmark, person (each account keeps its own roster — a test account is allowed to
-- have different children), push_subscription, and a user's own answered facts.
--
-- WHAT STAYS GLOBAL: the corpus — outing, poi, event, image, tag, the embeddings — and the
-- pipeline's own exclusions. Measured on the live database: `exclusion` holds 3863 rows
-- decided by the pipeline and 212 decided by a human. The pipeline's are corpus curation, not
-- an opinion: if they were per user, a second account would be shown every dud the pipeline
-- has already killed, and it would re-harvest all of them at cost.
--
-- THE SENTINEL, AND WHY THERE IS NO SECOND CODE PATH. `WASGEHT_AUTH=off` is still the normal
-- way to run this on a laptop, and it has to behave exactly as it did before accounts existed.
-- Rather than teach every query to mean "…or nobody is signed in", this creates ONE user row
-- with a sentinel `google_sub` and backfills every existing row to it. With auth off the
-- viewer IS that row (`HOUSEHOLD_USER_ID` in src/db/index.ts), so there is one code path and
-- it is the scoped one. `src/api/auth.ts` then ADOPTS this row on the first real Google
-- sign-in — replacing its sub, address and name in place — rather than creating a second
-- account beside it, which would strand the household's whole history behind a row nobody
-- can ever log in as.
--
-- WHY THE COLUMNS CARRY `DEFAULT 1`. Application code passes the viewer explicitly at every
-- call site and TypeScript enforces that. The default is for the SQL that is written by hand
-- — a fixture, a repair, a query typed into sqlite3 — which predates accounts and means the
-- household when it says nothing.

-- ---------------------------------------------------------------- the household account

-- Only when there is no id 1 yet. If `app_user` already holds one then somebody has used the
-- login built in 0022 and that first row is them: they are the owner, and everything below
-- correctly backfills the house's existing history to them.
--
-- The guard is on the ID, not on the table being empty. Every backfill below writes the
-- literal 1, and `HOUSEHOLD_USER_ID` in src/db/index.ts is that same 1 — so if `app_user` were
-- non-empty but had no id 1 (a first 0022 account deleted, a second one signed in), every
-- backfill would violate the foreign key, this migration would roll back, and `openDb` would
-- throw on every start with no way out short of hand-editing SQL. Asking for the row we are
-- about to reference costs nothing and cannot get into that state.
--
-- `local:household` can never collide with a Google subject claim, which is always digits.
INSERT INTO app_user (id, google_sub, email, display_name, picture_url, is_owner,
                      created_at, last_login_at)
SELECT 1, 'local:household', 'haushalt@localhost', 'Haushalt', NULL, 1,
       '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z'
 WHERE NOT EXISTS (SELECT 1 FROM app_user WHERE id = 1);

-- ---------------------------------------------------------------- the family's own data

CREATE TABLE visit_new (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  outing_id  INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  visited_on TEXT    NOT NULL,
  rating     INTEGER CHECK (rating BETWEEN 1 AND 5),
  kids_ages  TEXT,
  weather    TEXT,
  note       TEXT,
  created_at TEXT    NOT NULL,
  client_ref TEXT
);
INSERT INTO visit_new (id, user_id, outing_id, visited_on, rating, kids_ages, weather, note,
                       created_at, client_ref)
  SELECT id, 1, outing_id, visited_on, rating, kids_ages, weather, note, created_at, client_ref
    FROM visit;
DROP TABLE visit;
ALTER TABLE visit_new RENAME TO visit;

CREATE INDEX visit_outing ON visit (user_id, outing_id);
CREATE INDEX visit_date   ON visit (visited_on);
-- Scoped to the user, because the reference is minted by a phone and only ever replayed by
-- the phone that minted it. Two accounts colliding on a UUID is not a thing that happens, but
-- if it did, the unscoped index would hand one person the other's visit id.
CREATE UNIQUE INDEX visit_client_ref_uq ON visit (user_id, client_ref) WHERE client_ref IS NOT NULL;

-- A snooze is one person's "not today" (ADR 0004), so the key grows a user rather than
-- staying one row per outing for the whole house.
CREATE TABLE snooze_new (
  user_id    INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  outing_id  INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  until      TEXT    NOT NULL,
  reason     TEXT,
  created_at TEXT    NOT NULL,
  PRIMARY KEY (user_id, outing_id)
);
INSERT INTO snooze_new (user_id, outing_id, until, reason, created_at)
  SELECT 1, outing_id, until, reason, created_at FROM snooze;
DROP TABLE snooze;
ALTER TABLE snooze_new RENAME TO snooze;

-- `collection_item` is scoped THROUGH its collection rather than carrying its own `user_id`.
-- A list belongs to one person, so an item's owner is never in doubt, and a second copy of
-- the answer is a second thing that can be wrong.
--
-- It has to be taken out of the way first all the same: with foreign keys on, DROP TABLE runs
-- an implicit DELETE FROM, and `ON DELETE CASCADE` would take every item with it.
CREATE TABLE collection_item_backup AS SELECT * FROM collection_item;
DROP TABLE collection_item;

CREATE TABLE collection_new (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  slug       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'list' CHECK (kind IN ('list','favourites')),
  -- `owner` was a placeholder for per-person lists. `user_id` is that, properly, so the
  -- column is carried across unread rather than being quietly repurposed.
  owner      TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO collection_new (id, user_id, name, slug, kind, owner, created_at)
  SELECT id, 1, name, slug, kind, owner, created_at FROM collection;
DROP TABLE collection;
ALTER TABLE collection_new RENAME TO collection;

-- The slug was globally unique. It cannot stay that way: two households naming a list
-- "Regentage" is the normal case, not a conflict.
CREATE UNIQUE INDEX collection_user_slug ON collection (user_id, slug);

CREATE TABLE collection_item (
  collection_id INTEGER NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
  outing_id     INTEGER NOT NULL REFERENCES outing(id)     ON DELETE CASCADE,
  added_at      TEXT    NOT NULL,
  PRIMARY KEY (collection_id, outing_id)
);
INSERT INTO collection_item (collection_id, outing_id, added_at)
  SELECT collection_id, outing_id, added_at FROM collection_item_backup;
DROP TABLE collection_item_backup;
CREATE INDEX collection_item_outing ON collection_item (outing_id);

-- ---------------------------------------------------------------- the roster

-- Each account keeps its own household. This is not a nicety: the roster decides the ages
-- that land on a visit and the ages the deck filters by, so an account sharing the family's
-- roster would be recording afternoons for children it does not have.
CREATE TABLE person_new (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  role       TEXT    NOT NULL CHECK (role IN ('kid','adult')),
  born_year  INTEGER,
  guest      INTEGER NOT NULL DEFAULT 0,
  likes      TEXT    NOT NULL DEFAULT '[]',
  note       TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
);
INSERT INTO person_new (id, user_id, name, role, born_year, guest, likes, note, sort_order,
                        created_at, updated_at)
  SELECT id, 1, name, role, born_year, guest, likes, note, sort_order, created_at, updated_at
    FROM person;
DROP TABLE person;
ALTER TABLE person_new RENAME TO person;

CREATE INDEX person_user ON person (user_id, guest, sort_order);

-- ---------------------------------------------------------------- notifications

-- The bell is one person's. Two accounts marking the same Termin is two reminders to two
-- phones, which is what "vorgemerkt" has always meant on one phone.
CREATE TABLE event_bookmark_new (
  user_id    INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  event_id   INTEGER NOT NULL REFERENCES event(id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL,
  PRIMARY KEY (user_id, event_id)
);
INSERT INTO event_bookmark_new (user_id, event_id, created_at)
  SELECT 1, event_id, created_at FROM event_bookmark;
DROP TABLE event_bookmark;
ALTER TABLE event_bookmark_new RENAME TO event_bookmark;

CREATE INDEX event_bookmark_event ON event_bookmark (event_id);

-- Whose phone this is. The endpoint stays globally unique on purpose: a service worker
-- registration belongs to the ORIGIN, not to a login, so signing in as somebody else in the
-- same browser hands back the very same endpoint. Taking the row over is then the correct
-- answer — the phone now belongs to whoever is signed in on it — and it is the only answer
-- that cannot deliver one account's reminders to another account's screen.
CREATE TABLE push_subscription_new (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  endpoint        TEXT    NOT NULL UNIQUE,
  p256dh          TEXT    NOT NULL,
  auth            TEXT    NOT NULL,
  device_label    TEXT,
  vorgemerkt      INTEGER NOT NULL DEFAULT 1,
  tagesueberblick INTEGER NOT NULL DEFAULT 0,
  wetterfenster   INTEGER NOT NULL DEFAULT 0,
  neue_termine    INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT    NOT NULL,
  last_seen_at    TEXT    NOT NULL,
  last_ok_at      TEXT,
  fail_count      INTEGER NOT NULL DEFAULT 0
);
INSERT INTO push_subscription_new (id, user_id, endpoint, p256dh, auth, device_label,
                                   vorgemerkt, tagesueberblick, wetterfenster, neue_termine,
                                   created_at, last_seen_at, last_ok_at, fail_count)
  SELECT id, 1, endpoint, p256dh, auth, device_label,
         vorgemerkt, tagesueberblick, wetterfenster, neue_termine,
         created_at, last_seen_at, last_ok_at, fail_count
    FROM push_subscription;
DROP TABLE push_subscription;
ALTER TABLE push_subscription_new RENAME TO push_subscription;

CREATE INDEX push_subscription_user ON push_subscription (user_id);

-- NULL means the whole house: the Tagesüberblick and "neue Termine" are read straight off the
-- global event corpus and say nothing about any one account, so they are computed once and
-- shown to everyone. A reminder for a bookmarked Termin is the opposite and carries its user.
ALTER TABLE notification_log ADD COLUMN user_id INTEGER REFERENCES app_user(id) ON DELETE CASCADE;

-- A reminder's dedupe key gained the account it is addressed to: `vorgemerkt:<event>:<day>`
-- became `vorgemerkt:<user>:<event>:<day>`. The key is the ONLY thing that stops a restart
-- re-sending a notification that already went out (`src/push/schedule.ts` claims first, sends
-- second), so leaving the old rows alone would mean every reminder still inside the six-hour
-- catch-up window fires a second time on the evening this deploys — a phone buzzing twice for
-- the same Termin, which is exactly what the claim-first design exists to prevent.
--
-- Rewriting the prefix keeps the keys unique (the same six characters are inserted into every
-- one of them) and stamps the rows as the household's, so an unsent one that `unsentRetries`
-- picks up afterwards goes to the household's phones rather than to every account's.
UPDATE notification_log
   SET user_id    = 1,
       dedupe_key = 'vorgemerkt:1:' || substr(dedupe_key, length('vorgemerkt:') + 1)
 WHERE dedupe_key LIKE 'vorgemerkt:%';

-- ---------------------------------------------------------------- facts a person answered

-- ADR 0002 says a fact is evidence. A changing table either exists or it does not, so what the
-- pipeline derived stays in `outing_facts` for everybody — this does NOT fork that table.
--
-- What it adds is an overlay: one row per user, outing and field, read ON TOP of the global
-- row for that viewer. So a test account answering "keine Toilette" changes what the test
-- account sees and nothing else, and the household's answers stay the household's.
--
-- CLEARING A FIELD DELETES ITS ROW rather than storing a NULL. "We do not actually know" is
-- exactly the state of having no answer of one's own, and the viewer then falls back to
-- whatever a source asserted — which is the honest thing to show, not a NULL that hides it.
--
-- `value` is text for every field because this is a narrow overlay, not a second schema:
-- src/core/facts.ts owns the one table that says which fields are writable and of what type,
-- and it coerces on the way in and back out. A second column list here could disagree with it.
CREATE TABLE user_outing_facts (
  user_id     INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  outing_id   INTEGER NOT NULL REFERENCES outing(id)   ON DELETE CASCADE,
  field       TEXT    NOT NULL,
  value       TEXT    NOT NULL,
  answered_at TEXT    NOT NULL,
  PRIMARY KEY (user_id, outing_id, field)
);

-- For the repair stages, which ask "has a human claimed this outing?" the other way round.
CREATE INDEX user_outing_facts_outing ON user_outing_facts (outing_id);

-- ---------------------------------------------------------------- exclusions (ADR 0004)

-- `user_id IS NULL` means the corpus's own: everything the pipeline decided, and every human
-- decision made before this migration, when there was one household and its judgement WAS the
-- corpus. Those are left global deliberately — moving 212 rows behind an account would let the
-- next harvest spend real money re-finding every one of them.
--
-- A non-null `user_id` is one account's private "never show me this", which the pipeline never
-- reads and therefore can never act on.
--
-- `outing_id` is new as a key kind. Every other kind names something upstream, so that a place
-- re-harvested under a fresh id still matches; this one names a row we already have, and
-- exists so a viewer's own discard can be filtered in SQL without reassembling a geohash key
-- the database has no way to build.
CREATE TABLE exclusion_new (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER REFERENCES app_user(id) ON DELETE CASCADE,
  key_kind   TEXT NOT NULL CHECK (key_kind IN
               ('osm_id','wikidata_id','geotop_id','url','search_query','anchor_poi',
                'geohash_name','outing_id')),
  key        TEXT NOT NULL,
  reason     TEXT NOT NULL CHECK (reason IN
               ('not_an_outing','dull_for_kids','no_public_access','gone','too_far',
                'unverifiable','junk_source')),
  permanent  INTEGER NOT NULL,
  note       TEXT,
  group_id   TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  decided_by TEXT NOT NULL CHECK (decided_by IN ('human','pipeline'))
);
INSERT INTO exclusion_new (id, user_id, key_kind, key, reason, permanent, note, group_id,
                           decided_at, decided_by)
  SELECT id, NULL, key_kind, key, reason, permanent, note, group_id, decided_at, decided_by
    FROM exclusion;
DROP TABLE exclusion;
ALTER TABLE exclusion_new RENAME TO exclusion;

-- Two partial indexes rather than one over (key_kind, key, user_id), because SQLite counts
-- NULLs as distinct and that index would happily hold the same corpus exclusion twice.
CREATE UNIQUE INDEX exclusion_corpus_key ON exclusion (key_kind, key) WHERE user_id IS NULL;
CREATE UNIQUE INDEX exclusion_user_key   ON exclusion (key_kind, key, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX exclusion_group ON exclusion (group_id);
