-- 0001_init — see CONTEXT.md for vocabulary and docs/adr/ for why.
--
-- Two layers (ADR 0001): `poi` is the raw harvest, never shown; `outing` is the curated
-- thing worth driving to. Facts are never guessed (ADR 0002) — nullable columns stay null
-- until a source asserts them or the family visits.

-- ---------------------------------------------------------------- raw layer

-- One row per upstream point. Re-harvest upserts on (source_kind, external_id), so
-- running the harvest twice is a no-op rather than a duplication.
CREATE TABLE poi (
  id            INTEGER PRIMARY KEY,
  source_kind   TEXT    NOT NULL,          -- osm | wikidata | geotop | lubw | web | manual
  external_id   TEXT    NOT NULL,          -- 'node/240094529', 'Q160003', 'GT-8124', a url
  name          TEXT,
  name_norm     TEXT,                      -- casefolded, umlaut-expanded, for fuzzy matching
  lat           REAL    NOT NULL,
  lon           REAL    NOT NULL,
  geohash7      TEXT    NOT NULL,          -- ~150 m cell, used for identity that survives id churn
  kind          TEXT,                      -- our taxonomy: playground|ruin|cave|waterfall|tower|...
  is_anchor     INTEGER NOT NULL DEFAULT 0,-- can this alone justify the drive?
  tags          TEXT    NOT NULL DEFAULT '{}',  -- upstream tags verbatim, JSON
  licence       TEXT    NOT NULL,
  attribution   TEXT    NOT NULL,
  first_seen_at TEXT    NOT NULL,
  last_seen_at  TEXT    NOT NULL,          -- lets us notice things that vanished upstream
  UNIQUE (source_kind, external_id)
);
CREATE INDEX poi_geohash    ON poi (geohash7);
CREATE INDEX poi_anchor     ON poi (is_anchor) WHERE is_anchor = 1;
CREATE INDEX poi_kind       ON poi (kind);
CREATE INDEX poi_name_norm  ON poi (name_norm);

-- ---------------------------------------------------------------- curated layer

CREATE TABLE outing (
  id                 INTEGER PRIMARY KEY,
  slug               TEXT    NOT NULL UNIQUE,
  name               TEXT    NOT NULL,
  name_norm          TEXT    NOT NULL,
  summary            TEXT,                 -- our words, grounded in sources only (ADR 0002)
  lat                REAL    NOT NULL,
  lon                REAL    NOT NULL,
  geohash7           TEXT    NOT NULL,

  -- navigation targets the car park, not the spot: the spot is often trackless forest
  parking_lat        REAL,
  parking_lon        REAL,
  parking_distance_m INTEGER,
  parking_note       TEXT,

  drive_minutes      INTEGER,              -- computed once via ORS, never at request time
  drive_km           REAL,
  proximity_ring     INTEGER,              -- 10 | 20 | 40 | 60
  municipality       TEXT,
  district           TEXT,

  walk_km            REAL,                 -- round trip from the car park
  ascent_m           INTEGER,

  endorsement        INTEGER NOT NULL DEFAULT 0,  -- 0-10, see stages/score.ts
  look_at_only       INTEGER NOT NULL DEFAULT 0,  -- nothing for a child to *do*
  gem_candidate      INTEGER NOT NULL DEFAULT 0,  -- found by density, zero web presence
  seasonal           INTEGER NOT NULL DEFAULT 0,
  weather_dependent  INTEGER NOT NULL DEFAULT 0,

  status             TEXT    NOT NULL DEFAULT 'candidate'
                       CHECK (status IN ('candidate','published','rejected','stale')),
  discovery          TEXT    NOT NULL
                       CHECK (discovery IN ('anchor','gem','manual')),

  -- which authority set each field: harvested | computed | human.  Re-sync overwrites
  -- harvested and computed freely and never touches a human one; a conflict becomes drift.
  field_layers       TEXT    NOT NULL DEFAULT '{}',
  extras             TEXT    NOT NULL DEFAULT '{}',  -- long tail; promote to a column when filtered on

  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL
);
CREATE INDEX outing_status    ON outing (status);
CREATE INDEX outing_ring      ON outing (proximity_ring);
CREATE INDEX outing_geohash   ON outing (geohash7);
CREATE INDEX outing_gem       ON outing (gem_candidate) WHERE gem_candidate = 1;

