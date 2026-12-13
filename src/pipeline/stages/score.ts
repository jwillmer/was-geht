import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Endorsement: how strongly independent sources vouch for a place, 0-10.
 *
 * Registers answer *does it exist*; endorsement answers *do humans think it is worth
 * going*. It is the main defence against dull outings, and the binding constraint on this
 * product is that a dull afternoon costs more than ten missed spots.
 *
 * Every component below is evidence already in the database, never an inference about the
 * place itself (ADR 0002):
 *
 *   +4  a German Wikipedia article exists — somebody wrote prose about it, whether the OSM
 *       mapper tagged it or `wikipedia:geo` found it by coordinate
 *   +2  a freely licensed photograph exists — somebody went and took one
 *   +2  OSM and Wikidata BOTH describe it — two independent mapping efforts agree
 *   +1  per extra distinct source beyond the first two, capped
 *   +1  several anchors clustered together — a richer place than a lone point
 *   -3  the name says the thing is gone (Burgstall, abgegangen, Wüstung)
 *
 * Web mining will later add the strongest signal of all — mentions in family-focused
 * blogs — on exactly the same footing. Until then this is what the evidence supports.
 */
export type ScoreStats = {
  scored: number;
  distribution: Record<number, number>;
  topExamples: Array<{ name: string; score: number; drive: number | null }>;
};

