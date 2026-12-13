import type { Db } from "../../db/index.ts";
import { tx } from "../../db/index.ts";
import { geohashNameKey } from "../../lib/geo.ts";
import { itemUrl, searchPois } from "../sources/destination-one.ts";
import { addSourceRef, upsertPoi } from "../poi-repo.ts";
import { isExcluded } from "../exclusions.ts";
import { finishRun, startRun } from "../run.ts";

/** Default reach, in metres. `distance` upstream is metres too — see the source module. */
const DEFAULT_RADIUS_M = 60_000;

const ATTRIBUTION = "destination.one open data";

export type DestinationOneStats = {
  /** Raw items the API returned, before anything was refused. */
  returned: number;
  /** What the API says the whole answer holds, for the pages we did not need. */
  overallCount: number;
  /** Places left after the category whitelist and the pool's own duplicates. */
  places: number;
  beyondRadius: number;
  inserted: number;
  updated: number;
  skippedExcluded: number;
  withText: number;
  withImage: number;
  images: number;
  /** Admitted places whose own text is English rather than German. See `textOf`. */
  englishText: number;
  byKind: Record<string, number>;
};

/**
 * The destination.one pass: new places, and nothing else.
 *
 * WHAT THIS IS FOR, said plainly, because the obvious second use was measured and is not
 * there. This source does NOT fill in the photographs our existing cards are missing. Our
 * corpus comes from OSM and Wikidata — density finds, unnamed ruins, forest playgrounds — and
 * this pool is what a district tourism board chose to publish. The two populations barely
 * intersect, and where they do it is almost entirely on outings that are still `candidate` or
 * sit beyond the hour: of the strict coordinate-and-name matches against the whole corpus,
 * exactly one lands on a published outing inside sixty minutes, and that card already had
 * three pictures and a summary. Enriching what we already have from here is not a matcher that
 * needs loosening; it is a population that is not there.
 *
 * The non-overlap is the ARGUMENT FOR the source rather than against it. It brings 31 grill
 * sites on the Alb reachable only on foot, visitor mines, water playgrounds, Wassertretanlagen
 * and gorges, most with a German description under CC-BY or CC-BY-SA and a photograph with a
 * named photographer — and it brings them with the free licence and real attribution that no
 * open-web source can offer.
 *
 * WHAT IT ALSO BRINGS, and why the admission rule is a whitelist. Two thirds of the pool is
 * car parks, cafés, farm shops, railway stations, e-bike hire and town halls, plus the tourism
 * board's own PRODUCTS — guided tours, apps, seasonal events — filed as POIs at the town-hall
 * coordinate. `POOL_CATEGORY_KIND` is the gate and it is a list of what a place IS, so an
 * unfamiliar category yields nothing rather than a guess. The refusal count is in the stats
 * because the ratio is the honest measure of the source.
 */