-- Kid-facts. Every column here is expected to be null for most rows — that is the
-- correct value, not a backlog (ADR 0002).
CREATE TABLE outing_facts (
  outing_id         INTEGER PRIMARY KEY REFERENCES outing(id) ON DELETE CASCADE,
  age_min           INTEGER,
  age_max           INTEGER,
  duration_minutes  INTEGER,
  stroller_ok       INTEGER,
  carrier_needed    INTEGER,
  toilets           INTEGER,
  changing_table    INTEGER,
  food_onsite       INTEGER,
  picnic_ok         INTEGER,
  bbq_ok            INTEGER,
  shade             INTEGER,
  cost_adult_cents  INTEGER,
  cost_child_cents  INTEGER,
  cost_note         TEXT,
  opening_hours     TEXT,                  -- OSM opening_hours syntax
  season_mask       INTEGER,               -- 12-bit month bitmask
  weather           TEXT                   -- JSON array: ["sun","rain_ok","hot_ok"]
);

-- Which POIs make up an outing, and in what capacity.
CREATE TABLE outing_poi (
  outing_id  INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  poi_id     INTEGER NOT NULL REFERENCES poi(id)    ON DELETE CASCADE,
  role       TEXT    NOT NULL CHECK (role IN ('anchor','payoff','supporting','parking')),
  distance_m INTEGER,
  PRIMARY KEY (outing_id, poi_id)
);
CREATE INDEX outing_poi_poi ON outing_poi (poi_id);

-- ---------------------------------------------------------------- open vocabulary

CREATE TABLE tag (
  id    INTEGER PRIMARY KEY,
  key   TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  kind  TEXT NOT NULL CHECK (kind IN ('payoff','feature','theme','terrain'))
);

CREATE TABLE outing_tag (
  outing_id  INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tag(id)    ON DELETE CASCADE,
  confidence INTEGER,                      -- 0-100
  evidence   TEXT,                         -- what asserted it; never a bare guess
  PRIMARY KEY (outing_id, tag_id)
);
CREATE INDEX outing_tag_tag ON outing_tag (tag_id);

-- ---------------------------------------------------------------- provenance

CREATE TABLE source_ref (
  id           INTEGER PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('poi','outing')),
  subject_id   INTEGER NOT NULL,
  source_kind  TEXT NOT NULL,
  external_id  TEXT,
  url          TEXT,
  title        TEXT,
  licence      TEXT,
  attribution  TEXT,
  fetched_at   TEXT NOT NULL,
  raw          TEXT,                       -- payload as fetched, for re-derivation
  UNIQUE (subject_kind, subject_id, source_kind, external_id)
);
CREATE INDEX source_ref_subject ON source_ref (subject_kind, subject_id);

-- ---------------------------------------------------------------- web mining

-- One occurrence of a place name on a page. Not a POI: mentions are resolved onto POIs.
--
-- UNUSED. Nothing writes this table and nothing reads it: web mining was designed and never
-- built, and `outing.endorsement` is computed in stages/score.ts from evidence we actually
-- hold -- an article, a photograph, agreeing registers. Kept because the design still stands
-- and the shape is the one mining would emit, but do not read a row count here as a signal:
-- it is zero, and has always been zero.
CREATE TABLE mention (
  id                INTEGER PRIMARY KEY,
  url               TEXT    NOT NULL,
  url_hash          TEXT    NOT NULL,
  page_title        TEXT,
  name_raw          TEXT    NOT NULL,
  name_norm         TEXT    NOT NULL,
  context           TEXT,                  -- surrounding sentence
  is_family_source  INTEGER NOT NULL DEFAULT 0,
  source_weight     REAL    NOT NULL DEFAULT 1.0,
  found_by          TEXT    NOT NULL CHECK (found_by IN ('seed','fanout')),
  query             TEXT,                  -- the fan-out query that surfaced it
  resolved_poi_id   INTEGER REFERENCES poi(id)    ON DELETE SET NULL,
  resolved_outing_id INTEGER REFERENCES outing(id) ON DELETE SET NULL,
  resolution        TEXT    NOT NULL DEFAULT 'pending'
                      CHECK (resolution IN ('pending','auto','manual','unresolvable')),
  match_score       REAL,
  fetched_at        TEXT    NOT NULL,
  UNIQUE (url_hash, name_norm)
);
CREATE INDEX mention_resolution ON mention (resolution);
CREATE INDEX mention_name_norm  ON mention (name_norm);
CREATE INDEX mention_outing     ON mention (resolved_outing_id);

