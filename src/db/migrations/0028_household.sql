-- 0028_household — accounts that live together share what they record.
--
-- Until now every visit, list, snooze, bookmark, answer, discard, roster entry and interaction
-- belonged to the ONE account that wrote it (0023). A family is two adults and a tablet, and
-- they want one set of these. So each of those rows gains a `household_id`, and `user_id` stays
-- beside it meaning "recorded by".
--
-- NOTHING CHANGES FOR ANYBODY HERE. Every existing account becomes the owner of a household of
-- one whose id is its own (`household.id = app_user.id`, derived from the table rather than
-- hard-coded), and every row is backfilled from its `user_id`. Reads stay on `user_id` until the
-- next change moves them; with one member per household the two answer the same.
--
-- Personal stays personal: session, device, push_subscription, notification_log. The corpus's
-- own exclusions (`user_id IS NULL`) stay nobody's and keep `household_id` NULL.
--
-- `app_user` is never rebuilt: with foreign keys on, DROP TABLE would cascade through every
-- table that references it.

-- ---------------------------------------------------------------- households and members

CREATE TABLE household (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  created_at TEXT    NOT NULL,
  -- Who made it, for the record only: no foreign key, so a creator leaving or being deleted
  -- never takes the household and everything in it along.
  created_by INTEGER
);

-- One household per account, so the account is the key.
CREATE TABLE household_member (
  user_id      INTEGER PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  role         TEXT    NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at    TEXT    NOT NULL
);
CREATE INDEX household_member_household ON household_member (household_id);

-- Named by the first name only (the text before the first space), as `createHouseholdOfOne`
-- names them: the name is shown to whoever gets an invite, and a surname is not theirs to see.
INSERT INTO household (id, name, created_at, created_by)
  SELECT id,
         COALESCE(NULLIF(CASE WHEN instr(trim(display_name), ' ') > 0
                              THEN substr(trim(display_name), 1, instr(trim(display_name), ' ') - 1)
                              ELSE trim(display_name) END, ''), 'Haushalt'),
         created_at, id FROM app_user;
INSERT INTO household_member (user_id, household_id, role, joined_at)
  SELECT id, id, 'owner', created_at FROM app_user;

-- A code to join a household. Hashes only, as `device.pairing_hash` (0027): single use is one
-- atomic UPDATE on `used_at`, and a stolen file holds no code that can still be redeemed.
CREATE TABLE household_invite (
  id           INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  code_hash    TEXT    NOT NULL UNIQUE,
  created_by   INTEGER REFERENCES app_user(id) ON DELETE SET NULL,
  created_at   TEXT    NOT NULL,
  expires_at   TEXT    NOT NULL,
  used_at      TEXT,
  used_by      INTEGER REFERENCES app_user(id) ON DELETE SET NULL
);
CREATE INDEX household_invite_household ON household_invite (household_id);

