import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { generate, ollamaAvailable } from "../../lib/ollama.ts";
import { addSourceRef } from "../poi-repo.ts";
import { finishRun, startRun } from "../run.ts";
import { hasDistinctiveWord, identifyingWords, searchName, sharedNameWord } from "./photos.ts";
import { describesASettlement } from "./wikipedia-geo.ts";

/**
 * Summaries, at the lowest cost that produces an honest result.
 *
 * Almost none of this needs a model. Wikipedia's REST API returns a ready-written extract
 * for any article, so for the ~1500 outings that have one, a summary is a plain HTTP fetch
 * — no tokens, local or paid. A local model is used only to COMPRESS an over-long extract,
 * which is grounded rewriting rather than generation.
 *
 * Outings with no source text get no summary. That is the correct value, not a gap to fill
 * (ADR 0002): inventing a paragraph about a place nobody has written about is precisely
 * the failure this project is built to avoid.
 */

export const WIKI_LICENCE = "CC-BY-SA-4.0";
export const WIKI_ATTRIBUTION = "Wikipedia contributors";

/** Two sentences is what fits on a card the family reads in fifteen seconds. */
const TARGET_CHARS = 260;

/**
 * The gap this stage owes Wikimedia, which it was not paying.
 *
 * Every other Wikimedia stage in the pipeline — `photos`, `photos:tags`, `photos:commons`,
 * `denkmal` — sleeps a second after an UNCACHED fetch. `summarise` slept nothing, and while
 * it only ever resolved a third of its identifiers that was slow rather than visible. Reading
 * the OSM tags trebles the request count and the burst is what surfaces: measured against a
 * copy of the corpus, the no-gap version took 18 HTTP 429s over 29 articles and then spent
 * its time in exponential backoff — five articles in five minutes. The gap is cheaper than
 * the backoff it avoids, and it is paid only on a cache miss, so a re-run costs nothing.
 */
const POLITE_GAP_MS = 1_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * German Wikipedia answering with an IDENTIFIER instead of a first paragraph.
 *
 * Some articles have no lead prose at all — the intro is generated from an infobox — and
 * TextExtracts then renders the whole of `exintro` as the article's Wikidata link:
 *
 *   {"pageid":375527,"title":"Unterhausen (Lichtenstein)","extract":"Wikidata: Unterhausen (Q47525111)"}
 *
 * That is what put `Wikidata: Unterhausen (Q47525111)` on the `Hallenbad Unterhausen` card
 * and twelve more like it. It slipped through everything: it is 33 characters, so it clears
 * the `length > 30` gate below; it names no settlement category, so `describesASettlement`
 * in `wikipedia:geo` reads it as a place rather than a village; and it is shorter than
 * `TARGET_CHARS`, so it is never even offered to the model.
 *
 * ANCHORED AT BOTH ENDS, deliberately. A real paragraph that happens to mention a Q-number
 * — Wikipedia articles about datasets do — is prose and stays. Only a summary that is
 * NOTHING BUT the identifier is refused. Per ADR 0002 the correct value is then NULL: a
 * blank card says nobody has written this up, and a Q-number says the same thing while
 * looking like a description.
 */
const WIKIDATA_PLACEHOLDER = /^Wikidata:\s*\S.*\(Q\d+\)$/;

/**
 * Is this extract prose about a place, rather than an identifier standing in for one?
 *
 * Shared with `wikipedia:geo`, which reaches the same API by a different route, and with
 * `summaries:junk`, which applies it to what is already stored. One predicate in one place:
 * an audit that re-implements the rule it audits drifts from it, which this pipeline has
 * already paid for once (see `wikipedia-repair.ts`).
 *
 * It does NOT judge length. Every caller has its own length gate for its own source, and
 * folding them together here would silently change all three.
 */
export function usableExtract(extract: string | null | undefined): boolean {
  const text = extract?.trim() ?? "";
  if (text.length === 0) return false;
  return !WIKIDATA_PLACEHOLDER.test(text);
}