export async function harvestDestinationOne(
  db: Db,
  opts: { radiusM?: number; force?: boolean } = {},
): Promise<DestinationOneStats> {
  const radiusM = opts.radiusM ?? DEFAULT_RADIUS_M;
  const stats: DestinationOneStats = {
    returned: 0,
    overallCount: 0,
    places: 0,
    beyondRadius: 0,
    inserted: 0,
    updated: 0,
    skippedExcluded: 0,
    withText: 0,
    withImage: 0,
    images: 0,
    englishText: 0,
    byKind: {},
  };

  const runId = startRun(db, "harvest-destination-one");

  try {
    const { records, stats: search } = await searchPois(db, {
      radiusM,
      ...(opts.force ? { force: true } : {}),
    });
    stats.returned = search.returned;
    stats.overallCount = search.overallCount;
    stats.beyondRadius = search.beyondRadius;
    stats.places = records.length;

    process.stdout.write(
      `  ${search.returned} records in ${search.pages} pages -> ${records.length} places ` +
        `(${search.beyondRadius} dropped as beyond ${Math.round(radiusM / 1000)} km)\n`,
    );

    tx(db, () => {
      for (const record of records) {
        if (
          isExcluded(db, [
            { kind: "url", key: itemUrl(record.globalId) },
            {
              kind: "geohash_name",
              key: geohashNameKey(record.lat, record.lon, record.title),
            },
          ])
        ) {
          stats.skippedExcluded++;
          continue;
        }

        // One record can carry several of our kinds ("Aussichtsturm" and "Burg" on the same
        // ruin). The first is the POI's kind and the rest ride along in the tags, where
        // `payoffFromTags` is free to read them later; inventing a precedence order between
        // two categories a municipality applied to one object would be a guess.
        const [kind, ...alsoKinds] = record.kinds;

        const { id, isNew } = upsertPoi(db, {
          sourceKind: "destination_one",
          externalId: record.globalId,
          name: record.title,
          lat: record.lat,
          lon: record.lon,
          kind: kind ?? "named_feature",
          isAnchor: true,
          tags: {
            dest_one_categories: record.categories.join(";"),
            ...(alsoKinds.length > 0 ? { dest_one_also_kinds: alsoKinds.join(";") } : {}),
            ...(record.city ? { "addr:city": record.city } : {}),
            ...(record.web ? { website: record.web } : {}),
            // The text and the media pointers ride on the POI exactly as `wikimedia_commons`
            // and `wikipedia` do on an OSM object: a pointer the harvest recorded, which a
            // later stage reads under its own gates. `image` is deliberately NOT the key —
            // clustering promotes that one straight onto a card and would call an oastatic
            // URL a Wikimedia file.
            ...(record.text ? { dest_one_text: record.text } : {}),
            ...(record.images.length > 0
              ? { dest_one_images: JSON.stringify(record.images) }
              : {}),
            ...(record.author ? { dest_one_author: record.author } : {}),
            ...(record.sourceName ? { dest_one_source: record.sourceName } : {}),
          },
          // The record's own licence, not a constant: it is CC-BY-SA on most of the pool and
          // CC-BY, CC0 or PD on the rest, and which one is a fact about the row.
          licence: record.licence ?? "unknown",
          attribution: record.author ?? ATTRIBUTION,
        });

        if (isNew) stats.inserted++;
        else stats.updated++;
        stats.byKind[kind ?? "named_feature"] =
          (stats.byKind[kind ?? "named_feature"] ?? 0) + 1;
        if (record.text) {
          stats.withText++;
          if (looksEnglish(record.text)) stats.englishText++;
        }
        if (record.images.length > 0) {
          stats.withImage++;
          stats.images += record.images.length;
        }

        addSourceRef(db, {
          subjectKind: "poi",
          subjectId: id,
          sourceKind: "destination_one",
          externalId: record.globalId,
          url: itemUrl(record.globalId),
          title: record.title,
          licence: record.licence,
          attribution: record.author ?? ATTRIBUTION,
        });
      }
    });

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Is this text English rather than German?
 *
 * Counted, never acted on. Two municipalities in range publish machine translations of their
 * own German records — "water playground Hörschwag", "Village museum Melchingen" — and 68 of
 * the 371 admitted records with text are one of those. It is a real wart on a German app and
 * it is NOT grounds for refusing the place, which is real and correctly positioned; nor can
 * the TITLE be checked this way, since a two-word German place name gives a word counter
 * nothing to work with. So the stage reports the size of the problem and stores the row, and
 * the decision about what to do with an English description stays with a human.
 */
const EN_WORDS = /\b(the|and|with|from|for|is|are|of|you|can|which|was|its|their)\b/gi;
const DE_WORDS = /\b(der|die|das|und|mit|von|für|ist|sind|des|dem|den|ein|eine|sich|auf|im|zum|zur|nicht|auch)\b/gi;

export function looksEnglish(text: string): boolean {
  return (text.match(EN_WORDS) ?? []).length > (text.match(DE_WORDS) ?? []).length;
}
