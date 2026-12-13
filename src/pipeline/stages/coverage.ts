import type { Db } from "../../db/index.ts";

/**
 * What the mock asks for, versus what the database can actually answer.
 *
 * Every row here is a field some surface in the design renders. A low number is not a bug
 * report — for most of these NULL is the honest value under ADR 0002, and the design already
 * has to survive a missing field. What this exists for is to say *which* gaps are worth
 * spending a pipeline stage on, and to stop us shipping a card whose meta line is empty for
 * nine outings in ten.
 */

export type CoverageRow = {
  surface: string;
  field: string;
  have: number;
  total: number;
  pct: number;
  /** How the gap would be closed, or why it stays open. */
  note: string;
};

type Check = { surface: string; field: string; sql: string; note: string };

const CHECKS: Check[] = [
  // --- swipe card: what the family sees before deciding ---
  { surface: "card", field: "name", sql: "o.name IS NOT NULL", note: "" },
  { surface: "card", field: "summary", sql: "o.summary IS NOT NULL",
    note: "Wikipedia extract; no article = no summary (ADR 0002)" },
  { surface: "card", field: "photo", sql: "EXISTS (SELECT 1 FROM image i WHERE i.outing_id = o.id)",
    note: "Wikidata P18 plus Commons geosearch; every row carries a licence and an author" },
  { surface: "card", field: "drive_minutes", sql: "o.drive_minutes IS NOT NULL", note: "OSRM" },
  { surface: "card", field: "municipality", sql: "o.municipality IS NOT NULL", note: "Nominatim reverse" },
  { surface: "card", field: "payoff tag", sql:
      `EXISTS (SELECT 1 FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
                WHERE ot.outing_id = o.id AND t.kind = 'payoff')`,
    note: "derived from OSM tags and name" },

  // --- detail: what settles the argument ---
  { surface: "detail", field: "parking", sql: "o.parking_lat IS NOT NULL",
    note: "nearest public car park within 1.5 km" },
  { surface: "detail", field: "walk (m)", sql: "o.parking_distance_m IS NOT NULL",
    note: "straight line from the car park; no pedestrian router exists for us" },
  { surface: "detail", field: "ascent_m", sql: "o.ascent_m IS NOT NULL",
    note: "climb from the car park, EU-DEM 25 m" },
  { surface: "detail", field: "walk_km (route)", sql: "o.walk_km IS NOT NULL",
    note: "stays NULL: public OSRM serves the car profile for /foot too" },
  { surface: "detail", field: "source link", sql:
      `EXISTS (SELECT 1 FROM source_ref sr WHERE sr.subject_kind = 'outing' AND sr.subject_id = o.id)
       OR EXISTS (SELECT 1 FROM outing_poi op JOIN source_ref sr
                    ON sr.subject_kind = 'poi' AND sr.subject_id = op.poi_id
                   WHERE op.outing_id = o.id)`,
    note: "" },

  // --- facts: the filter row, and the "Offene Fragen" prompts ---
  { surface: "facts", field: "any facts row", sql: "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id)",
    note: "" },
  { surface: "facts", field: "age range", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND (f.age_min IS NOT NULL OR f.age_max IS NOT NULL))",
    note: "human only - this is what Offene Fragen collects" },
  { surface: "facts", field: "duration", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.duration_minutes IS NOT NULL)",
    note: "human only" },
  { surface: "facts", field: "stroller_ok", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.stroller_ok IS NOT NULL)",
    note: "matters most - the youngest is 1" },
  { surface: "facts", field: "toilets", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.toilets IS NOT NULL)",
    note: "OSM toilets tag, or a nearby amenity=toilets" },
  { surface: "facts", field: "food_onsite", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.food_onsite IS NOT NULL)",
    note: "nearby amenity=restaurant/cafe/pub or tourism=alpine_hut" },
  { surface: "facts", field: "picnic_ok", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.picnic_ok IS NOT NULL)",
    note: "nearby picnic site, or somewhere a fire is allowed" },
  { surface: "facts", field: "bbq_ok", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.bbq_ok IS NOT NULL)",
    note: "nearby amenity=bbq or leisure=firepit" },
  { surface: "facts", field: "shade", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.shade IS NOT NULL)",
    note: "forest tag (2) or a Wald- name (1); stays low until forest polygons are harvested" },
  { surface: "facts", field: "indoor", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.indoor IS NOT NULL)",
    note: "under a roof, for a wet Saturday; NULL where nothing says either way" },
  { surface: "facts", field: "cost", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND (f.cost_adult_cents IS NOT NULL OR f.cost_note IS NOT NULL))",
    note: "OSM fee/charge tags" },
  { surface: "facts", field: "opening_hours", sql:
      "EXISTS (SELECT 1 FROM outing_facts f WHERE f.outing_id = o.id AND f.opening_hours IS NOT NULL)",
    note: "OSM opening_hours, already harvested into poi.tags" },

  // --- family-generated: empty until the app is used, by design ---
  // Any account's, not the household's alone. This is a report on how much of the corpus has
  // been touched by a person at all, and narrowing it to one account would understate that
  // while making a number that reads as global depend on who happened to run the pipeline.
  { surface: "family", field: "visited", sql: "EXISTS (SELECT 1 FROM visit v WHERE v.outing_id = o.id)",
    note: "grows with use" },
  { surface: "family", field: "human-edited field", sql:
      // Two shapes since migration 0023: the layer stamp, which is what hand-answered facts
      // looked like before accounts, and the per-user overlay, which is what they look like
      // now. Counting only the first would show this line falling as the app is used.
      `(o.field_layers LIKE '%human%'
        OR EXISTS (SELECT 1 FROM user_outing_facts uf WHERE uf.outing_id = o.id))`,
    note: "grows with use" },
];

export function coverage(db: Db, opts: { maxDriveMinutes?: number } = {}): CoverageRow[] {
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const scope = `FROM outing o
                  WHERE o.status = 'published'
                    AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?`;

  const { total } = db.prepare(`SELECT count(*) AS total ${scope}`).get(maxDrive) as {
    total: number;
  };

  return CHECKS.map((c) => {
    const { have } = db
      .prepare(`SELECT count(*) AS have ${scope} AND (${c.sql})`)
      .get(maxDrive) as { have: number };
    return {
      surface: c.surface,
      field: c.field,
      have,
      total,
      pct: total === 0 ? 0 : Math.round((have / total) * 100),
      note: c.note,
    };
  });
}
