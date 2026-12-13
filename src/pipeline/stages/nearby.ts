import type { Db } from "../../db/index.ts";
import { geohash, haversineM, normalizeName } from "../../lib/geo.ts";
import { nowIso, tx } from "../../db/index.ts";
import { harvestBbox, runQuery, type OverpassElement } from "../sources/overpass.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * The things that decide a trip without ever being the reason for one.
 *
 * A toilet, a bench, somewhere to eat, a covered shelter when it starts raining. None of
 * these is why you drive anywhere, and with a one- and a three-year-old any of them can
 * decide whether you stay twenty minutes or three hours.
 *
 * These were left out of the main harvest for a good reason: across a 150 km box, benches
 * and car parks run to tens of thousands of rows, and they are only meaningful within
 * walking distance of somewhere worth going. That reasoning was right about the *scope* and
 * wrong about the *method* — it assumed a query per outing. One query per kind for the whole
 * region, matched locally against a grid, is nine requests total and leaves the useful rows
 * attached where they belong.
 *
 * Attached as `supporting`, never as an anchor: a picnic table does not make a field an
 * outing, and `facts` only reads these to answer "is there a toilet", never to justify a
 * place existing.
 */

/** How close a companion has to be to count as "there". */
const WALKING_M = 350;

type Companion = {
  kind: string;
  filter: string;
  /** Some things are worth a longer walk than others. */
  radiusM?: number;
};

const COMPANIONS: Companion[] = [
  { kind: "toilets", filter: '["amenity"="toilets"]' },
  { kind: "restaurant", filter: '["amenity"~"^(restaurant|cafe|biergarten|fast_food|pub)$"]' },
  // A Wanderheim is a pub-shaped thing on a hill that serves food to walkers, and it is
  // exactly what settles whether a family stays for lunch. It is almost never tagged
  // `amenity=restaurant`: the local convention is `tourism=alpine_hut` (or the unstaffed
  // `wilderness_hut`). Overpass filters AND their conditions, so a different key needs its
  // own query rather than another arm of the restaurant regex.
  //
  // 600 m, not the 350 m default, and the Eninger Weide is the case that settles it:
  // "Wanderheim Eninger Weide" sits 463 m from the Wildschweingehege, so at 350 m the hut
  // was fetched and then thrown away, and the outing kept `food_onsite = NULL` while a
  // kitchen with posted opening hours stood five minutes up the path. The default radius
  // asks "is this right here", which is the right question for a bench and the wrong one
  // for a Wanderheim: a hut is by construction somewhere you walk to, set back from the car
  // park, and a family already walking to a wildlife enclosure will happily walk on to
  // lunch. Deliberately not applied to `restaurant` — a Gasthof 500 m away is in the
  // village, and you would drive to it rather than call it on-site.
  { kind: "hut", filter: '["tourism"~"^(alpine_hut|wilderness_hut)$"]', radiusM: 600 },
  { kind: "picnic", filter: '["tourism"="picnic_site"]' },
  { kind: "bbq", filter: '["amenity"="bbq"]' },
  // `leisure=firepit` is the documented tag and `leisure=fireplace` is a common local
  // variant; both are the same thing to a family deciding whether they can bring sausages.
  { kind: "firepit", filter: '["leisure"~"^(firepit|fireplace)$"]' },
  { kind: "shelter", filter: '["amenity"="shelter"]' },
  { kind: "water_point", filter: '["amenity"="drinking_water"]' },
  { kind: "bench", filter: '["amenity"="bench"]', radiusM: 150 },
  { kind: "viewpoint", filter: '["tourism"="viewpoint"]' },
  { kind: "playground_near", filter: '["leisure"="playground"]', radiusM: 500 },
];

export type NearbyStats = {
  kinds: number;
  fetched: number;
  stored: number;
  attached: number;
  failed: Array<{ kind: string; error: string }>;
};

