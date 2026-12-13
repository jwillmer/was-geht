import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { normalizeName } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";
import { commonsTitle, identifyingWords } from "./photos.ts";
import { articleNamesOuting, decodeArticleTitle, usableExtract } from "./summarise.ts";
import {
  articlePhotoTitles,
  describesASettlement,
  NOT_A_PHOTOGRAPH,
  parseArticles,
  type Article,
} from "./wikipedia-geo.ts";

/**
 * Undo what one bad run of `wikipedia:geo` wrote.
 *
 * Run 85 stored photographs and summaries through two holes that have since been closed, and
 * the first is worth reading before touching any of this, because the code looked correct in
 * every tool anyone used on it.
 *
 * `NOT_A_PHOTOGRAPH` is the regex that keeps a coat of arms and a locator map off a card.
 * Three of its alternatives — the word-boundary forms of "map", "logo" and "flag" — were
 * sitting in the file as literal BACKSPACE bytes (0x08), because a script wrote that line
 * through a shell that ate the backslashes. In a JavaScript string literal that escape is a
 * backspace; in a regex it is a word boundary. The regex still compiled. It still read
 * correctly in an editor, in `git show`, and in review. It still rejected "Wappen" and
 * "Karte", so it still looked like it worked — and it never rejected a map again. `od -c` is
 * what found it.
 *
 * Combined with a lead-image exemption that trusted `files[0]` even when the article had no
 * lead at all, the run put the Baden-Württemberg state relief locator map onto 33 cards as
 * their photograph: credited, correctly licensed, 0 m away, through every other gate.
 *
 * HOW THIS AUDIT AVOIDS REPEATING THAT. It re-implements no predicate. It replays the stage's
 * own `parseArticles` over the stage's own cached response bodies, then asks the stage's own
 * `articlePhotoTitles` which files were allowed — so the audit cannot disagree with the thing
 * it audits, and there is no second copy of that regex to rot. The bodies come from
 * `fetch_cache`, so none of this touches the network.
 *
 * A row whose file is not in its article's file list at all did not come from this stage —
 * geosearch and the tag stages write `tier = 'wikimedia'` too — and is left alone rather than
 * judged by a gate that was never applied to it.
 *
 * THE SECOND HOLE was in the subject gate. It required "ist ein Teilort" to be adjacent, and
 * "Rommelshausen ist seit dem 20. September 1975 ein Teilort der Gemeinde Kernen" is not
 * adjacent, so a handful of outings took the VILLAGE's article as their own description.
 * Those are found by re-running `describesASettlement` over the cached extract.
 *
 * THE WINDOW IS PINNED TO ONE RUN, with both ends closed. `wikipedia:geo` is being re-run
 * with the fixes in place and its rows must not be swept; a `photos:tags` run was inserting
 * while this was written. Rows are taken only between run 85's `started_at` and its
 * `finished_at`, and only with `distance_m IS NOT NULL` — the signature that separates this
 * stage from `photos:tags` (always NULL) inside that window.
 */

/** The run this repair exists for. Both ends closed: a later good run must not be swept. */
const BAD_RUN_STAGE = "wikipedia-geo";
const BAD_RUN_STARTED = "2026-08-31T09:28:03.021Z";

export type BadPhoto = {
  id: number;
  outingId: number;
  outing: string;
  file: string;
  article: string;
  reason: "cartography or heraldry" | "names somewhere else" | "from the wrong article";
  onlyPicture: boolean;
  published: boolean;
};

export type BadSummary = {
  outingId: number;
  outing: string;
  article: string;
  /** The opening words that gave it away, for the report. */
  head: string;
  /** Photographs this run took from the same wrong article, removed alongside the summary. */
  photosRemoved: number;
  /** False once the summary has already been cleared, or if a human wrote it. */
  clearSummary: boolean;
};

export type WikiRepairStats = {
  rowsInWindow: number;
  keptByFixedGate: number;
  notFromThisStage: number;
  articleNotCached: number;
  refusedNotAPhotograph: number;
  refusedNameGate: number;
  refusedWrongArticle: number;
  /** Outings this run attached a Wikipedia article to at all. */
  articlesChecked: number;
  summariesCleared: number;
  /** Outings this run attached an article to that was not about them. */
  wrongArticles: number;
  outingsEmptied: number;
  publishedEmptied: number;
  deleted: boolean;
};