-- ---------------------------------------------------------------- exclusions (ADR 0004)

-- One decision writes several rows, one per derived key, sharing a group_id. Checked at the
-- top of every pipeline stage before any spend.
CREATE TABLE exclusion (
  id         INTEGER PRIMARY KEY,
  key_kind   TEXT NOT NULL CHECK (key_kind IN
               ('osm_id','wikidata_id','geotop_id','url','search_query','anchor_poi','geohash_name')),
  key        TEXT NOT NULL,
  reason     TEXT NOT NULL CHECK (reason IN
               ('not_an_outing','dull_for_kids','no_public_access','gone','too_far',
                'unverifiable','junk_source')),
  permanent  INTEGER NOT NULL,             -- hard reasons never reopen; soft ones may
  note       TEXT,
  group_id   TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  decided_by TEXT NOT NULL CHECK (decided_by IN ('human','pipeline')),
  UNIQUE (key_kind, key)
);
CREATE INDEX exclusion_group ON exclusion (group_id);

-- Reversible "not today". Deliberately NOT an exclusion: a fast thumb on a restless
-- Saturday must not erode the database.
CREATE TABLE snooze (
  outing_id  INTEGER PRIMARY KEY REFERENCES outing(id) ON DELETE CASCADE,
  until      TEXT NOT NULL,
  reason     TEXT,
  created_at TEXT NOT NULL
);

-- ---------------------------------------------------------------- the family's own data

-- Never written by any automated process. The highest-trust data in the system.
CREATE TABLE visit (
  id         INTEGER PRIMARY KEY,
  outing_id  INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  visited_on TEXT    NOT NULL,
  rating     INTEGER CHECK (rating BETWEEN 1 AND 5),
  kids_ages  TEXT,                         -- JSON array of ages at the time
  weather    TEXT,
  note       TEXT,
  created_at TEXT    NOT NULL
);
CREATE INDEX visit_outing ON visit (outing_id);
CREATE INDEX visit_date   ON visit (visited_on);

CREATE TABLE collection (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  slug       TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL DEFAULT 'list' CHECK (kind IN ('list','favourites')),
  owner      TEXT,                          -- null = household. Present so per-person
                                            -- lists can arrive later without a reshape.
  created_at TEXT NOT NULL
);

CREATE TABLE collection_item (
  collection_id INTEGER NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
  outing_id     INTEGER NOT NULL REFERENCES outing(id)     ON DELETE CASCADE,
  added_at      TEXT    NOT NULL,
  PRIMARY KEY (collection_id, outing_id)
);

-- ---------------------------------------------------------------- images

CREATE TABLE image (
  id          INTEGER PRIMARY KEY,
  outing_id   INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  tier        TEXT    NOT NULL CHECK (tier IN
                ('family','wikimedia','mapillary','flickr','generated')),
  url         TEXT,
  local_path  TEXT,
  width       INTEGER,
  height      INTEGER,
  licence     TEXT,
  attribution TEXT,
  author      TEXT,
  source_url  TEXT,
  distance_m  INTEGER,                     -- how far from the outing it was taken
  is_primary  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL
);
CREATE INDEX image_outing ON image (outing_id, is_primary);

-- ---------------------------------------------------------------- re-sync bookkeeping

-- Upstream now contradicts a human-set field. Recorded, never applied. Safe to ignore.
CREATE TABLE drift (
  id             INTEGER PRIMARY KEY,
  outing_id      INTEGER NOT NULL REFERENCES outing(id) ON DELETE CASCADE,
  field          TEXT    NOT NULL,
  human_value    TEXT,
  upstream_value TEXT,
  source_kind    TEXT,
  noticed_at     TEXT    NOT NULL,
  resolved_at    TEXT
);
CREATE INDEX drift_open ON drift (outing_id) WHERE resolved_at IS NULL;

CREATE TABLE pipeline_run (
  id          INTEGER PRIMARY KEY,
  stage       TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','failed')),
  stats       TEXT,
  error       TEXT
);

-- Stages are resumable and rate-limited; nothing is fetched twice.
CREATE TABLE fetch_cache (
  url_hash   TEXT PRIMARY KEY,
  url        TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  status     INTEGER,
  body       TEXT,
  etag       TEXT
);

-- ---------------------------------------------------------------- search

CREATE VIRTUAL TABLE outing_fts USING fts5(name, summary, tags, content='');