/**
 * The article title inside a `wikipedia` tag, whichever of the two forms it arrives in.
 *
 * **This is the bug that cost 1 345 identifiers.** Two harvests write this tag and they do
 * not agree on its shape:
 *
 *   harvest:wikidata  ->  `https://de.wikipedia.org/wiki/Burg_Teck`   1 268 tags
 *   harvest:osm       ->  `de:Burg Teck`                              1 345 tags
 *
 * The prefix form is what OpenStreetMap actually documents and is the majority of the column.
 * `summarise` only ever split on `/wiki/`, so every OSM tag returned `undefined`, fell out as
 * `noSourceText`, and was counted as a place nobody had written about — when we were holding
 * the name of its article all along. Measured over the whole `poi` table the split is exact:
 * every `osm` row is the prefix form and every `wikidata` row is the URL form, so the stage
 * had never once read an OSM tag.
 *
 * **Only German is accepted, and that is not a shortcut.** We fetch `de.wikipedia.org`, so
 * handing it an `en:` title asks the German Wikipedia for an English article name: it either
 * 404s or — the case that matters — resolves to a *different subject* that happens to share
 * the string. A tag naming another language names an article on another wiki, and the honest
 * answer is that this stage cannot reach it. One `en:` tag exists in the corpus today.
 *
 * Underscores and spaces are interchangeable in a title; the REST path wants it percent-
 * encoded, and a URL-form tag is already encoded, so the two forms are normalised apart.
 */
export function wikipediaArticleTitle(tag: string | null | undefined): string | null {
  const raw = tag?.trim() ?? "";
  if (raw.length === 0) return null;

  // URL form, from harvest:wikidata. Already percent-encoded; take it verbatim.
  const slash = raw.indexOf("/wiki/");
  if (slash !== -1) {
    const title = raw.slice(slash + "/wiki/".length).trim();
    if (title.length === 0) return null;
    // A URL form for another language wiki is refused for the same reason `en:` is.
    if (!/(^|\/\/)de\.(m\.)?wikipedia\.org/.test(raw)) return null;
    return title.split("#")[0] || null;
  }

  // Prefix form, from harvest:osm — `de:Burg Teck`.
  const prefix = /^([a-z]{2,3})(?:-[a-z-]+)?:(.+)$/i.exec(raw);
  if (prefix) {
    if (prefix[1]!.toLowerCase() !== "de") return null;
    const title = prefix[2]!.trim().split("#")[0]!.trim();
    if (title.length === 0) return null;
    return encodeURIComponent(title.replace(/ /g, "_"));
  }

  // Anything else is not an identifier we can resolve. A bare string is ambiguous — it could
  // be a title, could be a slug, could be junk — and guessing is the failure this repo avoids.
  return null;
}

/**
 * How much of an extract the subject test reads, matching `wikipedia:geo` and `summary:repair`.
 *
 * A fixed window rather than "the first sentence", and that is deliberate. Splitting German
 * prose on `.` is wrong for this corpus: measured over the 770 stored summaries, **56 (7.3%)
 * have a naive first "sentence" under 60 characters** because the text abbreviates — `755 m
 * ü. NN` (71 occurrences), `ca.` (20), ordinals like `im 13. Jahrhundert` (~90), `St.`,
 * `n. Chr.`, `Jh.`. A head truncated at `ist eine 853 m ü.` never reaches the noun the
 * settlement test is looking for, and the miss writes a village summary onto a tower — the
 * false negative is the dangerous direction here.
 *
 * 300 characters is what `wikipedia-geo.ts` and `wikipedia-repair.ts` already pass, and
 * `describesASettlement` stops by itself at the first locative word, so a generous window
 * costs nothing. One question, one convention.
 */
const SUBJECT_WINDOW = 300;