-- The voice assistant's credential, per household (sha256 only). Its writes are recorded as
-- `created_by`, the member who made the key.
CREATE TABLE assist_key (
  id           INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  created_by   INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  key_hash     TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX assist_key_household ON assist_key (household_id);

-- ---------------------------------------------------------------- columns added in place

-- These keep their keys (or only swap an index), so ADD COLUMN is enough. The column has to be
-- nullable for ADD COLUMN with a foreign key; the triggers at the end refuse a NULL on insert.
-- A visit is the one row that cannot be rebuilt from anywhere, so its household refuses to be
-- deleted while it still holds one (RESTRICT): `join` moves them out first, and anything that
-- forgets to fails instead of losing them.
ALTER TABLE visit       ADD COLUMN household_id INTEGER REFERENCES household(id) ON DELETE RESTRICT;
ALTER TABLE collection  ADD COLUMN household_id INTEGER REFERENCES household(id) ON DELETE CASCADE;
ALTER TABLE exclusion   ADD COLUMN household_id INTEGER REFERENCES household(id) ON DELETE CASCADE;
ALTER TABLE interaction ADD COLUMN household_id INTEGER REFERENCES household(id) ON DELETE CASCADE;
ALTER TABLE person      ADD COLUMN household_id INTEGER REFERENCES household(id) ON DELETE CASCADE;

UPDATE visit       SET household_id = (SELECT household_id FROM household_member m WHERE m.user_id = visit.user_id);
UPDATE collection  SET household_id = (SELECT household_id FROM household_member m WHERE m.user_id = collection.user_id);
UPDATE interaction SET household_id = (SELECT household_id FROM household_member m WHERE m.user_id = interaction.user_id);
UPDATE person      SET household_id = (SELECT household_id FROM household_member m WHERE m.user_id = person.user_id);
UPDATE exclusion   SET household_id = (SELECT household_id FROM household_member m WHERE m.user_id = exclusion.user_id)
 WHERE user_id IS NOT NULL;

CREATE INDEX visit_household       ON visit (household_id, outing_id);
CREATE INDEX interaction_household ON interaction (household_id, at);
CREATE INDEX person_household      ON person (household_id, guest, sort_order);

-- A list's slug, and the one favourites list, are the household's.
--
-- Nothing before this stopped one account from holding two favourites lists, and the unique
-- index below would abort the whole migration on such a database. The oldest stays the
-- favourites; any later one becomes a normal list with its name, places and slug kept (the slug
-- is already unique: until now it was unique per account, and a household here is one account).
UPDATE collection SET kind = 'list'
 WHERE kind = 'favourites'
   AND EXISTS (SELECT 1 FROM collection o
                WHERE o.kind = 'favourites' AND o.household_id = collection.household_id
                  AND (o.created_at < collection.created_at
                       OR (o.created_at = collection.created_at AND o.id < collection.id)));
DROP INDEX collection_user_slug;
CREATE UNIQUE INDEX collection_household_slug ON collection (household_id, slug);
CREATE UNIQUE INDEX collection_household_favourites ON collection (household_id) WHERE kind = 'favourites';

-- A private discard is the household's. The corpus's own key (`exclusion_corpus_key`) stays.
DROP INDEX exclusion_user_key;
CREATE UNIQUE INDEX exclusion_household_key ON exclusion (key_kind, key, household_id)
  WHERE household_id IS NOT NULL;

-- ---------------------------------------------------------------- tables whose key changes

-- The 0023 pattern: build, copy, drop, rename. Nothing references these three tables, so the
-- DROP cascades nowhere.

CREATE TABLE snooze_new (
  user_id      INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  outing_id    INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  until        TEXT    NOT NULL,
  reason       TEXT,
  created_at   TEXT    NOT NULL,
  via          TEXT,
  PRIMARY KEY (household_id, outing_id)
);
INSERT INTO snooze_new (user_id, household_id, outing_id, until, reason, created_at, via)
  SELECT s.user_id, m.household_id, s.outing_id, s.until, s.reason, s.created_at, s.via
    FROM snooze s JOIN household_member m ON m.user_id = s.user_id;
DROP TABLE snooze;
ALTER TABLE snooze_new RENAME TO snooze;
CREATE INDEX snooze_user ON snooze (user_id);

CREATE TABLE event_bookmark_new (
  user_id      INTEGER NOT NULL DEFAULT 1 REFERENCES app_user(id) ON DELETE CASCADE,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  event_id     INTEGER NOT NULL REFERENCES event(id) ON DELETE CASCADE,
  created_at   TEXT    NOT NULL,
  via          TEXT,
  PRIMARY KEY (household_id, event_id)
);
INSERT INTO event_bookmark_new (user_id, household_id, event_id, created_at, via)
  SELECT b.user_id, m.household_id, b.event_id, b.created_at, b.via
    FROM event_bookmark b JOIN household_member m ON m.user_id = b.user_id;
DROP TABLE event_bookmark;
ALTER TABLE event_bookmark_new RENAME TO event_bookmark;
CREATE INDEX event_bookmark_event ON event_bookmark (event_id);
CREATE INDEX event_bookmark_user  ON event_bookmark (user_id);

CREATE TABLE user_outing_facts_new (
  user_id      INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  household_id INTEGER NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  outing_id    INTEGER NOT NULL REFERENCES outing(id)   ON DELETE CASCADE,
  field        TEXT    NOT NULL,
  value        TEXT    NOT NULL,
  answered_at  TEXT    NOT NULL,
  PRIMARY KEY (household_id, outing_id, field)
);
INSERT INTO user_outing_facts_new (user_id, household_id, outing_id, field, value, answered_at)
  SELECT f.user_id, m.household_id, f.outing_id, f.field, f.value, f.answered_at
    FROM user_outing_facts f JOIN household_member m ON m.user_id = f.user_id;
DROP TABLE user_outing_facts;
ALTER TABLE user_outing_facts_new RENAME TO user_outing_facts;
CREATE INDEX user_outing_facts_outing ON user_outing_facts (outing_id);
CREATE INDEX user_outing_facts_user   ON user_outing_facts (user_id);

-- ---------------------------------------------------------------- backstop

-- Application code sets `household_id` on every insert. These catch the one that forgets, with
-- a message that names the column, rather than letting a row land in nobody's household (or,
-- on the rebuilt tables, failing with a bare NOT NULL).
CREATE TRIGGER visit_household_required BEFORE INSERT ON visit
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'visit.household_id is required'); END;
CREATE TRIGGER collection_household_required BEFORE INSERT ON collection
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'collection.household_id is required'); END;
CREATE TRIGGER interaction_household_required BEFORE INSERT ON interaction
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'interaction.household_id is required'); END;
CREATE TRIGGER person_household_required BEFORE INSERT ON person
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'person.household_id is required'); END;
CREATE TRIGGER snooze_household_required BEFORE INSERT ON snooze
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'snooze.household_id is required'); END;
CREATE TRIGGER event_bookmark_household_required BEFORE INSERT ON event_bookmark
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'event_bookmark.household_id is required'); END;
CREATE TRIGGER user_outing_facts_household_required BEFORE INSERT ON user_outing_facts
  WHEN NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'user_outing_facts.household_id is required'); END;
-- A corpus exclusion has neither; only a person's discard needs a household.
CREATE TRIGGER exclusion_household_required BEFORE INSERT ON exclusion
  WHEN NEW.user_id IS NOT NULL AND NEW.household_id IS NULL
  BEGIN SELECT RAISE(ABORT, 'exclusion.household_id is required'); END;