export function computeEndorsement(db: Db): ScoreStats {
  const stats: ScoreStats = { scored: 0, distribution: {}, topExamples: [] };
  const runId = startRun(db, "endorsement");

  try {
    tx(db, () => {
      db.prepare(
        `WITH evidence AS (
          SELECT
            o.id AS outing_id,
            MAX(CASE WHEN json_extract(p.tags, '$.wikipedia') IS NOT NULL THEN 1 ELSE 0 END) AS has_article,
            MAX(CASE WHEN json_extract(p.tags, '$.image')     IS NOT NULL THEN 1 ELSE 0 END) AS has_image,
            MAX(CASE WHEN p.source_kind = 'osm'      THEN 1 ELSE 0 END) AS in_osm,
            MAX(CASE WHEN p.source_kind = 'wikidata' THEN 1 ELSE 0 END) AS in_wikidata,
            COUNT(DISTINCT p.source_kind) AS source_kinds,
            COUNT(*)                      AS member_count,
            -- SQLite has no REGEXP by default; the vanished markers are distinctive
            -- enough as literal substrings of the normalised name.
            MAX(CASE WHEN o.name_norm LIKE '%abgegangen%'
                       OR o.name_norm LIKE '%burgstall%'
                       OR o.name_norm LIKE '%burgrest%'
                       OR o.name_norm LIKE '%wuestung%'
                     THEN 1 ELSE 0 END) AS vanished
          FROM outing o
          JOIN outing_poi op ON op.outing_id = o.id
          JOIN poi p         ON p.id = op.poi_id
          GROUP BY o.id
        )
        UPDATE outing
           SET endorsement = (
                 SELECT MAX(0, MIN(10,
                     -- An article reaches us two ways and counts the same either way: a
                     -- wikipedia tag on a member POI, or one the geosearch stage found by
                     -- position and recorded as a source. The evidence is identical --
                     -- somebody wrote prose about this place -- and it would be strange for
                     -- a place to score lower because the OSM mapper never added the tag,
                     -- which is precisely the gap the wikipedia:geo stage exists to close.
                     4 * MAX(e.has_article,
                             CASE WHEN EXISTS (
                                    SELECT 1 FROM source_ref sr
                                     WHERE sr.subject_kind = 'outing'
                                       AND sr.subject_id = outing.id
                                       AND sr.source_kind = 'wikipedia')
                                  THEN 1 ELSE 0 END)
                   + 2 * e.has_image
                   + 2 * (e.in_osm * e.in_wikidata)
                   + MIN(2, MAX(0, e.source_kinds - 1))
                   + CASE WHEN e.member_count > 1 THEN 1 ELSE 0 END
                   - 3 * e.vanished
                 ))
                 FROM evidence e WHERE e.outing_id = outing.id
               ),
               updated_at = ?
         WHERE EXISTS (SELECT 1 FROM evidence e WHERE e.outing_id = outing.id)`,
      ).run(nowIso());
    });

    stats.scored = (
      db.prepare("SELECT count(*) n FROM outing WHERE endorsement > 0").get() as { n: number }
    ).n;

    for (const row of db
      .prepare(
        `SELECT endorsement AS score, count(*) AS n FROM outing
          WHERE drive_minutes <= 60 GROUP BY endorsement ORDER BY endorsement`,
      )
      .all() as Array<{ score: number; n: number }>) {
      stats.distribution[row.score] = row.n;
    }

    stats.topExamples = db
      .prepare(
        `SELECT name, endorsement AS score, drive_minutes AS drive FROM outing
          WHERE drive_minutes <= 60 AND look_at_only = 0
          ORDER BY endorsement DESC, drive_minutes LIMIT 10`,
      )
      .all() as ScoreStats["topExamples"];

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

export type PublishStats = {
  published: number;
  heldBack: number;
  /** Taken back off the deck because they no longer clear the gate. */
  retired: number;
  /** Of `heldBack`: how many are held only because nothing describes them. */
  heldBackForNoSummary: number;
};

/**
 * Promote candidates the family could actually be shown, and take back the ones that no
 * longer clear the same gate.
 *
 * The bar is deliberately low — this is a private discovery tool, and a plausible candidate
 * is worth driving to. What it will not publish is a row with no routed drive time, nothing
 * to identify it by, or **nothing said about it**. There is no payoff predicate here and
 * never has been; `look_at_only` is decided at clustering and filtered at query time.
 *
 * THE SUMMARY REQUIREMENT is the newest and the most expensive one: on 2026-09-04 it holds
 * back 445 of the 1 069 published rows, 42% of the deck. It is here because a card with a
 * name, a drive time and an empty body does not tell the family anything they could decide a
 * Saturday on — `Waldspielplatz (Hohenstein)`, 34 minutes, and then nothing. The corpus
 * cannot fill most of them (findings.md: municipal sitemaps were measured and killed, and
 * the OSM `note`/`description` tags on the remainder are mapper chatter about a kiosk), so
 * the honest thing is to hold them rather than to pad them. NULL is a correct value; a card
 * built out of one is not.
 *
 * IT NOW RUNS IN BOTH DIRECTIONS. Every other gate here is a property that only ever gets
 * BETTER — a name is found and kept, a drive time is computed once — so a one-way promote
 * was enough. A summary can be CLEARED, and `summaries:repair`, `summaries:junk` and
 * `summaries:article` exist to clear wrong ones; a stage that deletes a false summary and
 * leaves the card published has only made the card worse. So the same predicate is applied
 * to the published half, and anything that fails it goes back to `candidate` — which is
 * where a row waits, not where it dies, and is the state `publish` itself promotes from once
 * the gap is filled.
 *
 * WHAT IT REFUSES TO TOUCH on the way back: a row the family has decided something about.
 * Retiring a card somebody has visited, snoozed, collected or answered a fact on would take
 * their own answer off their own deck.
 */
export function publishCandidates(
  db: Db,
  opts: { maxDriveMinutes?: number; includeLookAtOnly?: boolean } = {},
): PublishStats {
  const maxDrive = opts.maxDriveMinutes ?? 60;
  const runId = startRun(db, "publish");
  // WHAT THE PLACE IS, written once and applied in both directions, so the promote and the
  // retire can never disagree about what a publishable row is: we know how far it is, what it
  // is called, and something about it.
  const gate =
    `drive_minutes IS NOT NULL
     AND name IS NOT NULL
     AND summary IS NOT NULL
     AND trim(summary) <> ''`;

  // WHAT THIS RUN IS WILLING TO PROMOTE, which is a different question and belongs on one
  // side only. Both of these are the operator's, not the place's — `--max-drive` and
  // `--include-look-at-only` — and a policy in the retire half means one run silently undoes
  // another's. Measured on the first apply: `look_at_only` in the shared gate took 68 castles
  // off the map that a deliberate `publish --include-look-at-only` had put there (`corpus()`
  // in state.js is the one caller that asks for them). `--max-drive` is the same shape and
  // worse — `pipeline publish --max-drive 30`, or a `run` lane carrying that flag, would
  // demote every published card over thirty minutes in one statement, and nothing afterwards
  // could tell those from a genuine retirement.
  //
  // So a drive that got LONGER does not retire a card. `drive_minutes IS NOT NULL` above is
  // the part that is about the place; the limit is applied at query time by `buildWhere`,
  // which is where the family's own "wie weit" lives anyway.
  const policy =
    `AND drive_minutes <= ?
     ${opts.includeLookAtOnly ? "" : "AND look_at_only = 0"}`;

  try {
    const { published, retired } = tx(db, () => {
      const up = db
        .prepare(
          `UPDATE outing SET status = 'published', updated_at = ?
            WHERE status = 'candidate' AND ${gate} ${policy}`,
        )
        .run(nowIso(), maxDrive);
      const down = db
        .prepare(
          `UPDATE outing SET status = 'candidate', updated_at = ?
            WHERE status = 'published'
              AND NOT (${gate})
              -- The same five claims humanClaim reads in cluster-repair.ts, in SQL because
              -- this is one statement rather than a row-by-row pass. json_each rather than
              -- json_extract of one field: ANY human layer is a decision somebody made about
              -- this card, not only the one that happens to be missing.
              AND NOT EXISTS (SELECT 1 FROM json_each(outing.field_layers)
                               WHERE json_each.value = 'human')
              AND NOT EXISTS (SELECT 1 FROM visit v            WHERE v.outing_id = outing.id)
              AND NOT EXISTS (SELECT 1 FROM snooze s           WHERE s.outing_id = outing.id)
              AND NOT EXISTS (SELECT 1 FROM collection_item c  WHERE c.outing_id = outing.id)
              AND NOT EXISTS (SELECT 1 FROM user_outing_facts f WHERE f.outing_id = outing.id)
              -- Both shapes, matching humanClaim in cluster-repair.ts exactly: nothing in
              -- this repo writes a human: prefix today, and a guard for a family answer is
              -- not the place to depend on that staying true.
              AND NOT EXISTS (SELECT 1 FROM outing_tag t
                               WHERE t.outing_id = outing.id
                                 AND (t.evidence IS NULL OR t.evidence LIKE 'human:%'))`,
        )
        .run(nowIso());
      return { published: Number(up.changes), retired: Number(down.changes) };
    });

    const counts = db
      .prepare(
        `SELECT count(*) AS n,
                sum(CASE WHEN (summary IS NULL OR trim(summary) = '')
                          AND drive_minutes IS NOT NULL
                          AND name IS NOT NULL ${policy}
                         THEN 1 ELSE 0 END) AS thin
           FROM outing WHERE status = 'candidate'`,
      )
      .get(maxDrive) as { n: number; thin: number | null };

    const stats = {
      published,
      retired,
      heldBack: counts.n,
      heldBackForNoSummary: counts.thin ?? 0,
    };
    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(
      db,
      runId,
      "failed",
      { published: 0, heldBack: 0, retired: 0, heldBackForNoSummary: 0 },
      (err as Error).message,
    );
    throw err;
  }
}