/**
 * Does this article's title name the outing, contradict it, or say nothing either way?
 *
 * THE FAILURE IT EXISTS FOR. A cluster carries the `wikipedia` tags of everything in it and
 * this stage had no opinion on which of them was about the outing, so `Wolfertturm` was
 * described as `Schloss Ehingen`, `Egelsee` as `Burg Wartenberg`, and two different petting
 * zoos on the Killesberg both took the `Killesbergturm` article. The rank in `candidateSql`
 * orders the POIs a tag sits on; it cannot see what the tag SAYS, so a member POI's article
 * still won whenever the anchor carried none.
 *
 * THREE ANSWERS, NOT TWO, and the third is the whole reason this is not `articleNamesPlace`
 * from `wikipedia:geo`. That gate strips the municipality from both sides, because there the
 * only thing linking article to outing is a coordinate and the village's own article must not
 * pass on the village's name. Here the tag was written onto THIS object by a mapper — far
 * better evidence — and stripping the settlement leaves `Burg Haigerloch` as the word "burg",
 * which identifies nothing: measured over the 471 published summaries carrying a Wikipedia
 * reference, the strict gate refuses 60 and 56 of them are correct. So the settlement stays,
 * and instead the gate is allowed to answer that it cannot tell.
 *
 * `undecided` means one of the two names carries no word that could identify ONE place —
 * `Burg Teck`, `Schloss Riet`, `Max-Eyth-See` are the whole of their own names and none of
 * them survives `hasDistinctiveWord`. There is nothing to compare, so the gate declines to
 * have an opinion and the pick order below prefers an `agrees` candidate over it. Refusing
 * them instead costs 20 correct summaries in 440 and gains four.
 *
 * `contradicts` is reserved for the case where both names DO carry an identifying word and
 * none of them is shared. That is the wrong-place shape, and it is what stays refused: over
 * the same 471 it reaches `Killesbergturm` on both petting zoos and `Neckar-Enz-Stellung` on
 * a single Beobachtungsstand, and loses one summary — outing 1620 `Schlattstaller Goldloch`,
 * described by `Schwarze Lauter`, the stream it is the source of. Per ADR 0002 a blank card
 * is the correct value for that one too.
 *
 * WHAT IT COSTS ACROSS THE WHOLE STAGE, since only 471 of its candidates have a summary yet:
 * of the 660 outings inside the hour whose POIs carry a resolvable `wikipedia` tag, 19 have
 * every candidate contradicted and would get nothing. Read out by hand, most of those are the
 * failure this is for — `Dominikanerinnenkloster Sirnau` / `Villa Merkel`, `Heimatmuseum
 * Wirtles Haus` / `Liste der Museen in Baden-Württemberg`, `Stadtmuseum Altes Rathaus` /
 * `Sindelfingen` — and three or four are places whose article really is filed under the
 * parent (`Pflugfelder Torhaus` / `Ludwigsburger Torhäuser`, `Pumphäusle` / `Historisches
 * Pumpwerk (Onstmettingen)`). Those are the accepted cost, in the cheap direction.
 */
export type NameAgreement = "agrees" | "contradicts" | "undecided";

export function articleNamesOuting(
  articleTitle: string,
  outingName: string,
  municipality?: string | null,
): NameAgreement {
  // A parenthesised disambiguator is Wikipedia saying WHICH Wackerstein, not part of the
  // rock's name — the same reading `articleNamesPlace` gives it.
  const bare = articleTitle.replace(/\s*\([^)]*\)\s*$/, "");
  const article = identifyingWords(bare).filter((w) => hasDistinctiveWord([w]));
  const outing = identifyingWords(searchName(outingName, municipality)).filter((w) =>
    hasDistinctiveWord([w]),
  );
  if (article.length === 0 || outing.length === 0) return "undecided";

  for (const a of outing) {
    for (const b of article) {
      const shared = sharedNameWord(a, b);
      if (shared && hasDistinctiveWord([shared])) return "agrees";
    }
  }
  return "contradicts";
}

/**
 * The grounding rules every compression in this pipeline is given, in one place.
 *
 * Exported because `denkmal:vanished` compresses German source prose for the same reason and
 * under the same rule, and a second copy of these five lines would drift from these ones. It
 * caches its compressions on the exact text of this prompt, so editing anything below
 * invalidates what it stored rather than silently reusing an answer to a different question.
 */
export const COMPRESS_SYSTEM = [
  "Du kürzt deutsche Ortsbeschreibungen für eine Familien-Ausflugs-App.",
  "Regeln:",
  "1. Verwende AUSSCHLIESSLICH Informationen aus dem gegebenen Text.",
  "2. Erfinde NICHTS: keine Altersangaben, keine Dauer, keine Wegbeschaffenheit,",
  "   keine Öffnungszeiten, keine Eignung für Kinder, wenn es nicht dasteht.",
  "3. Höchstens zwei Sätze, sachlich, kein Werbeton.",
  "4. Antworte nur mit dem gekürzten Text, ohne Vorrede.",
].join("\n");

/** The instruction itself, shared for the same reason `COMPRESS_SYSTEM` is. */
export const compressPrompt = (extract: string): string =>
  `Kürze auf höchstens zwei Sätze:\n\n${extract}`;

