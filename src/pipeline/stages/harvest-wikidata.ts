import type { Db } from "../../db/index.ts";
import { tx } from "../../db/index.ts";
import { geohashNameKey } from "../../lib/geo.ts";
import { fetchClass, WIKIDATA_CLASSES } from "../sources/wikidata.ts";
import { addSourceRef, upsertPoi } from "../poi-repo.ts";
import { isExcluded } from "../exclusions.ts";
import { finishRun, startRun } from "../run.ts";

const LICENCE = "CC0-1.0";
const ATTRIBUTION = "Wikidata contributors";

export type WikidataStats = {
  fetched: number;
  inserted: number;
  updated: number;
  skippedExcluded: number;
  withImage: number;
  withArticle: number;
  byKind: Record<string, number>;
  failed: Array<{ label: string; error: string }>;
};

/**
 * Wikidata pass.
 *
 * Sparser than OSM but higher quality per row, and it carries two things OSM does not: a
 * German Wikipedia article (real prose we may cite, and evidence a place is notable) and
 * often a freely licensed photograph, which is rung one of the image ladder.
 */
export async function harvestWikidata(
  db: Db,
  opts: { radiusKm?: number; force?: boolean } = {},
): Promise<WikidataStats> {
  const radiusKm = opts.radiusKm ?? 75;
  const stats: WikidataStats = {
    fetched: 0,
    inserted: 0,
    updated: 0,
    skippedExcluded: 0,
    withImage: 0,
    withArticle: 0,
    byKind: {},
    failed: [],
  };

  const runId = startRun(db, "harvest-wikidata");

  try {
    for (const cls of WIKIDATA_CLASSES) {
      let rows;
      try {
        rows = await fetchClass(db, cls.qid, radiusKm, opts.force ?? false);
      } catch (err) {
        stats.failed.push({ label: `${cls.kind} (${cls.qid})`, error: (err as Error).message });
        process.stdout.write(`  ${cls.kind.padEnd(14)} FAILED  ${(err as Error).message}\n`);
        continue;
      }

      stats.fetched += rows.length;
      process.stdout.write(
        `  ${cls.kind.padEnd(14)} ${String(rows.length).padStart(6)} items\n`,
      );

      tx(db, () => {
        for (const row of rows) {
          if (
            isExcluded(db, [
              { kind: "wikidata_id", key: row.qid },
              { kind: "geohash_name", key: geohashNameKey(row.lat, row.lon, row.name) },
            ])
          ) {
            stats.skippedExcluded++;
            continue;
          }

          const { id, isNew } = upsertPoi(db, {
            sourceKind: "wikidata",
            externalId: row.qid,
            name: row.name,
            lat: row.lat,
            lon: row.lon,
            kind: cls.kind,
            isAnchor: cls.anchor,
            tags: {
              wikidata_class: cls.qid,
              ...(row.image ? { image: row.image } : {}),
              ...(row.article ? { wikipedia: row.article } : {}),
            },
            licence: LICENCE,
            attribution: ATTRIBUTION,
          });

          if (isNew) stats.inserted++;
          else stats.updated++;
          stats.byKind[cls.kind] = (stats.byKind[cls.kind] ?? 0) + 1;

          addSourceRef(db, {
            subjectKind: "poi",
            subjectId: id,
            sourceKind: "wikidata",
            externalId: row.qid,
            url: `https://www.wikidata.org/wiki/${row.qid}`,
            title: row.name,
            licence: LICENCE,
            attribution: ATTRIBUTION,
          });

          if (row.article) {
            stats.withArticle++;
            addSourceRef(db, {
              subjectKind: "poi",
              subjectId: id,
              sourceKind: "wikipedia",
              externalId: row.article,
              url: row.article,
              title: row.name,
              licence: "CC-BY-SA-4.0",
              attribution: "Wikipedia contributors",
            });
          }

          // The Commons file URL is kept in poi.tags.image and promoted into the `image`
          // table during clustering, once there is an outing for it to belong to. The
          // individual file's licence is checked at that point, not assumed here.
          if (row.image) stats.withImage++;
        }
      });
    }

    finishRun(db, runId, stats.failed.length > 0 ? "failed" : "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}
