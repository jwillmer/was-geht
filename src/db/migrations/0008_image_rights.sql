-- 0008_image_rights — every photograph says, in the schema, whether we may publish it.
--
-- Until now every image row came from Wikimedia Commons and carried a real licence and a
-- named author, because `photos:licences` deleted the twenty-three that did not. That
-- discipline stands. What changes is that the family has decided to fill the remaining
-- six hundred blank cards with pictures found on the open web, for private use in the
-- house and nowhere else — most of those places are unpromoted forest playgrounds and
-- unnamed ruins that Commons has never photographed and never will.
--
-- That decision is only safe if it is reversible by someone who was not in the room when it
-- was taken. Hence a column rather than a convention: the provenance of a photograph is a
-- fact about the row, queryable, and
--
--   DELETE FROM image WHERE rights = 'unverified';
--
-- is a complete and sufficient purge. Nothing unfree may hide anywhere else — which is why
-- an unverified row records the page it was found on as well as the file, and leaves
-- `licence`, `attribution` and `author` NULL. An unknown licence is NULL; writing "unknown"
-- or the name of a warehouse into a field that means something else is how the last mess
-- was made.
--
-- The default is 'free' because every other writer in the codebase sources from Commons and
-- passes a licence gate before it inserts. Only the web stage says 'unverified', and it says
-- so explicitly.
--
-- SQLite cannot alter a CHECK constraint, and `tier` needs a new value, so this is the
-- twelve-step table rebuild rather than an ADD COLUMN. Nothing references `image`, so the
-- rebuild is a copy, a drop and a rename.

CREATE TABLE image_new (
  id          INTEGER PRIMARY KEY,
  outing_id   INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  tier        TEXT    NOT NULL CHECK (tier IN
                ('family','wikimedia','mapillary','flickr','web','generated')),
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
  created_at  TEXT    NOT NULL
);

-- Backfilled explicitly rather than left to the default: these 907 rows are 'free' because
-- each one was checked against Commons' own metadata and given a licence and a named
-- author, not because a DEFAULT clause happened to say so.
INSERT INTO image_new (id, outing_id, tier, url, local_path, width, height, licence,
                       attribution, author, source_url, distance_m, is_primary, rights,
                       created_at)
  SELECT id, outing_id, tier, url, local_path, width, height, licence,
         attribution, author, source_url, distance_m, is_primary, 'free',
         created_at
    FROM image;

DROP TABLE image;
ALTER TABLE image_new RENAME TO image;
CREATE INDEX image_outing ON image (outing_id, is_primary);