/**
 * Shorten a sourced extract to card length, or hand it back untouched.
 *
 * Grounded rewriting, never generation: the model is given text a source actually asserts
 * and told to make it shorter. A compression that is not shorter, or that comes back empty
 * or stunted, is discarded in favour of the original — a local model that rambles is worse
 * than the sourced paragraph it was asked to trim.
 *
 * Shared with the Wikipedia geosearch stage, which has the same problem for the same reason:
 * whichever route an extract arrives by, it is Wikipedia's opening paragraph and it is
 * usually two or three times what fits on a card.
 */
export async function compressExtract(
  extract: string,
  canCompress: boolean,
): Promise<{ text: string; compressed: boolean }> {
  if (extract.length <= TARGET_CHARS || !canCompress) return { text: extract, compressed: false };

  const shortened = await generate(compressPrompt(extract), {
    system: COMPRESS_SYSTEM,
    maxTokens: 160,
  });
  if (shortened && shortened.length < extract.length && shortened.length > 40) {
    return { text: shortened, compressed: true };
  }
  return { text: extract, compressed: false };
}

export type SummariseStats = {
  considered: number;
  fromWikipedia: number;
  compressedLocally: number;
  noSourceText: number;
  /** A tag was there, but it named an article on another language's wiki. */
  foreignWiki: number;
  /** The article was fetched and is about the village, not the place. See `summary:repair`. */
  describesSettlement: number;
  /** The article is a disambiguation page, or its lead is a bare Wikidata identifier. */
  unusableExtract: number;
  /** Every article the outing's POIs name is about a place with a different name. */
  rejectedName: number;
  /** Outings whose chosen article was NOT the best-ranked one, because the rank disagreed. */
  reorderedByName: number;
  failed: number;
};

type Candidate = {
  id: number;
  name: string;
  wikipedia: string | null;
};

/** The article page a title names. Also the `source_ref.url` we store. */
export const articleUrl = (title: string): string => `https://de.wikipedia.org/wiki/${title}`;

/** One (outing, wikipedia tag) pair, with the rank of the POI the tag sits on. */
export type CandidateRow = {
  id: number;
  name: string;
  municipality: string | null;
  wikipedia: string | null;
  rank: number;
};

/** An outing and every article its POIs name, best-ranked first. */
export type RankedCandidate = {
  id: number;
  name: string;
  municipality: string | null;
  tags: string[];
};

/**
 * Which POI's `wikipedia` tag speaks for the outing.
 *
 * A cluster carries the tags of everything in it, and they are not equally about the place.
 * `Altes Schloss (Stuttgart)` holds five articles — its own, plus `Neues Schloss Stuttgart`,
 * `Burg Stuttgart`, `Neuer Bau (Stuttgart)` and `Kollegiatstift Heilig Kreuz` on member POIs
 * — and the previous `LIMIT 1` with no `ORDER BY` picked whichever the query planner reached
 * first. That is how `Sternbergturm` came to be pointed at `Burg Gomadingen`.
 *
 * The order is evidence-shaped rather than arbitrary: a POI carrying the outing's OWN name is
 * the outing, an `anchor` is what justified the card, and a `payoff` or `supporting` member is
 * something that happens to stand nearby. Ties break on `poi.id` so two runs agree.
 */
const candidateSql = (opts: { limit?: number; force?: boolean }): string => `
  SELECT o.id, o.name, o.municipality, json_extract(p.tags, '$.wikipedia') AS wikipedia,
         (CASE WHEN p.name_norm = o.name_norm THEN 0 ELSE 2 END)
       + (CASE WHEN op.role = 'anchor' THEN 0 ELSE 1 END) AS rank
    FROM outing o
    LEFT JOIN outing_poi op ON op.outing_id = o.id
    LEFT JOIN poi p ON p.id = op.poi_id
                   AND json_extract(p.tags, '$.wikipedia') IS NOT NULL
   WHERE o.drive_minutes <= 60
     ${opts.force ? "" : "AND o.summary IS NULL"}
     -- Rule 2: the pipeline never overwrites a human field layer. Without the summary IS NULL
     -- clause above, --force would have done exactly that.
     AND coalesce(json_extract(o.field_layers, '$.summary'), '') <> 'human'
   ORDER BY o.endorsement DESC, o.drive_minutes, o.id, rank, p.id
`;

