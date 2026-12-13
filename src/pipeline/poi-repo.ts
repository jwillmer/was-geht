import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { geohash, normalizeName } from "../lib/geo.ts";

export type PoiInput = {
  sourceKind: string;
  externalId: string;
  name: string | null;
  lat: number;
  lon: number;
  kind: string;
  isAnchor: boolean;
  tags?: Record<string, unknown>;
  licence: string;
  attribution: string;
};

export type UpsertResult = { id: number; isNew: boolean };

/**
 * Insert or refresh one raw POI.
 *
 * Idempotent on (source_kind, external_id), which is what makes re-harvesting free. Two
 * fields are deliberately sticky rather than overwritten: `is_anchor`, because an element
 * can be found by several selectors and anchor status should not be lost by whichever ran
 * last; and `kind`, once it is more specific than the placeholder the name sweep assigns.
 */
export function upsertPoi(db: Db, input: PoiInput): UpsertResult {
  const now = nowIso();
  const nameNorm = input.name ? normalizeName(input.name) : null;

  const row = db
    .prepare(
      `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7,
                        kind, is_anchor, tags, licence, attribution,
                        first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_kind, external_id) DO UPDATE SET
         name         = excluded.name,
         name_norm    = excluded.name_norm,
         lat          = excluded.lat,
         lon          = excluded.lon,
         geohash7     = excluded.geohash7,
         tags         = excluded.tags,
         last_seen_at = excluded.last_seen_at,
         is_anchor    = max(poi.is_anchor, excluded.is_anchor),
         kind         = CASE WHEN poi.kind = 'named_feature'
                             THEN excluded.kind ELSE poi.kind END
       RETURNING id, first_seen_at`,
    )
    .get(
      input.sourceKind,
      input.externalId,
      input.name,
      nameNorm,
      input.lat,
      input.lon,
      geohash(input.lat, input.lon),
      input.kind,
      input.isAnchor ? 1 : 0,
      JSON.stringify(input.tags ?? {}),
      input.licence,
      input.attribution,
      now,
      now,
    ) as { id: number; first_seen_at: string };

  return { id: row.id, isNew: row.first_seen_at === now };
}

export type SourceRefInput = {
  subjectKind: "poi" | "outing";
  subjectId: number;
  sourceKind: string;
  externalId?: string | null;
  url?: string | null;
  title?: string | null;
  licence?: string | null;
  attribution?: string | null;
  raw?: unknown;
};

/** Records where a fact came from. Provenance is per row, never assumed globally. */
export function addSourceRef(db: Db, input: SourceRefInput): void {
  db.prepare(
    `INSERT INTO source_ref (subject_kind, subject_id, source_kind, external_id, url,
                             title, licence, attribution, fetched_at, raw)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subject_kind, subject_id, source_kind, external_id) DO UPDATE SET
       url         = excluded.url,
       title       = excluded.title,
       fetched_at  = excluded.fetched_at,
       raw         = excluded.raw`,
  ).run(
    input.subjectKind,
    input.subjectId,
    input.sourceKind,
    input.externalId ?? null,
    input.url ?? null,
    input.title ?? null,
    input.licence ?? null,
    input.attribution ?? null,
    nowIso(),
    input.raw === undefined ? null : JSON.stringify(input.raw),
  );
}
