-- 0010_destination_one_tier — a fourth kind of photograph, and the first free one that is
-- not from Wikimedia Commons.
--
-- destination.one (the Toubiz open-data pool, meta.et4.de) publishes every medium with its
-- OWN licence and its OWN photographer, per file rather than per record:
--
--   {"url":"http://img.oastatic.com/img/42293944/.jpg","type":"image/jpeg",
--    "source":"Walter Biselli","license":"CC-BY-SA","value":"Schloss Lichtenstein"}
--
-- That is a real licence and a named author, which is exactly what `rights = 'free'` means
-- in this schema and what every open-web picture lacks. So these rows are free, and they
-- must survive `DELETE FROM image WHERE rights = 'unverified'` — the purge migration 0008
-- promised the household — for the same reason the Commons rows do.
--
-- `tier` is a new value rather than a reuse of 'web' because the tier says WHERE a
-- photograph came from and the two provenances are not alike: 'web' is a picture a search
-- engine found on somebody's page with no licence attached, and the stage that writes it
-- says `rights = 'unverified'` in the same statement. Folding an attributed open-data
-- photograph into that tier would make `tier = 'web'` mean two things and leave no way to
-- ask which rows came from where — the ambiguity 0008 was written to remove.
--
-- SQLite cannot alter a CHECK constraint, so this is the same twelve-step table rebuild
-- 0008 used. Nothing references `image`, so it is a copy, a drop and a rename. Every
-- existing row keeps its id, its tier and its rights verbatim; nothing is reclassified here.

CREATE TABLE image_new (
  id          INTEGER PRIMARY KEY,
  outing_id   INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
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
  created_at  TEXT    NOT NULL
);

INSERT INTO image_new (id, outing_id, tier, url, local_path, width, height, licence,
                       attribution, author, source_url, distance_m, is_primary, rights,
                       created_at)
  SELECT id, outing_id, tier, url, local_path, width, height, licence,
         attribution, author, source_url, distance_m, is_primary, rights,
         created_at
    FROM image;

DROP TABLE image;
ALTER TABLE image_new RENAME TO image;
CREATE INDEX image_outing ON image (outing_id, is_primary);