/**
 * Collapse the (outing, tag) rows into one entry per outing, tags best-ranked first.
 *
 * `limit` is applied to OUTINGS here rather than to rows in SQL, because a limit on rows
 * truncates an outing's tag list mid-way and would silently change which article is chosen.
 */
export function rankCandidates(rows: CandidateRow[], limit?: number): RankedCandidate[] {
  const byId = new Map<number, RankedCandidate>();
  for (const r of rows) {
    let entry = byId.get(r.id);
    if (!entry) {
      entry = { id: r.id, name: r.name, municipality: r.municipality, tags: [] };
      byId.set(r.id, entry);
    }
    // The SQL already ordered by rank; the LEFT JOIN yields a null tag for an outing with no
    // wikipedia-tagged POI at all, which is the `noSourceText` case and not an empty string.
    if (r.wikipedia && !entry.tags.includes(r.wikipedia)) entry.tags.push(r.wikipedia);
  }
  const all = [...byId.values()];
  return limit ? all.slice(0, limit) : all;
}

export async function summariseOutings(
  db: Db,
  opts: { limit?: number; force?: boolean; dryRun?: boolean } = {},
): Promise<SummariseStats> {
  const stats: SummariseStats = {
    considered: 0,
    fromWikipedia: 0,
    compressedLocally: 0,
    noSourceText: 0,
    foreignWiki: 0,
    describesSettlement: 0,
    unusableExtract: 0,
    rejectedName: 0,
    reorderedByName: 0,
    failed: 0,
  };

  const runId = startRun(db, "summarise");
  const canCompress = await ollamaAvailable();
  if (!canCompress) {
    process.stdout.write("  ollama unavailable — extracts will be used uncompressed\n");
  }

  try {
    const rows = db.prepare(candidateSql(opts)).all() as CandidateRow[];
    const candidates = rankCandidates(rows, opts.limit);

    stats.considered = candidates.length;

    for (const row of candidates) {
      if (row.tags.length === 0) {
        stats.noSourceText++;
        continue;
      }
      // The best-ranked tag that names a German article. A tag we cannot resolve is not a
      // reason to give up on the outing: `Altes Schloss (Stuttgart)` carries five, one on the
      // anchor and four on member POIs, and the old unordered `LIMIT 1` could pick any of them.
      const resolvable = row.tags.map(wikipediaArticleTitle).filter((t) => t !== null);
      if (resolvable.length === 0) {
        stats.foreignWiki++;
        continue;
      }
      const chosen = chooseArticle(resolvable, row.name, row.municipality);
      if (!chosen) {
        // Every candidate names somewhere else. No summary is the correct value (ADR 0002).
        stats.rejectedName++;
        continue;
      }
      if (chosen.title !== resolvable[0]) stats.reorderedByName++;
      const title = chosen.title;

      let extract: string | null;
      try {
        extract = await fetchWikipediaExtract(db, title, opts.force ?? false);
      } catch {
        stats.failed++;
        continue;
      }
      if (!extract) {
        stats.unusableExtract++;
        continue;
      }

      // The tower whose `wikipedia` tag points at its village. Refused HERE rather than swept
      // up afterwards by `summary:repair` — the repair stage exists because this gate was
      // missing at write time, and a summary that is never written needs no clearing.
      if (describesASettlement(extract.slice(0, SUBJECT_WINDOW))) {
        stats.describesSettlement++;
        continue;
      }

      // Ahead of the compression, not after it. A dry run is asked which ARTICLE each
      // outing would be described by, and that question is already answered; going on to
      // shorten the text would spend an Ollama call per outing on a string nobody stores.
      if (opts.dryRun === true) {
        process.stdout.write(
          `  ${String(row.id).padStart(5)}  ${row.name.slice(0, 30).padEnd(30)} ` +
            `${chosen.agreement.padEnd(9)} ${decodeArticleTitle(title).slice(0, 34)}\n`,
        );
        stats.fromWikipedia++;
        continue;
      }

      const { text: summary, compressed } = await compressExtract(extract, canCompress);
      if (compressed) stats.compressedLocally++;

      tx(db, () => {
        db.prepare(
          `UPDATE outing
              SET summary = ?,
                  field_layers = json_set(field_layers, '$.summary', 'harvested'),
                  updated_at = ?
            WHERE id = ?
              AND coalesce(json_extract(field_layers, '$.summary'), '') <> 'human'`,
          // The layer guard is repeated here, as `denkmal:vanished` repeats it, and not left
          // to `candidateSql`: one HTTP request per outing stands between that SELECT and
          // this UPDATE, which is plenty of time for someone to answer the field by hand.
        ).run(summary, nowIso(), row.id);

        // Recorded whether or not the summary moved, exactly as `wikipedia:geo` does it. The
        // article existing and being about this place is evidence in its own right — it is
        // part of the endorsement — and that stays true for a card the family has written.
        addSourceRef(db, {
          subjectKind: "outing",
          subjectId: row.id,
          sourceKind: "wikipedia",
          externalId: title,
          // The resolved article, never the raw tag: half the tags are `de:Burg Teck`, which
          // is an identifier and not a link, and a `source_ref.url` the family cannot open is
          // an attribution that does not attribute.
          url: articleUrl(title),
          title: row.name,
          licence: WIKI_LICENCE,
          attribution: WIKI_ATTRIBUTION,
        });
      });

      stats.fromWikipedia++;
      if (stats.fromWikipedia % 50 === 0) {
        process.stdout.write(`  ${stats.fromWikipedia} summarised\n`);
      }
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * The article title as a person reads it, back out of the REST path form.
 *
 * `wikipediaArticleTitle` returns what the API wants — underscored and percent-encoded — and
 * the name gate compares WORDS, so `Schloss_Lichtenstein_(W%C3%BCrttemberg)` has to become
 * `Schloss Lichtenstein (Württemberg)` before `identifyingWords` sees it. Without this the
 * gate would read every umlaut as a word break and quietly answer `undecided` for a fifth of
 * the corpus.
 */
export function decodeArticleTitle(title: string): string {
  try {
    return decodeURIComponent(title).replace(/_/g, " ");
  } catch {
    // A tag with a stray `%` is not a reason to fail the outing; the underscores still carry
    // the words, and the gate is allowed to see a slightly worse spelling of the title.
    return title.replace(/_/g, " ");
  }
}

/**
 * Which of an outing's articles speaks for it, decided by NAME and not by the query planner.
 *
 * The candidates arrive in `candidateSql`'s rank order — the outing's own POI first, then the
 * anchor, then members — and that order is kept inside each verdict. What it cannot do is
 * notice that the anchor's tag names a different place, which is how `Egelsee` came to hold
 * `Burg Wartenberg`: both tags were there, and the rank preferred the wrong one.
 *
 * So the preference is: an article whose name AGREES with the outing's, before one the gate
 * cannot judge, and never one that contradicts it. Ties inside a group keep the POI rank, so
 * two runs over the same data choose the same article.
 */
export function chooseArticle(
  titles: string[],
  outingName: string,
  municipality: string | null,
): { title: string; agreement: NameAgreement } | null {
  const judged = titles.map((title) => ({
    title,
    agreement: articleNamesOuting(decodeArticleTitle(title), outingName, municipality),
  }));
  return (
    judged.find((c) => c.agreement === "agrees") ??
    judged.find((c) => c.agreement === "undecided") ??
    null
  );
}

/** Wikipedia's own one-paragraph extract. Deterministic, cached, no model involved. */
async function fetchWikipediaExtract(
  db: Db,
  title: string,
  force: boolean,
): Promise<string | null> {
  const api = `https://de.wikipedia.org/api/rest_v1/page/summary/${title}`;
  // `retries: 1` was too thin: a probe over 29 articles at one request a second took 18 HTTP
  // 429s from this endpoint, and one retry does not outlast the window. `cachedFetch` backs
  // off exponentially on 429, so the cost of a higher ceiling is paid only when throttled.
  const res = await cachedFetch(db, api, {
    timeoutMs: 30_000,
    retries: 4,
    ...(force ? { force } : {}),
  });
  if (!res.cached) await sleep(POLITE_GAP_MS);
  if (res.status !== 200) return null;

  const body = JSON.parse(res.body) as { extract?: string; type?: string };
  if (body.type === "disambiguation") return null;
  const extract = body.extract?.trim();
  if (!extract || extract.length <= 30) return null;
  // An article whose lead is a Wikidata link tells us nothing about the place, and it is
  // long enough to pass the length gate above. See `usableExtract`.
  return usableExtract(extract) ? extract : null;
}