/** The cached article bodies the stage itself received, keyed by article title. */
function cachedArticles(db: Db): Map<string, Article> {
  const rows = db
    .prepare(
      // Only de.wikipedia's article query. The same `action=query&pageids=` shape is used by
      // Commons for imageinfo, and feeding one of those to `parseArticles` would put a file
      // title into the article map.
      `SELECT body FROM fetch_cache
        WHERE status = 200
          AND url LIKE 'https://de.wikipedia.org/w/api.php?action=query&pageids=%'
          AND url LIKE '%prop=extracts%'`,
    )
    .all() as Array<{ body: string }>;

  const out = new Map<string, Article>();
  for (const r of rows) {
    let articles: Article[] = [];
    try {
      // Every article in the body, not the first one. A cached body written before the stage
      // batched holds exactly one; one written since holds up to twenty, and reading only
      // position zero would report the other nineteen outings as `articleNotCached` — an
      // audit quietly excusing itself from most of what it was asked to check.
      articles = parseArticles(r.body);
    } catch {
      // A truncated or non-JSON cache entry is not worth failing the audit over; the row it
      // would have explained is reported as `articleNotCached` instead.
      continue;
    }
    for (const article of articles) out.set(article.title, article);
  }
  return out;
}

/** Commons treats spaces and underscores as one character; so must every comparison here. */
const fileKey = (t: string): string =>
  t
    .replace(/^\s*(Datei|File|Image|Bild)\s*:\s*/i, "")
    .replace(/_/g, " ")
    .trim()
    .toLowerCase();

