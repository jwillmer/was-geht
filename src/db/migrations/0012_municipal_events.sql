-- 0012_municipal_events — the first thing in this database that expires.
--
-- Everything else here is permanent. A cave is there next year; an outing's `status` is a
-- standing judgement about whether it is worth the drive. An event is true for one afternoon
-- and then it is a dud, and this project's tolerance for duds is the lowest of any rule it
-- has: a family that drives to last year's Mittelaltermarkt has been actively misinformed.
--
-- WHY A SEPARATE TABLE RATHER THAN A VALIDITY WINDOW ON `outing`. Three reasons, and the
-- third is the one that matters.
--
--   1. The cardinality is wrong. `outing` is one row per real-world place, keyed by slug and
--      geohash. The Donaubad hosts a Donaubadfest, a Wasserball evening and a Wassergymnastik
--      course; hanging N validity windows off one place row means the place is no longer the
--      unit.
--   2. `outing.status` means "worth driving to", which does not vary with the clock. An
--      event's admission is a function of NOW. Folding a time-varying predicate into that
--      column turns every existing query into a potential dud-emitter.
--   3. Expiry has to live in ONE place in the read path. `liveEvents()` in core/events.ts is
--      the only way out of this table and it always applies the window, so no future query
--      can forget it. A nullable column on `outing` can be forgotten by any of the fifteen
--      stages that already write there, and the failure is silent.
--
-- WHERE AN EVENT IS. `lat`/`lon` are the MUNICIPALITY's centroid, never the venue's, and
-- `coord_precision` says so in the row rather than in a comment somebody will not read. At
-- village scale the distinction does not survive contact with a drive time — every point in
-- Eningen is within two minutes of every other — so a municipality-level coordinate is
-- sufficient for `maxDriveMinutes`, which is the only thing the deck asks of it.
--
-- `venue_text` is the source's own string: "Waldfreibad Eningen", "zwischen den Rathäusern",
-- or the full street address a komm.ONE ICS puts in LOCATION. It is displayed verbatim and
-- NEVER geocoded. Text a municipality wrote is evidence; a coordinate we derived from that
-- text by guessing would be exactly the false precision ADR 0002 exists to refuse, and the
-- destination.one events measurement showed where it leads — matching events to places by
-- coordinate was 59% wrong, because "100 m" in a dense old town spans the Schloss, the
-- Rathausplatz and the Pfarrbüro.
--
-- `outing_id` exists so a HUMAN can one day say "this Donaubadfest is at that Freibad". The
-- pipeline must never populate it, for the same measured reason.
--
-- `ends_at` IS NULLABLE AND THAT IS DELIBERATE. Only 47 of 134 Eningen events state an end;
-- for the rest the source simply does not say. NULL is the correct value (ADR 0002), and the
-- read path supplies the display rule — an event with no stated end is shown until the end of
-- its start day — rather than this table inventing a fact the municipality never asserted.

CREATE TABLE event (
  id              INTEGER PRIMARY KEY,
  -- Which parser family produced this row: contao_microdata | contao_epoch | hw_typo3 |
  -- kommone_ics | jsonld. Only families verified against real markup on at least two
  -- municipalities are ever written here.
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

  lat             REAL,
  lon             REAL,
  coord_precision TEXT    CHECK (coord_precision IN ('municipality')),
  drive_minutes   INTEGER,                   -- real OSRM routing, median over the town's outings

  url             TEXT,
  licence         TEXT,
  attribution     TEXT,

  -- Human-only. The pipeline never writes this: coordinate attachment measured 59% wrong.
  outing_id       INTEGER REFERENCES outing(id) ON DELETE SET NULL,

  -- Family suitability. NULL means nobody has judged it, which is the correct value until
  -- something does, and `liveEvents` treats NULL as "not shown" rather than "probably fine".
  family_ok       INTEGER,
  family_verdict  TEXT,                      -- 'code_refused' | 'model_ok' | 'model_no' | ...

  first_seen_at   TEXT    NOT NULL,
  last_seen_at    TEXT    NOT NULL,          -- lets a vanished event be noticed
  UNIQUE (source_kind, external_id)
);

-- The deck asks exactly one question of this table: what is on, near enough, soon. One index
-- answers it.
CREATE INDEX event_window ON event (starts_at, drive_minutes);
CREATE INDEX event_municipality ON event (municipality);
CREATE INDEX event_family ON event (family_ok) WHERE family_ok = 1;

-- Where a municipality is, computed once from the outings we already hold there.
--
-- Deliberately NOT a fresh Nominatim geocode. Every municipality in this table already
-- contains routed outings, so its centroid and its drive time can be derived from data this
-- database has verified — real OSRM minutes rather than a geocoded point that would then
-- need routing. It adds no upstream, costs no request, and is better evidence than a
-- forward-geocode of a place name would be.
CREATE TABLE municipality_geo (
  municipality  TEXT    PRIMARY KEY,
  lat           REAL    NOT NULL,
  lon           REAL    NOT NULL,
  drive_minutes INTEGER,
  outing_count  INTEGER NOT NULL,            -- how many rows the centroid was averaged over
  computed_at   TEXT    NOT NULL
);
