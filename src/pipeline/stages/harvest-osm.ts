import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { finishRun, startRun } from "../run.ts";
import { geohash, geohashNameKey, normalizeName } from "../../lib/geo.ts";
import {
  elementCoords,
  elementExternalId,
  fetchAll,
  harvestBbox,
  type OverpassElement,
} from "../sources/overpass.ts";
import {
  ALL_SELECTORS,
  NAME_ANCHOR_RE,
  playgroundIsAnchor,
  type Selector,
} from "../taxonomy.ts";
import { isExcluded } from "../exclusions.ts";

const OSM_LICENCE = "ODbL-1.0";
const OSM_ATTRIBUTION = "© OpenStreetMap contributors";

/**
 * Works out what a swept element is when it arrived by name rather than by tag.
 * Falls back to the first selector whose tag filter the element happens to satisfy.
 */
function inferKind(tags: Record<string, string>): { kind: string; anchor: boolean } {
  for (const sel of ALL_SELECTORS) {
    const m = sel.filter.matchAll(/\["([^"]+)"="([^"]+)"\]/g);
    let all = true;
    let any = false;
    for (const [, k, v] of m) {
      any = true;
      if (tags[k!] !== v) {
        all = false;
        break;
      }
    }
    if (any && all) return { kind: sel.kind, anchor: sel.anchor };
  }
  return { kind: "named_feature", anchor: true };
}

export type HarvestStats = {
  fetched: number;
  inserted: number;
  updated: number;
  skippedNoCoords: number;
  skippedExcluded: number;
  anchors: number;
  byKind: Record<string, number>;
  /** Selectors that could not be fetched this run. Re-running costs only these. */
  failed: Array<{ label: string; error: string }>;
};

export async function harvestOsm(
  db: Db,
  opts: { radiusKm?: number; force?: boolean; only?: string[]; sweepTiles?: number } = {},
): Promise<HarvestStats> {
  const bbox = harvestBbox(opts.radiusKm ?? 75);
  const stats: HarvestStats = {
    fetched: 0,
    inserted: 0,
    updated: 0,
    skippedNoCoords: 0,
    skippedExcluded: 0,
    anchors: 0,
    byKind: {},
    failed: [],
  };

  const runId = startRun(db, "harvest-osm");

  try {
    for await (const group of fetchAll(db, bbox, opts)) {
      if (group.error) {
        stats.failed.push({ label: group.label, error: group.error });
        process.stdout.write(`  ${group.label.padEnd(14)} FAILED  ${group.error}\n`);
        continue;
      }

      stats.fetched += group.elements.length;
      process.stdout.write(
        `  ${group.label.padEnd(14)} ${String(group.elements.length).padStart(6)} elements\n`,
      );

      tx(db, () => {
        for (const el of group.elements) {
          upsertElement(db, el, group.selector, stats);
        }
      });
    }

    // A run that lost some selectors is not a clean run, even though its data is sound.
    finishRun(db, runId, stats.failed.length > 0 ? "failed" : "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

function upsertElement(
  db: Db,
  el: OverpassElement,
  selector: Selector | null,
  stats: HarvestStats,
): void {
  const coords = elementCoords(el);
  if (!coords) {
    stats.skippedNoCoords++;
    return;
  }

  const tags = el.tags ?? {};
  const externalId = elementExternalId(el);
  const name = tags["name"] ?? null;
  const nameNorm = name ? normalizeName(name) : null;

  // Exclusions are checked before any work, by every key this thing could be known
  // under (ADR 0004).
  if (
    isExcluded(db, [
      { kind: "osm_id", key: externalId },
      { kind: "geohash_name", key: geohashNameKey(coords.lat, coords.lon, name) },
    ])
  ) {
    stats.skippedExcluded++;
    return;
  }

  let kind: string;
  let anchor: boolean;

  if (selector) {
    kind = selector.kind;
    anchor = selector.anchor;
    if (kind === "playground") {
      anchor = playgroundIsAnchor(tags, nameNorm ?? "");
    }
  } else {
    const inferred = inferKind(tags);
    kind = inferred.kind;
    // Arrived via the name sweep, so the name itself is the evidence.
    anchor = inferred.anchor || (nameNorm ? NAME_ANCHOR_RE.test(nameNorm) : false);
  }

  const now = nowIso();
  const result = db
    .prepare(
      `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7,
                        kind, is_anchor, tags, licence, attribution,
                        first_seen_at, last_seen_at)
       VALUES ('osm', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_kind, external_id) DO UPDATE SET
         name         = excluded.name,
         name_norm    = excluded.name_norm,
         lat          = excluded.lat,
         lon          = excluded.lon,
         geohash7     = excluded.geohash7,
         tags         = excluded.tags,
         last_seen_at = excluded.last_seen_at,
         -- an element can be found by several selectors; anchor status is sticky
         is_anchor    = max(poi.is_anchor, excluded.is_anchor),
         kind         = CASE WHEN poi.kind = 'named_feature' THEN excluded.kind ELSE poi.kind END`,
    )
    .run(
      externalId,
      name,
      nameNorm,
      coords.lat,
      coords.lon,
      geohash(coords.lat, coords.lon),
      kind,
      anchor ? 1 : 0,
      JSON.stringify(tags),
      OSM_LICENCE,
      OSM_ATTRIBUTION,
      now,
      now,
    );

  if (result.changes > 0) {
    // SQLite reports 1 change for both paths; distinguish by whether we just created it.
    const isNew = (result.lastInsertRowid ?? 0) !== 0 && wasInserted(db, externalId, now);
    if (isNew) stats.inserted++;
    else stats.updated++;
  }
  if (anchor) stats.anchors++;
  stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1;
}

function wasInserted(db: Db, externalId: string, now: string): boolean {
  const row = db
    .prepare("SELECT first_seen_at FROM poi WHERE source_kind = 'osm' AND external_id = ?")
    .get(externalId) as { first_seen_at: string } | undefined;
  return row?.first_seen_at === now;
}