export async function harvestNearby(
  db: Db,
  opts: { radiusKm?: number; force?: boolean; only?: string[] } = {},
): Promise<NearbyStats> {
  const stats: NearbyStats = { kinds: 0, fetched: 0, stored: 0, attached: 0, failed: [] };
  const runId = startRun(db, "nearby");

  try {
    const bbox = harvestBbox(opts.radiusKm ?? 75);
    const wanted = opts.only?.length
      ? COMPANIONS.filter((c) => opts.only!.includes(c.kind))
      : COMPANIONS;

    // Outings are indexed once and reused for every kind.
    const outings = db
      .prepare(
        `SELECT id, lat, lon FROM outing WHERE status IN ('candidate','published')`,
      )
      .all() as Array<{ id: number; lat: number; lon: number }>;
    const CELL = 0.01; // ~1.1 km of latitude
    const grid = new Map<string, Array<{ id: number; lat: number; lon: number }>>();
    for (const o of outings) {
      const k = `${Math.floor(o.lat / CELL)}:${Math.floor(o.lon / CELL)}`;
      const list = grid.get(k);
      if (list) list.push(o);
      else grid.set(k, [o]);
    }

    for (const c of wanted) {
      stats.kinds++;
      let elements: OverpassElement[];
      try {
        elements = await fetchKind(db, c, bbox, opts.force ?? false);
      } catch (err) {
        stats.failed.push({ kind: c.kind, error: (err as Error).message });
        process.stdout.write(`  ${c.kind.padEnd(17)} FAILED  ${(err as Error).message}\n`);
        continue;
      }
      stats.fetched += elements.length;

      const radius = c.radiusM ?? WALKING_M;
      const { stored, attached } = store(db, c.kind, elements, grid, CELL, radius);
      stats.stored += stored;
      stats.attached += attached;
      process.stdout.write(
        `  ${c.kind.padEnd(17)} ${String(elements.length).padStart(6)} found, ` +
          `${attached} attached within ${radius} m\n`,
      );
    }

    finishRun(db, runId, stats.failed.length > 0 ? "failed" : "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * This stage used to speak to Overpass on its own: one hard-coded mirror, no gap between
 * queries, one retry. That is why its kinds failed as a group while the main harvest, going
 * through `runQuery`, only ever lost the odd tile — a single loaded mirror refuses
 * everything, and nine single-tag queries over a 150 km box arriving back to back is
 * exactly the traffic Overpass sheds first.
 *
 * Sharing `runQuery` buys the rotation across three mirrors, the module-wide polite gap
 * (which now spans every Overpass caller in a run, not just this loop) and the generous
 * per-round backoff, and removes a second, worse copy of fetch-and-parse.
 */

async function fetchKind(
  db: Db,
  c: Companion,
  bbox: { south: number; west: number; north: number; east: number },
  force: boolean,
): Promise<OverpassElement[]> {
  const query = `[out:json][timeout:180];
nwr${c.filter}(${bbox.south},${bbox.west},${bbox.north},${bbox.east});
out center tags;`;

  return runQuery(db, query, force);
}

/**
 * Store only the companions that are actually near something.
 *
 * The region has tens of thousands of benches and almost none of them are beside an outing.
 * Filtering before the insert keeps the `poi` table meaningful — everything in it is either
 * a place worth going or something attached to one — instead of turning it into a copy of
 * OpenStreetMap.
 */
function store(
  db: Db,
  kind: string,
  elements: OverpassElement[],
  grid: Map<string, Array<{ id: number; lat: number; lon: number }>>,
  cell: number,
  radiusM: number,
): { stored: number; attached: number } {
  const insertPoi = db.prepare(
    `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES ('osm', ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ODbL', '© OpenStreetMap contributors', ?, ?)
     ON CONFLICT(source_kind, external_id) DO UPDATE SET
       name = excluded.name, tags = excluded.tags, last_seen_at = excluded.last_seen_at`,
  );
  const findPoi = db.prepare(
    "SELECT id FROM poi WHERE source_kind = 'osm' AND external_id = ?",
  );
  const link = db.prepare(
    `INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'supporting', ?)
     ON CONFLICT DO NOTHING`,
  );

  let stored = 0;
  let attached = 0;
  const now = nowIso();

  tx(db, () => {
    for (const el of elements) {
      const lat = el.lat ?? el.center?.lat;
      const lon = el.lon ?? el.center?.lon;
      if (typeof lat !== "number" || typeof lon !== "number") continue;

      // Which outings is this within walking distance of?
      const ci = Math.floor(lat / cell);
      const cj = Math.floor(lon / cell);
      const hits: Array<{ id: number; m: number }> = [];
      for (let di = -1; di <= 1; di++) {
        for (let dj = -1; dj <= 1; dj++) {
          for (const o of grid.get(`${ci + di}:${cj + dj}`) ?? []) {
            const m = haversineM({ lat, lon }, o);
            if (m <= radiusM) hits.push({ id: o.id, m });
          }
        }
      }
      if (hits.length === 0) continue;

      const externalId = `${el.type}/${el.id}`;
      const name = el.tags?.["name"] ?? null;
      insertPoi.run(
        externalId,
        name,
        name ? normalizeName(name) : null,
        lat,
        lon,
        geohash(lat, lon),
        kind,
        JSON.stringify(el.tags ?? {}),
        now,
        now,
      );
      const row = findPoi.get(externalId) as { id: number } | undefined;
      if (!row) continue;
      stored++;

      for (const hit of hits) {
        link.run(hit.id, row.id, Math.round(hit.m));
        attached++;
      }
    }
  });

  return { stored, attached };
}
