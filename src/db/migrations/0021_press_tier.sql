-- 0021_press_tier — a picture whose publisher stated a reuse grant AND a per-image credit.
--
-- WHY A TIER AND NOT A THIRD `rights` VALUE. The obvious move was `rights = 'press'`, and it is
-- wrong. `rights` is not a description, it is a PURGE KEY: its whole operational meaning is
--
--     DELETE FROM image WHERE rights = 'unverified';
--
-- which runs before this app is ever reachable from outside the house. It is read as two-state
-- in `core/outings.ts` (`CASE i.rights WHEN 'free' THEN 0 ELSE 1 END`), in 0019's CHECK, in
-- `photos-repair`'s dedupe predicate and in the README's one-line purge. A third value turns
-- that one-liner into a decision every future reader has to re-make, and the first person who
-- types `WHERE rights = 'unverified'` from memory ships credited press photographs into a
-- public deployment. So the grant is recorded where it cannot leak past the purge.
--
-- Beuren's press page states: "Das Bildmaterial steht ihnen kostenfrei zur Nutzung zur
-- Verfügung unter der Verwendung des jeweiligen Bildnachweises." That is a real grant — and it
-- names an audience, "für die Presse- und Öffentlichkeitsarbeit", which a private household
-- tool is probably not. Probably-not is UNDECIDED, and undecided belongs inside the purge.
-- `rights` therefore stays 'unverified'; `tier = 'press'` records that the publisher said
-- something, which is strictly more than a Netzfund has going for it.
--
-- WHAT IT BUYS TODAY. `IMAGE_ORDER` had no tiebreak below `tier`, so which of two 'web'
-- 'unverified' rows a card showed was undefined — a Bing scrape and a museum's own credited
-- photograph sorted by nothing. `press` now sits between `flickr` and `web`.
--
-- WHAT IT DELIBERATELY DOES NOT CHANGE. Rights still outrank tier, so a free Wikimedia picture
-- still beats a credited press one. Outing 3984 holds three free Commons rows, so its cards go
-- on showing a stone carving while five photographs of children cooking sit below them. That is
-- the ladder being right about rights and wrong about pictures, and swapping the two is a
-- policy decision about what this house is willing to show — not something a migration should
-- make quietly.

CREATE TABLE image_new (
  id          INTEGER PRIMARY KEY,
  outing_id   INTEGER REFERENCES outing(id) ON DELETE CASCADE,
  event_id    INTEGER REFERENCES event(id)  ON DELETE CASCADE,
  host_key    TEXT,
  tier        TEXT    NOT NULL CHECK (tier IN
                ('family','wikimedia','destination_one','mapillary','flickr','press','web',
                 'generated')),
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

-- The rows `press-photos` already wrote as 'web', promoted in place. It is the only stage that
-- writes from a page carrying a grant, so the source_url is a sufficient and exact selector.
UPDATE image
   SET tier = 'press'
 WHERE rights = 'unverified'
   AND source_url LIKE 'https://www.freilichtmuseum-beuren.de/service/presse/pressebilder%';
