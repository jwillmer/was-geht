import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { addSourceRef } from "../poi-repo.ts";
import { finishRun, startRun } from "../run.ts";
import { MAX_IMAGES_PER_OUTING } from "./photos.ts";
import { itemUrl, type PoolImage } from "../sources/destination-one.ts";

/**
 * How much of a teaser goes on a card.
 *
 * The pool's `teaser` is one to three sentences and almost always lands under this; the cap is
 * for the handful of municipalities that paste their whole page into the field. Cutting
 * happens at a SENTENCE boundary and never mid-word: a description that stops in the middle
 * reads as a broken record rather than as a short one, and the family cannot tell which it is.
 */
const MAX_SUMMARY_CHARS = 600;

const ATTRIBUTION = "destination.one open data";

export type CardStats = {
  /** Outings anchored on a destination.one record — the whole population this can reach. */
  considered: number;
  summariesWritten: number;
  summaryAlreadySet: number;
  noText: number;
  imagesWritten: number;
  outingsGivenAPicture: number;
  cardsAlreadyFull: number;
  noUsableImage: number;
};

type Row = {
  outing_id: number;
  name: string;
  summary: string | null;
  summary_layer: string | null;
  global_id: string;
  text: string | null;
  images: string | null;
  author: string | null;
  licence: string | null;
  held: number;
};

/**
 * Fill in the cards this source itself created: its own description, its own photographs.
 *
 * THE MATCHING PROBLEM DOES NOT ARISE HERE, and that is the whole design. The stage reads
 * only outings whose ANCHOR POI is the destination.one record, so the text and the pictures
 * come from the very row the outing was built out of — a zero-metre identity, not a
 * coordinate guess. It is the same rule `photos:tags` follows and for the same reason: a
 * companion is attached as context, and a picture of the context is not a picture of the
 * place. Reading the whole cluster instead would hand the Grillstelle's photograph to the
 * ruin 400 m away that clustering made the primary.
 *
 * That also means this stage will never enrich an outing that came from OSM or Wikidata,
 * which is correct and measured rather than a limitation to be worked around later. See the
 * note on `harvestDestinationOne`.
 *
 * NO NETWORK, and therefore no `--force`: everything it needs was stored on the POI by the
 * harvest, so re-running costs nothing and a stale answer can only come from a stale harvest.
 * It is also why there is no drive-time filter — the stages that cost something are entitled
 * to spend only on places inside the hour, and this one has nothing to save.
 */
