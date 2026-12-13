-- 0032_photo_submissions — photographs signed-in users took themselves, held until the
-- owner has looked at them.
--
-- WHY A NEW TIER. An approved upload is a free picture with a named author and a CC licence,
-- which is everything `wikimedia` is — except that it came from a signed-in account of this app
-- and not from Commons. Labelling it `family` would print "Unser Foto" under a stranger's
-- photograph; labelling it `wikimedia` would credit a site it never touched. `community` says
-- where it came from, and the card credits the uploader by name.
--
-- `rights` stays two-state (see 0021): an approved upload is 'free', because the uploader
-- granted a licence and confirmed they took it. A pending one is not an image row at all; it
-- lives in `photo_submission`, and its file sits in a private directory the API never serves.
--
-- THE IDS. An approved upload is minted ON THE DEPLOYMENT, like an event's picture, but the
-- laptop's push owns every `image` row with `event_id IS NULL`. So `core/submissions.ts` gives a
-- community row an id below zero, where neither 0025 trigger fires and no laptop or event id
-- can ever land, and `sync/tables.ts` keeps the tier off the push in both directions.
--
-- The rebuild below is 0021's, with one more tier in the CHECK. Both 0025 triggers and every
-- index are recreated exactly; `src/core/submissions.test.ts` compares the schema before and
-- after.

CREATE TABLE image_new (
  id          INTEGER PRIMARY KEY,
  outing_id   INTEGER REFERENCES outing(id) ON DELETE CASCADE,
  event_id    INTEGER REFERENCES event(id)  ON DELETE CASCADE,
  host_key    TEXT,
  tier        TEXT    NOT NULL CHECK (tier IN
                ('family','wikimedia','destination_one','mapillary','flickr','press','web',
                 'generated','community')),
  url         TEXT,
  local_path  TEXT,
  width       INTEGER,
  height      INTEGER,
  licence     TEXT,
  attribution TEXT,
  author      TEXT,
  source_url  TEXT,
  distance_m  INTEGER,
  is_primary  INTEGER NOT NULL DEFAULT 0,
  rights      TEXT    NOT NULL DEFAULT 'free' CHECK (rights IN ('free','unverified')),
  created_at  TEXT    NOT NULL,
  CHECK ((outing_id IS NOT NULL) + (event_id IS NOT NULL) + (host_key IS NOT NULL) = 1)
);

INSERT INTO image_new
  SELECT id, outing_id, event_id, host_key, tier, url, local_path, width, height, licence,
         attribution, author, source_url, distance_m, is_primary, rights, created_at
    FROM image;

DROP TABLE image;
ALTER TABLE image_new RENAME TO image;

CREATE INDEX image_outing ON image (outing_id, is_primary);
CREATE INDEX image_event  ON image (event_id, is_primary);
CREATE INDEX image_host   ON image (host_key, is_primary);

CREATE UNIQUE INDEX image_event_source ON image (event_id, source_url)
  WHERE event_id IS NOT NULL AND source_url IS NOT NULL;
CREATE UNIQUE INDEX image_host_source  ON image (host_key, source_url)
  WHERE host_key IS NOT NULL AND source_url IS NOT NULL;

-- 0025's triggers, verbatim. The DROP above took them with it.
CREATE TRIGGER image_event_id_high AFTER INSERT ON image
WHEN NEW.event_id IS NOT NULL AND NEW.id < 1000000000
BEGIN
  UPDATE image
     SET id = (SELECT COALESCE(MAX(id), 999999999) + 1 FROM image WHERE id >= 1000000000)
   WHERE id = NEW.id;
END;

CREATE TRIGGER image_other_id_low AFTER INSERT ON image
WHEN NEW.event_id IS NULL AND NEW.id >= 1000000000
BEGIN
  UPDATE image
     SET id = (SELECT COALESCE(MAX(id), 0) + 1 FROM image WHERE id < 1000000000)
   WHERE id = NEW.id;
END;

-- One upload, from upload to verdict. The row outlives the verdict: a rejection keeps its
-- reason, an approval points at the image it became. Deployment-only, like `visit`.
CREATE TABLE photo_submission (
  -- AUTOINCREMENT: an id is never handed out twice, so `was-geht:submission/<id>` on an image
  -- row names one upload for good, even after the row was withdrawn or its account deleted.
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  outing_id      INTEGER NOT NULL REFERENCES outing(id)   ON DELETE CASCADE,
  status         TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','approved','rejected')),
  licence        TEXT    NOT NULL CHECK (licence IN ('CC BY-SA 4.0','CC BY 4.0','CC0 1.0')),
  author_name    TEXT    NOT NULL,
  -- "I took this photo myself" and "no recognisable person without consent". Both must be
  -- ticked to upload at all, so the only legal value is 1; the column is the record of it.
  consent_own    INTEGER NOT NULL CHECK (consent_own = 1),
  consent_people INTEGER NOT NULL CHECK (consent_people = 1),
  -- The re-encoded file under `<data>/submissions/`, never under the served media dir.
  -- NULL once the verdict is in: approval moves it into renditions, rejection deletes it.
  file_stem      TEXT,
  width          INTEGER NOT NULL,
  height         INTEGER NOT NULL,
  bytes          INTEGER NOT NULL,
  created_at     TEXT    NOT NULL,
  reviewed_by    INTEGER REFERENCES app_user(id) ON DELETE SET NULL,
  reviewed_at    TEXT,
  reject_reason  TEXT,
  -- The image row an approval became. Deliberately NOT a foreign key: `image` is rebuilt by
  -- CREATE/DROP/RENAME (this file is the fifth time), and with foreign keys on, the DROP would
  -- run an implicit DELETE that nulls or refuses every reference. Nothing else points at
  -- `image.id` for the same reason (0025).
  image_id       INTEGER
);

CREATE INDEX photo_submission_queue ON photo_submission (status, created_at);
CREATE INDEX photo_submission_user  ON photo_submission (user_id, status);
