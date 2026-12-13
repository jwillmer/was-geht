-- 0019_image_subject — a picture can now belong to an event or to an organiser, not only to
-- a place.
--
-- WHY THE TABLE IS REBUILT rather than widened: `outing_id` was `NOT NULL`, which is exactly
-- the constraint that made an event picture impossible, and SQLite cannot relax a NOT NULL in
-- place. Nothing references `image` — no triggers, no views, and the only foreign key runs
-- from `image` TO `outing` — so the standard create/copy/drop/rename is safe here.
--
-- THREE SUBJECTS, EXACTLY ONE PER ROW, enforced by a CHECK rather than by convention:
--
--   outing_id  a place. Every one of the 2 372 existing rows, unchanged.
--   event_id   a picture published for THIS Termin and no other.
--   host_key   the organiser. One row serves every Termin that organiser puts on, which is
--              the whole point: a picture per organiser covers ground a picture per event
--              never could.
--
--              CORRECTION, added after this migration shipped: the "32 distinct organisers"
--              this comment originally cited was a count of the REGISTRY key, not of
--              `event.organizer`. The distinction matters enough to write down, because the
--              free-text column cannot key this at all — it is populated on 34 of 281 upcoming
--              rows, 32 of its 33 distinct strings carry exactly one event, and 11 strings are
--              reused by different bodies across two to six towns. Migration 0020 puts the
--              registry key on `event.host_key`, and THAT is what this column joins.
--
-- The host fallback is a WEAKER claim than the other two and the read path has to keep saying
-- so. `Kunstzentrum Karlskaserne` illustrating a Bastelnachmittag is a picture of the place it
-- happens at, not of the thing happening; a card that presents it as the event's own picture
-- has told the family something nobody published. That is a rendering rule, but the column
-- split is what makes it possible to obey.
--
-- RIGHTS ARE UNCHANGED AND STILL BINDING. A town calendar's photograph is almost never
-- licensed for reuse, so these rows land `rights = 'unverified'` with NULL licence, NULL
-- attribution, NULL author and the source page kept — never laundered into 'free' with an
-- invented credit. `DELETE FROM image WHERE rights = 'unverified'` remains the thing that runs
-- before this app is ever reachable from outside the house.

CREATE TABLE image_new (
  id          INTEGER PRIMARY KEY,
  outing_id   INTEGER REFERENCES outing(id) ON DELETE CASCADE,
  event_id    INTEGER REFERENCES event(id)  ON DELETE CASCADE,
  host_key    TEXT,
  tier        TEXT    NOT NULL CHECK (tier IN
                ('family','wikimedia','destination_one','mapillary','flickr','web','generated')),
  url         TEXT,
  local_path  TEXT,
  width       INTEGER,
  height      INTEGER,
  licence     TEXT,
  attribution TEXT,
  author      TEXT,
  source_url  TEXT,                        -- the page it was found on, not the file
  distance_m  INTEGER,                     -- how far from the outing it was taken
  is_primary  INTEGER NOT NULL DEFAULT 0,
  rights      TEXT    NOT NULL DEFAULT 'free' CHECK (rights IN ('free','unverified')),
  created_at  TEXT    NOT NULL,
  -- Exactly one subject. Two would make "whose picture is this" a question with two answers,
  -- and none would make the row unreachable from every read path there is.
  CHECK ((outing_id IS NOT NULL) + (event_id IS NOT NULL) + (host_key IS NOT NULL) = 1)
);

INSERT INTO image_new (id, outing_id, tier, url, local_path, width, height, licence,
                       attribution, author, source_url, distance_m, is_primary, rights,
                       created_at)
  SELECT id, outing_id, tier, url, local_path, width, height, licence,
         attribution, author, source_url, distance_m, is_primary, rights, created_at
    FROM image;

DROP TABLE image;
ALTER TABLE image_new RENAME TO image;

CREATE INDEX image_outing ON image (outing_id, is_primary);
CREATE INDEX image_event  ON image (event_id, is_primary);
CREATE INDEX image_host   ON image (host_key, is_primary);

-- One picture per subject per source page. The repair and search stages both re-run happily,
-- and without this a second run would stack duplicates rather than recognise its own work.
CREATE UNIQUE INDEX image_event_source ON image (event_id, source_url)
  WHERE event_id IS NOT NULL AND source_url IS NOT NULL;
CREATE UNIQUE INDEX image_host_source  ON image (host_key, source_url)
  WHERE host_key IS NOT NULL AND source_url IS NOT NULL;