export function fillDestinationOneCards(
  db: Db,
  opts: { limit?: number } = {},
): CardStats {
  const stats: CardStats = {
    considered: 0,
    summariesWritten: 0,
    summaryAlreadySet: 0,
    noText: 0,
    imagesWritten: 0,
    outingsGivenAPicture: 0,
    cardsAlreadyFull: 0,
    noUsableImage: 0,
  };

  const runId = startRun(db, "destination-one-cards");

  try {
    const rows = db
      .prepare(
        `SELECT o.id                                        AS outing_id,
                o.name                                      AS name,
                o.summary                                   AS summary,
                json_extract(o.field_layers, '$.summary')   AS summary_layer,
                p.external_id                               AS global_id,
                json_extract(p.tags, '$.dest_one_text')     AS text,
                json_extract(p.tags, '$.dest_one_images')   AS images,
                json_extract(p.tags, '$.dest_one_author')   AS author,
                p.licence                                   AS licence,
                (SELECT count(*) FROM image i WHERE i.outing_id = o.id) AS held
           FROM outing o
           JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
           JOIN poi p         ON p.id = op.poi_id
          WHERE p.source_kind = 'destination_one'
            AND o.status <> 'rejected'
          ORDER BY o.id
          ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
      )
      .all() as Row[];

    stats.considered = rows.length;

    for (const row of rows) {
      tx(db, () => {
        writeSummary(db, row, stats);
        writeImages(db, row, stats);
      });
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * The record's own teaser, stored verbatim with its licence and its author.
 *
 * Verbatim rather than rewritten, which is the opposite of what `summarise` does with a
 * Wikipedia extract and is the more conservative choice, not the lazier one. That stage
 * compresses because an article lead runs to several paragraphs; a teaser is already two
 * sentences. Passing it through a language model would produce text that is OURS, grounded in
 * a source we then have to trust ourselves to have preserved — where copying it keeps the
 * claim exactly where the municipality put it, and the `source_ref` beside it says who said so
 * and under what licence.
 *
 * Two refusals. A summary already present is left alone — including one a human wrote, which
 * `summary IS NULL` would already protect but which is checked by name as well, because
 * `docs/pipeline.md` asks every writing stage to make that check explicitly rather than rely
 * on a side effect. And a record with no teaser writes nothing: an empty description is the
 * correct value (ADR 0002), and there is nothing else here to put in its place.
 */
function writeSummary(db: Db, row: Row, stats: CardStats): void {
  if (row.summary_layer === "human" || row.summary !== null) {
    stats.summaryAlreadySet++;
    return;
  }
  const summary = row.text ? trimToSentence(row.text, MAX_SUMMARY_CHARS) : null;
  if (!summary) {
    stats.noText++;
    return;
  }

  db.prepare(
    `UPDATE outing
        SET summary = ?,
            field_layers = json_set(field_layers, '$.summary', 'harvested'),
            updated_at = ?
      WHERE id = ?`,
  ).run(summary, nowIso(), row.outing_id);
  stats.summariesWritten++;

  addSourceRef(db, {
    subjectKind: "outing",
    subjectId: row.outing_id,
    sourceKind: "destination_one",
    externalId: row.global_id,
    url: itemUrl(row.global_id),
    title: row.name,
    licence: row.licence,
    attribution: row.author ?? ATTRIBUTION,
  });
}

/**
 * Up to three photographs, each with the licence and the photographer the pool named.
 *
 * `distance_m` is 0 rather than NULL and that is load-bearing, not decoration. NULL in that
 * column is clustering's signature — it is how `photos:repair` recognises a row the old
 * ungated promotion wrote — and every stage that knows where a picture was taken records it.
 * Here the picture belongs to the record the outing IS, so the honest distance is zero.
 *
 * The gates that matter ran in `imagesOf`: an image with no licence or no named photographer
 * never reaches this function, and neither does one served from a host we have not checked.
 * What is left here is bookkeeping — do not exceed three per card, and do not store the same
 * file twice. Identity is the URL, which is safe here in a way it was not for the Commons rows
 * that needed `holdsCommonsFile`: nothing rewrites a destination.one URL after it is stored,
 * and `imagesOf` has already collapsed the pool's own repeats by its file id.
 */
function writeImages(db: Db, row: Row, stats: CardStats): void {
  const room = MAX_IMAGES_PER_OUTING - row.held;
  if (room <= 0) {
    stats.cardsAlreadyFull++;
    return;
  }

  const images = parseImages(row.images);
  if (images.length === 0) {
    stats.noUsableImage++;
    return;
  }

  const insert = db.prepare(
    `INSERT INTO image (outing_id, tier, url, licence, attribution, author, source_url,
                        distance_m, is_primary, rights, created_at)
     SELECT ?, 'destination_one', ?, ?, ?, ?, ?, 0, 0, 'free', ?
      WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
  );

  const now = nowIso();
  let written = 0;
  for (const img of images) {
    if (written >= room) break;
    const res = insert.run(
      row.outing_id,
      img.url,
      img.licence,
      img.author,
      img.author,
      itemUrl(row.global_id),
      now,
      row.outing_id,
      img.url,
    );
    if (Number(res.changes) > 0) written++;
  }

  if (written > 0) {
    stats.imagesWritten += written;
    if (row.held === 0) stats.outingsGivenAPicture++;
  } else {
    stats.noUsableImage++;
  }
}

/** The stored JSON, or an empty list — a malformed tag is not a reason to fail a whole run. */
function parseImages(raw: string | null): PoolImage[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (i): i is PoolImage =>
        typeof i === "object" &&
        i !== null &&
        typeof (i as PoolImage).url === "string" &&
        typeof (i as PoolImage).licence === "string" &&
        typeof (i as PoolImage).author === "string",
    );
  } catch {
    return [];
  }
}

/**
 * Cut to whole sentences within `max` characters.
 *
 * Returns the first sentence even when it alone is longer, because the alternative is an
 * empty description for a place whose source did describe it, and a long true sentence is
 * better than none. Nothing is ever cut mid-sentence: an ellipsis would leave the reader
 * unable to tell a truncated record from a terse one.
 */
export function trimToSentence(text: string, max: number): string | null {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  if (trimmed.length <= max) return trimmed;

  // Sentence ends: ".", "!", "?" followed by a space, or the end of the string.
  let cut = 0;
  for (const m of trimmed.matchAll(/[.!?](?=\s|$)/g)) {
    const end = m.index + 1;
    if (end > max) break;
    cut = end;
  }
  if (cut > 0) return trimmed.slice(0, cut);

  const first = /[.!?](?=\s|$)/.exec(trimmed);
  return first ? trimmed.slice(0, first.index + 1) : trimmed;
}
