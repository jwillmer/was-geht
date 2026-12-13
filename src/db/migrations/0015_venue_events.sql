-- 0015_venue_events — a calendar that belongs to a PLACE, plus the two fields a card needs.
--
-- WHAT CHANGED AND WHY, in the order it matters.
--
-- 1. `coord_precision` gains 'venue'. 0012 wrote municipality centroids because a municipal
--    calendar publishes a venue as prose and nothing else: "zwischen den Rathäusern" cannot
--    become a coordinate without inventing one. A VENUE calendar is a different case. The
--    Freilichtmuseum Beuren's programme is published by the museum, on the museum's own site,
--    about the museum — so the coordinate is the one this database already holds for outing
--    3984, harvested from OSM, not derived from any string.
--
-- 2. `outing_id` may now be written by the pipeline, but ONLY for a venue calendar, and the
--    distinction is the whole point. 0012 forbade it because attaching municipal events to
--    outings BY COORDINATE measured 59% wrong. A venue calendar is attached BY IDENTITY: the
--    config row names outing 3984, so there is no matching step to be wrong about. No
--    coordinate is compared, no name is fuzzy-matched, and a mistake here would be a typo in
--    a one-line config rather than a silent 59%.
--
-- 3. `price` and `signup`, both the source's own words, both NULL where nothing is published.
--
--    NULL PRICE IS NOT FREE, and this is the rule the read path must carry. For a PLACE, no
--    fee information reasonably means free — a forest playground has no ticket office. For an
--    EVENT it means unknown: a guided tour we announced as free that costs 8 € at the door is
--    exactly the dud this table is shaped to avoid. A "nur kostenlos" filter must therefore
--    match `price` stating free, never `price IS NULL`.
--
--    `signup` is not a boolean. What a parent needs before setting off is the sentence —
--    "Anmeldung bis 12 Uhr, telefonisch", "Maximal 7 Personen", "Die Veranstaltung ist leider
--    ausgebucht!" — and reducing it to yes/no throws away the deadline, the limit and the
--    phone call. Store what the source wrote; compose nothing.
--
-- SQLite cannot widen a CHECK constraint in place, so the table is rebuilt. Nothing references
-- `event`, the data is re-harvestable in full, and the migration runs inside the runner's
-- transaction.

ALTER TABLE event RENAME TO event_old;

CREATE TABLE event (
  id              INTEGER PRIMARY KEY,
  -- Which parser family produced this row. Municipal: contao_microdata | contao_epoch |
  -- hw_typo3 | kommone_ics | jsonld. Venue: beuren_listing. Only families verified against
  -- real markup are ever written here.
  source_kind     TEXT    NOT NULL,
  external_id     TEXT    NOT NULL,          -- stable per source: a record id, a UID, a slug
  municipality    TEXT    NOT NULL,
  title           TEXT    NOT NULL,
  title_norm      TEXT    NOT NULL,          -- casefolded, umlaut-expanded
  summary         TEXT,                      -- the source's own description, verbatim
  venue_text      TEXT,                      -- the source's own venue string. Never geocoded.
  organizer       TEXT,

  starts_at       TEXT    NOT NULL,          -- ISO 8601, with offset where the source gave one
  ends_at         TEXT,                      -- NULL when the source states no end
  all_day         INTEGER NOT NULL DEFAULT 0,

  -- The source's own words. NULL means the source published nothing — for an event that is
  -- "unknown", never "free".
  price           TEXT,
  -- The sentence a parent needs before setting off: a deadline, a place limit, a phone call,
  -- a cancellation condition. Never reduced to a boolean.
  signup          TEXT,

  lat             REAL,
  lon             REAL,
  coord_precision TEXT    CHECK (coord_precision IN ('municipality', 'venue')),
  drive_minutes   INTEGER,                   -- real OSRM routing

  url             TEXT,
  licence         TEXT,
  attribution     TEXT,

  -- Written by the pipeline ONLY for a venue calendar, where the config names the outing.
  -- Never derived from a coordinate: that measured 59% wrong.
  outing_id       INTEGER REFERENCES outing(id) ON DELETE SET NULL,

  family_ok       INTEGER,
  family_verdict  TEXT,

  first_seen_at   TEXT    NOT NULL,
  last_seen_at    TEXT    NOT NULL,
  UNIQUE (source_kind, external_id)
);

INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, summary,
                   venue_text, organizer, starts_at, ends_at, all_day, lat, lon,
                   coord_precision, drive_minutes, url, licence, attribution, outing_id,
                   family_ok, family_verdict, first_seen_at, last_seen_at)
SELECT id, source_kind, external_id, municipality, title, title_norm, summary,
       venue_text, organizer, starts_at, ends_at, all_day, lat, lon,
       coord_precision, drive_minutes, url, licence, attribution, outing_id,
       family_ok, family_verdict, first_seen_at, last_seen_at
  FROM event_old;

DROP TABLE event_old;

CREATE INDEX event_window ON event (starts_at, drive_minutes);
CREATE INDEX event_municipality ON event (municipality);
CREATE INDEX event_family ON event (family_ok) WHERE family_ok = 1;