export function repairWikipediaRun(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: WikiRepairStats; photos: BadPhoto[]; summaries: BadSummary[] } {
  const run = db
    .prepare(
      `SELECT started_at, finished_at FROM pipeline_run
        WHERE stage = ? AND started_at = ?`,
    )
    .get(BAD_RUN_STAGE, BAD_RUN_STARTED) as
    | { started_at: string; finished_at: string | null }
    | undefined;
  if (!run) throw new Error(`run ${BAD_RUN_STAGE} @ ${BAD_RUN_STARTED} not found`);
  // An open upper bound could sweep a later, good run of the same stage.
  if (!run.finished_at) throw new Error("the bad run has no finished_at; refusing to guess it");

  const articles = cachedArticles(db);

  const rows = db
    .prepare(
      `SELECT i.id, i.outing_id, i.url, o.name, o.status,
              (SELECT count(*) FROM image x WHERE x.outing_id = i.outing_id) AS held,
              (SELECT sr.external_id FROM source_ref sr
                WHERE sr.subject_kind = 'outing' AND sr.subject_id = i.outing_id
                  AND sr.source_kind = 'wikipedia'
                  AND sr.fetched_at BETWEEN ? AND ?
                ORDER BY sr.fetched_at DESC LIMIT 1) AS article
         FROM image i JOIN outing o ON o.id = i.outing_id
        WHERE i.tier = 'wikimedia' AND i.distance_m IS NOT NULL
          AND i.created_at BETWEEN ? AND ?
        ORDER BY i.id`,
    )
    .all(run.started_at, run.finished_at, run.started_at, run.finished_at) as Array<{
    id: number;
    outing_id: number;
    url: string | null;
    name: string;
    status: string;
    held: number;
    article: string | null;
  }>;

  const photos: BadPhoto[] = [];
  let keptByFixedGate = 0;
  let notFromThisStage = 0;
  let articleNotCached = 0;

  for (const r of rows) {
    const article = r.article ? articles.get(r.article) : undefined;
    if (!article) {
      articleNotCached++;
      continue;
    }
    const title = r.url ? commonsTitle(r.url) : null;
    if (!title) {
      notFromThisStage++;
      continue;
    }
    const key = fileKey(title);
    if (!article.files.some((f) => fileKey(f) === key)) {
      notFromThisStage++;
      continue;
    }
    const allowed = new Set(articlePhotoTitles(article).titles.map(fileKey));
    if (allowed.has(key)) {
      keptByFixedGate++;
      continue;
    }
    photos.push({
      id: r.id,
      outingId: r.outing_id,
      outing: r.name,
      file: title,
      article: article.title,
      reason: NOT_A_PHOTOGRAPH.test(title) ? "cartography or heraldry" : "names somewhere else",
      onlyPicture: r.held === 1,
      published: r.status === "published",
    });
  }

  // --- the summaries ---
  //
  // Only ones this run wrote: the stage refuses to overwrite an existing summary, and marks
  // what it does write as 'harvested'. A layer of 'human' means the family typed it and
  // nothing here may touch it, which is why the layer is matched exactly.
  // Keyed on the ARTICLE, not on the summary still being present. The summary is only one of
  // the things a wrong article produced; the photographs it also produced have to be findable
  // after the summary has already been cleared, or a second run of this repair would report
  // nothing while an 18th-century drawing of the village sat on a swimming pool's card.
  const summaryRows = db
    .prepare(
      `SELECT o.id, o.name, o.summary,
              json_extract(o.field_layers, '$.summary') AS layer,
              sr.external_id AS article
         FROM outing o
         JOIN source_ref sr ON sr.subject_kind = 'outing' AND sr.subject_id = o.id
          AND sr.source_kind = 'wikipedia' AND sr.fetched_at BETWEEN ? AND ?`,
    )
    .all(run.started_at, run.finished_at) as Array<{
    id: number;
    name: string;
    summary: string | null;
    layer: string | null;
    article: string;
  }>;

  // Everything this run stored on one outing, so a wrong article can be undone whole.
  const runRowsOf = db.prepare(
    `SELECT id, url FROM image
      WHERE outing_id = ? AND tier = 'wikimedia' AND distance_m IS NOT NULL
        AND created_at BETWEEN ? AND ?`,
  );
  const alreadyDoomed = new Set(photos.map((p) => p.id));
  // Per-outing facts for the report, read from the same window query rather than restated.
  const heldOf = new Map<number, number>();
  const publishedOf = new Map<number, boolean>();
  for (const r of rows) {
    heldOf.set(r.outing_id, r.held);
    publishedOf.set(r.outing_id, r.status === "published");
  }

  const summaries: BadSummary[] = [];
  for (const s of summaryRows) {
    const article = articles.get(s.article);
    if (!article?.extract) continue;
    if (!describesASettlement(article.extract.slice(0, 300))) continue;
    // `describesASettlement` is the stage's ADMISSION gate, and using it to DELETE inverts
    // what a false positive costs: there, a wrong yes skips one outing; here it destroys a
    // correct description. It does have them. "Der Sirgenstein ist ein steinzeitlicher
    // Wohnplatz auf der Gemarkung von Weiler, einem Ortsteil von Blaubeuren" trips it on
    // `Wohnplatz` and `Ortsteil`, and that summary is about the Sirgenstein and is right.
    //
    // What actually separates the damage from the false positive is WHOSE article it is. The
    // four bad rows took a VILLAGE's article for a thing standing in that village — the
    // Gamerschwang article on `Schloss Gamerschwang`, the Rommelshausen article on
    // `Hallenbad Rommelshausen`. When the article names the outing itself, the summary is the
    // outing's own and stays, however settlement-shaped its opening sentence reads.
    const bareTitle = article.title.replace(/\s*\([^)]*\)\s*$/, "");
    if (normalizeName(bareTitle) === normalizeName(s.name)) continue;
    // THE PHOTOGRAPHS GO WITH IT. If the article was not about this place then nothing this
    // run derived from it was either, and the file gate cannot see that: it asks whether a
    // file belongs to its article, having trusted the article-level decision that has just
    // turned out to be wrong. Left alone, `Hallenbad Rommelshausen` keeps an 18th-century
    // drawing of the village of Rommelshausen and `Minigolfplatz Gamerschwang` keeps three
    // photographs of Schloss Gamerschwang — a wrong picture on a card is the same misinform-
    // ation as a wrong description, with a larger surface.
    let photosRemoved = 0;
    const fromRun = runRowsOf.all(s.id, run.started_at, run.finished_at) as Array<{
      id: number;
      url: string | null;
    }>;
    for (const r of fromRun) {
      if (alreadyDoomed.has(r.id)) continue;
      const title = r.url ? commonsTitle(r.url) : null;
      if (!title) continue;
      const key = fileKey(title);
      if (!article.files.some((f) => fileKey(f) === key)) continue;
      alreadyDoomed.add(r.id);
      photosRemoved++;
      photos.push({
        id: r.id,
        outingId: s.id,
        outing: s.name,
        file: title,
        article: article.title,
        reason: "from the wrong article",
        onlyPicture: heldOf.get(s.id) === 1,
        published: publishedOf.get(s.id) === true,
      });
    }
    summaries.push({
      outingId: s.id,
      outing: s.name,
      article: article.title,
      head: article.extract.slice(0, 90).replace(/\s+/g, " "),
      photosRemoved,
      // Only what this run wrote. A summary the family typed is layered 'human' and a summary
      // an earlier run wrote is not this repair's to judge; either way it stays.
      clearSummary: s.summary !== null && s.layer === "harvested",
    });
  }

  // Coverage cost, counted from the table rather than argued from the rule, and only once
  // the summary pass above has finished adding to `photos`.
  const doomedByOuting = new Map<number, number>();
  for (const p of photos) {
    doomedByOuting.set(p.outingId, (doomedByOuting.get(p.outingId) ?? 0) + 1);
  }
  let outingsEmptied = 0;
  let publishedEmptied = 0;
  for (const [outingId, n] of doomedByOuting) {
    if ((heldOf.get(outingId) ?? 0) - n !== 0) continue;
    outingsEmptied++;
    if (publishedOf.get(outingId) === true) publishedEmptied++;
  }

  const stats: WikiRepairStats = {
    rowsInWindow: rows.length,
    keptByFixedGate,
    notFromThisStage,
    articleNotCached,
    refusedNotAPhotograph: photos.filter((p) => p.reason === "cartography or heraldry").length,
    refusedNameGate: photos.filter((p) => p.reason === "names somewhere else").length,
    refusedWrongArticle: photos.filter((p) => p.reason === "from the wrong article").length,
    articlesChecked: summaryRows.length,
    summariesCleared: summaries.filter((s) => s.clearSummary).length,
    wrongArticles: summaries.length,
    outingsEmptied,
    publishedEmptied,
    deleted: opts.apply === true,
  };

  if (opts.apply === true && (photos.length > 0 || summaries.length > 0)) {
    const runId = startRun(db, "wikipedia-repair");
    try {
      tx(db, () => {
        const del = db.prepare("DELETE FROM image WHERE id = ?");
        for (const p of photos) del.run(p.id);

        const now = nowIso();
        const clear = db.prepare(
          `UPDATE outing
              SET summary = NULL,
                  field_layers = json_remove(field_layers, '$.summary'),
                  updated_at = ?
            WHERE id = ?`,
        );
        const dropRef = db.prepare(
          `DELETE FROM source_ref
            WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'wikipedia'
              AND external_id = ?`,
        );
        for (const s of summaries) {
          if (s.clearSummary) clear.run(now, s.outingId);
          // Unconditional now: the summary and every photograph from that article have both
          // gone, so the reference to it is a claim about nothing.
          dropRef.run(s.outingId, s.article);
        }
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, photos, summaries };
}


/**
 * Clear summaries that describe a settlement the outing is not.
 *
 * A separate sweep from the one above and deliberately NOT pinned to a run. The wrong-article
 * summaries run 85 wrote were the visible half of an older fault: `summarise` starts from the
 * `wikipedia` tag on an OSM object, and a viewing tower's tag very often carries the
 * MUNICIPALITY's article rather than the tower's. So `Zwei-Eichen-Turm` is described as
 * "Pliezhausen ist eine Gemeinde in Baden-Württemberg" and `Lindenbachsee` as "Weilimdorf ist
 * ein Stadtbezirk im Nordwesten von Stuttgart". Four of the eight are viewing towers.
 *
 * IT READS THE STORED SUMMARY, not a cached article, and that is not a shortcut. The
 * `summarise` era's extracts were never cached in a shape that survives — only 198 of 611
 * summaries can be traced back to a cached body at all — and the `source_ref` rows are no
 * help either: every one of these eight names the outing's OWN article, so the recorded
 * reference and the stored text disagree. The summary is the only honest evidence of what the
 * summary says.
 *
 * TWO CONDITIONS, and the second is what makes the first safe to delete on.
 * `describesASettlement` is an ADMISSION gate; on its own it catches ten, and two of those are
 * right — `Das Schloss Leonberg war Teil der Befestigung der Stadt Leonberg` and
 * `Das Schloss Granheim liegt am nördlichen Ortsende von Granheim` trip it on a mention of the
 * town, not a declaration about themselves. So the outing's own identifying words must also be
 * ABSENT from the opening sentence. When a summary opens by naming the outing, it is the
 * outing's own description however settlement-shaped the rest reads.
 *
 * WHAT IT DOES NOT REACH. Outing 625 `Sternbergturm` carries "Die Burg Gomadingen ist eine
 * abgegangene Höhenburg auf dem Burgfelsen" — a different PLACE rather than a settlement, so
 * the first condition is false and nothing here fires. The second condition alone would reach
 * it and would also destroy correct summaries whose subject is simply spelled differently
 * (`Ruine Limburg (Schwäbische Alb)` against "Die Limburg ist eine abgegangene Höhenburg bei
 * der Stadt Weilheim"), so it is left for a human rather than given a rule invented to fit one
 * row.
 *
 * The `source_ref` rows are NOT deleted, which is a departure from how the run-85 repair
 * treats a wrong article. There, the reference named the wrong article and had to go with it.
 * Here every reference names the outing's own genuine article — the tower really does have
 * one, often a stub — so it is correct evidence backing the endorsement score, and removing
 * correct data to tidy up incorrect data would be the wrong trade.
 */

export type WrongSubjectSummary = {
  outingId: number;
  outing: string;
  status: string;
  head: string;
};

export type SummaryRepairStats = {
  considered: number;
  declaresSettlement: number;
  keptItsOwnArticle: number;
  cleared: number;
  deleted: boolean;
};

/** How much of a summary counts as its opening declaration. */
const OPENING_CHARS = 160;

export function clearSettlementSummaries(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: SummaryRepairStats; doomed: WrongSubjectSummary[] } {
  const rows = db
    .prepare(
      // 'harvested' exactly: a summary the family typed is layered 'human' and nothing here
      // may touch it, and a layer this repair has already removed must not be revisited.
      `SELECT id, name, summary, status FROM outing
        WHERE summary IS NOT NULL
          AND json_extract(field_layers, '$.summary') = 'harvested'
        ORDER BY id`,
    )
    .all() as Array<{ id: number; name: string; summary: string; status: string }>;

  const doomed: WrongSubjectSummary[] = [];
  let declaresSettlement = 0;

  for (const r of rows) {
    const head = r.summary.slice(0, 300);
    if (!describesASettlement(head)) continue;
    declaresSettlement++;
    const opening = normalizeName(head.slice(0, OPENING_CHARS));
    const words = identifyingWords(r.name);
    if (words.length > 0 && words.every((w) => opening.includes(w))) continue;
    doomed.push({
      outingId: r.id,
      outing: r.name,
      status: r.status,
      head: r.summary.slice(0, 80).replace(/\s+/g, " "),
    });
  }

  const stats: SummaryRepairStats = {
    considered: rows.length,
    declaresSettlement,
    keptItsOwnArticle: declaresSettlement - doomed.length,
    cleared: doomed.length,
    deleted: opts.apply === true,
  };

  if (opts.apply === true && doomed.length > 0) {
    const runId = startRun(db, "summary-repair");
    try {
      tx(db, () => {
        const clear = db.prepare(
          `UPDATE outing
              SET summary = NULL,
                  field_layers = json_remove(field_layers, '$.summary'),
                  updated_at = ?
            WHERE id = ?`,
        );
        const now = nowIso();
        for (const d of doomed) clear.run(now, d.outingId);
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, doomed };
}


/**
 * Clear summaries that are not a description of THIS place, on two rules that share nothing
 * but a verdict.
 *
 * A third sweep in this file rather than a fourth file, because all three answer the same
 * question — "should this text ever have been stored?" — and all three are unpinned one-offs
 * a later run must not undo. Each doomed row carries its REASON, the way `BadPhoto` does, so
 * the report says which rule reached it and neither rule can be blamed for the other's count.
 *
 * RULE ONE, "an identifier, not a description". German Wikipedia's TextExtracts answers with
 * the article's Wikidata link when the article has no lead prose, and thirteen cards read
 * `Wikidata: Unterhausen (Q47525111)`. The predicate is `usableExtract` in `summarise.ts` —
 * the SAME function the two writing stages now gate on, imported rather than restated. That
 * is the lesson of the run-85 repair above: a copy of a rule drifts from the rule, and a
 * drifted copy here would delete real prose.
 *
 * RULE TWO, "describes a place in another state". Outing 1067 `Kirschbaumhöhle`, geocoded to
 * Merklingen in the Alb-Donau-Kreis, read "Die Kirschbaumhöhle ist eine im bayerischen
 * Landkreis Forchheim auf der Fränkischen Alb gelegene Schachthöhle" — a cave two hundred
 * kilometres away.
 *
 * IT IS NOT A HOMONYM, which matters because that is the failure this project keeps having
 * and the fix would be different. The article is the right article for the Wikidata item the
 * outing is anchored on: Q44023906 describes itself as "Karsthöhle im Landkreis Forchheim in
 * Bayern", its only sitelink is that article, and `summarise` copied it faithfully. What is
 * wrong is UPSTREAM and one field wide — the item's P625 coordinate is 48.522, 9.756, which
 * is on the Swabian Alb. Wikidata put a Bavarian cave in Merklingen; we harvested it, built
 * an outing there, and described it correctly.
 *
 * HOW FAR THAT REACHES was measured rather than argued, because a coordinate error names no
 * region and a keyword test cannot see one. Every Wikidata item anchoring an outing (1 438
 * of them) was asked for its `P131*` administrative chain and checked against where we put
 * it: 52 sit outside Baden-Württemberg, 51 of those are genuinely Bavarian places near Ulm —
 * candidates, all beyond the hour, none published, none with a summary — and exactly one,
 * this one, is a published outing inside the hour whose item belongs somewhere else. One
 * row, not a class.
 *
 * So the rule here is the cheap, offline, deterministic proxy for that audit, and it is SAFE
 * only because of its second half. Naming another state is not enough: outing 383
 * `Tötungsanstalt Grafeneck` says "Die Opfer stammten vor allem aus Bayern", which is a
 * sentence about people and not about where Grafeneck is. So the state must be named in the
 * OPENING declaration — the same `OPENING_CHARS` window, and for the same reason, as the
 * settlement sweep above — and Baden-Württemberg must be absent from the whole text, which
 * every correct summary of a place in this corpus names. Together they reach outing 1067 and
 * nothing else.
 *
 * `source_ref` IS LEFT ALONE by both rules, as in the settlement sweep. Rule one's articles
 * are mostly the outing's own stub; rule two's article is a true statement about the Wikidata
 * item, whose coordinate rather than whose text is wrong. Neither is a claim this repair has
 * shown to be false.
 *
 * WHAT IT DOES NOT DO is judge outing 1067 itself, which is a phantom: a single-member
 * cluster whose only evidence is that one mis-placed item, so there is no cave at Merklingen
 * for a blank card to describe. Retiring a published place is a curation decision and
 * `exclusion` is where it belongs, not here.
 */

export type JunkReason = "an identifier, not a description" | "describes a place in another state";

export type JunkSummary = {
  outingId: number;
  outing: string;
  status: string;
  reason: JunkReason;
  head: string;
};

export type JunkRepairStats = {
  considered: number;
  identifier: number;
  wrongState: number;
  cleared: number;
  deleted: boolean;
};

/**
 * The twelve German states a place in this corpus could be confused with, in both the noun
 * and the adjective form a first sentence uses ("im bayerischen Landkreis Forchheim").
 *
 * Word boundaries throughout, and that is the whole safety of the pattern: several of these
 * are also the first half of a Baden-Württemberg place name — `Sachsenheim`, `Hessental`,
 * `Hessigheim` — and there is no word boundary in the middle of a German compound.
 *
 * The three city states are deliberately absent. `Berlin`, `Hamburg` and `Bremen` are ordinary
 * words inside German street and building names, they would be matching on the noun alone with
 * no adjective form to corroborate, and nothing within an hour of Eningen is in one of them.
 */
const ANOTHER_STATE =
  /\b(bayerisch\w*|Bayern|hessisch\w*|Hessen|rheinland-pf[äa]lzisch\w*|Rheinland-Pfalz|s[äa]chsisch\w*|Sachsen|Sachsen-Anhalt|th[üu]ringisch\w*|Th[üu]ringen|nieders[äa]chsisch\w*|Niedersachsen|nordrhein-westf[äa]lisch\w*|Nordrhein-Westfalen|Brandenburg|Mecklenburg-Vorpommern|Schleswig-Holstein|Saarland|saarl[äa]ndisch\w*)\b/i;

/** The one state every correct summary in this corpus is free to name. */
const OWN_STATE = /Baden-W[üu]rttemberg|baden-w[üu]rttembergisch/i;

/** Why this stored summary should never have been stored, or null if it is fine. */
export function junkReason(summary: string): JunkReason | null {
  if (!usableExtract(summary)) return "an identifier, not a description";
  if (ANOTHER_STATE.test(summary.slice(0, OPENING_CHARS)) && !OWN_STATE.test(summary)) {
    return "describes a place in another state";
  }
  return null;
}

export function clearJunkSummaries(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: JunkRepairStats; doomed: JunkSummary[] } {
  const rows = db
    .prepare(
      // 'harvested' exactly, for the reason it is exact in every sweep here: a summary the
      // family typed is layered 'human' and nothing in the pipeline may touch it.
      `SELECT id, name, summary, status FROM outing
        WHERE summary IS NOT NULL
          AND json_extract(field_layers, '$.summary') = 'harvested'
        ORDER BY id`,
    )
    .all() as Array<{ id: number; name: string; summary: string; status: string }>;

  const doomed: JunkSummary[] = [];
  for (const r of rows) {
    const reason = junkReason(r.summary);
    if (!reason) continue;
    doomed.push({
      outingId: r.id,
      outing: r.name,
      status: r.status,
      reason,
      head: r.summary.slice(0, 80).replace(/\s+/g, " "),
    });
  }

  const stats: JunkRepairStats = {
    considered: rows.length,
    identifier: doomed.filter((d) => d.reason === "an identifier, not a description").length,
    wrongState: doomed.filter((d) => d.reason === "describes a place in another state").length,
    cleared: doomed.length,
    deleted: opts.apply === true,
  };

  if (opts.apply === true && doomed.length > 0) {
    const runId = startRun(db, "summary-junk");
    try {
      tx(db, () => {
        const clear = db.prepare(
          `UPDATE outing
              SET summary = NULL,
                  field_layers = json_remove(field_layers, '$.summary'),
                  updated_at = ?
            WHERE id = ?`,
        );
        const now = nowIso();
        for (const d of doomed) clear.run(now, d.outingId);
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, doomed };
}

/**
 * Clear a summary that is demonstrably the text of an article about somewhere else.
 *
 * THE FOURTH SWEEP, and the narrowest of them. `summarise` now refuses an article whose name
 * contradicts the outing's (`articleNamesOuting`) and prefers, among an outing's several
 * `wikipedia` tags, one that agrees. This is the same judgement applied backwards over what
 * was already stored — the rows written while the stage had no opinion at all, which is how
 * `Wolfertturm` came to be described as `Schloss Ehingen` and two petting zoos on the
 * Killesberg both took the `Killesbergturm` article.
 *
 * IT DOES NOT JUDGE ON THE NAME GATE ALONE, and that restraint is the whole of its safety.
 * An outing's `source_ref` rows say which articles it was ever attached to; they do not say
 * which one the stored TEXT came from, and 161 of the 471 published summaries with a
 * Wikipedia reference have more than one. So the sweep first has to SEE the article in the
 * summary: every identifying word of the article's title has to appear in the summary's
 * opening, which is Wikipedia's own habit of naming its subject in the first sentence used as
 * evidence rather than assumed. Only then is the name gate asked, and only a `contradicts` —
 * never an `undecided` — condemns the row.
 *
 * Measured over all 609 published summaries: EIGHT rows are the text of an article the gate
 * contradicts, and 15 across every status. Six of the eight are on the hand-flagged list
 * (`Wolfertturm` as `Schloss Ehingen`, `Egelsee` as `Burg Wartenberg`, both Killesberg
 * petting zoos as `Killesbergturm`, `NES388 Beobachtungsstand` as the whole Neckar-Enz-
 * Stellung, and outing 189). Two are not: outing 234 `Weilerburg (Rottenburg)` carrying
 * `Burgstall Rotenburg`, a different castle site in the same town, and outing 1620
 * `Schlattstaller Goldloch` carrying `Schwarze Lauter`, the stream it is the source of.
 *
 * ONE OF THE EIGHT IS A FALSE CONDEMN and it is accepted: outing 189 `Ruine Turmberg
 * (Aichelberg)` is described by `Burgruine Aichelberg`, which is the same ruin under the name
 * Wikipedia chose for it. The outing also carries a `Ruine Turmberg (Aichelberg)` tag, so the
 * next `summarise` run puts a right summary back — and until it does, a blank card is the
 * correct value.
 *
 * WHAT IT DELIBERATELY DOES NOT REACH. The same name test asked of the summary's own opening
 * declaration — the only way to reach the heritage-register and OSM `description` channels,
 * which carry no article title to compare against — condemns 64 of the 546 non-flagged
 * published summaries, 11.7%, and the great majority of those are correct. A
 * Landesdenkmalpflege record describes what is on the ground without ever naming it: "Die
 * Anlage umfasst eine mittelalterliche Wasserburg", "In diesem Gebiet liegt eine Gruppe von
 * 24 Grabhügeln". A rule that cannot tell those from `Römerzeitliche Siedlung` on a minigolf
 * course must decline both, and declining both here means deleting the correct ones. So the
 * gate is scoped to the channel where the source names its own subject, and the register
 * channel keeps its wrong-place summaries until a rule that can see them is found — a
 * kind-mismatch rule rather than a name one, most likely.
 *
 * `source_ref` GOES WITH THE SUMMARY here, unlike in the two sweeps above and for the reason
 * the run-85 repair gives: the reference names an article that has just been shown not to be
 * about this place, so it is a claim about nothing. An outing's OTHER references — the ones
 * that agree — are untouched, which is what leaves `summarise` something to re-read.
 */

export type WrongArticleSummary = {
  outingId: number;
  outing: string;
  status: string;
  /** The article the stored text is, and which the name gate contradicts. */
  article: string;
  head: string;
};

export type ArticleRepairStats = {
  considered: number;
  /** Summaries whose text could be traced to one of the outing's own articles. */
  articleIdentified: number;
  /**
   * Rows actually cleared, which is `doomed.length` on a dry run and can be LOWER on an
   * applied one: the UPDATE repeats the layer guard, so a summary answered by hand between
   * the SELECT and the write is skipped. Counting from the loop rather than from the list is
   * what stops the report claiming a row it deliberately did not touch.
   */
  cleared: number;
  /** Rows the layer guard skipped because a person answered the field first. */
  keptHumanAnswered: number;
  deleted: boolean;
};

/**
 * How much of a summary counts as its opening, for the subject test.
 *
 * Wider than `OPENING_CHARS` because this window has to contain a whole ARTICLE TITLE rather
 * than a single category noun, and "Burg Wartenberg, auch Wartinberch, Pragburg, Wartberg und
 * Warpperg genannt" spends ninety characters on its own aliases before the sentence
 * continues. It is the window the measurement above was taken over.
 */
const ARTICLE_WINDOW = 200;

/**
 * Is this article's title the subject the stored text opens by describing?
 *
 * Every identifying word of the title, inside `ARTICLE_WINDOW`. Deliberately the strict
 * direction: a title we cannot find in the text is not evidence that the text came from
 * somewhere else, only that we cannot prove it came from here — and this sweep deletes.
 */
function summaryIsAbout(articleTitle: string, summary: string): boolean {
  const words = identifyingWords(articleTitle.replace(/\s*\([^)]*\)\s*$/, ""));
  if (words.length === 0) return false;
  const opening = normalizeName(summary.slice(0, ARTICLE_WINDOW));
  return words.every((w) => opening.includes(w));
}

/** The article title inside a stored `source_ref.external_id`, in either form it is written. */
const refArticleTitle = (externalId: string): string =>
  decodeArticleTitle(externalId.replace(/^https?:\/\/[^/]+\/wiki\//, ""));

export function clearWrongArticleSummaries(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: ArticleRepairStats; doomed: WrongArticleSummary[] } {
  const rows = db
    .prepare(
      // 'harvested' exactly, for the reason it is exact in every sweep in this file: a summary
      // the family typed is layered 'human' and nothing in the pipeline may touch it.
      `SELECT id, name, municipality, summary, status FROM outing
        WHERE summary IS NOT NULL
          AND json_extract(field_layers, '$.summary') = 'harvested'
        ORDER BY id`,
    )
    .all() as Array<{
    id: number;
    name: string;
    municipality: string | null;
    summary: string;
    status: string;
  }>;

  const refsOf = db.prepare(
    `SELECT external_id FROM source_ref
      WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'wikipedia'
      ORDER BY id`,
  );

  const doomed: WrongArticleSummary[] = [];
  let articleIdentified = 0;

  for (const r of rows) {
    // `summarise` stores the REST path form and `wikipedia:geo` the display form; both are
    // read through the writing stage's own decoder, so this audit cannot drift from it.
    const titles = (refsOf.all(r.id) as Array<{ external_id: string }>).map((x) =>
      refArticleTitle(x.external_id),
    );
    const subject = titles.find((t) => summaryIsAbout(t, r.summary));
    if (!subject) continue;
    articleIdentified++;
    if (articleNamesOuting(subject, r.name, r.municipality) !== "contradicts") continue;
    doomed.push({
      outingId: r.id,
      outing: r.name,
      status: r.status,
      article: subject,
      head: r.summary.slice(0, 80).replace(/\s+/g, " "),
    });
  }

  const stats: ArticleRepairStats = {
    considered: rows.length,
    articleIdentified,
    cleared: doomed.length,
    keptHumanAnswered: 0,
    deleted: opts.apply === true,
  };

  if (opts.apply === true && doomed.length > 0) {
    const runId = startRun(db, "summary-article");
    try {
      tx(db, () => {
        const clear = db.prepare(
          // The layer guard is repeated in the UPDATE itself, as `denkmal:vanished` does it:
          // between the read above and this write a person can have answered the field, and
          // the oldest rule in the project is that the pipeline never overwrites them.
          `UPDATE outing
              SET summary = NULL,
                  field_layers = json_remove(field_layers, '$.summary'),
                  updated_at = ?
            WHERE id = ?
              AND json_extract(field_layers, '$.summary') = 'harvested'`,
        );
        // Only the reference to the article that has just been shown to be about somewhere
        // else. The outing's other references stay: they are correct evidence, and they are
        // what `summarise` re-reads to put a right summary back.
        const refIds = db.prepare(
          `SELECT id, external_id FROM source_ref
            WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'wikipedia'`,
        );
        const dropRef = db.prepare("DELETE FROM source_ref WHERE id = ?");
        const now = nowIso();
        let cleared = 0;
        for (const d of doomed) {
          if (clear.run(now, d.outingId).changes === 0) {
            // Only reachable if the layer changed under us. Reported rather than swallowed,
            // as `denkmal:vanished` reports it: a silent zero-row UPDATE is how a promise
            // like "nothing overwrites a human field" stops being checkable.
            stats.keptHumanAnswered++;
            continue;
          }
          cleared++;
          for (const ref of refIds.all(d.outingId) as Array<{ id: number; external_id: string }>) {
            if (refArticleTitle(ref.external_id) === d.article) dropRef.run(ref.id);
          }
        }
        stats.cleared = cleared;
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, doomed };
}
