import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { normalizeName } from "../../lib/geo.ts";
import { fieldProvenance, nameProvenance } from "./names-qualify.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Put the cards that speak English back into German.
 *
 * All content is German (design brief §2). Nine published names and five published summaries
 * are not, and every one of them arrives the same way: an upstream that publishes a machine
 * translation. `destination.one` carries two Burladingen municipalities' English export —
 * `sources/destination-one.ts` counted 68 of 371 admitted records — and Wikidata's default
 * label for a German castle is an English one. Neither is a fact we got wrong; it is a
 * language we should never have shown.
 *
 * WHAT IS NOT A DEFECT, AND THIS IS THE HALF THAT NEEDED CARE. `Adventure Golf 817`,
 * `Adventure Golf (Stuttgart)` and `M3ELF Adventure Park` are English WORDS and German
 * PLACES: the OSM `name` is what Citygolf Stuttgart GmbH and m3elf.de call themselves, it is
 * what the sign at the entrance says, and translating it would leave the family looking for
 * something that does not exist. So the rule never fires on a word inside a name; it fires
 * only on an English CATEGORY NOUN in the category position — leading, or trailing for the
 * `<Name> Castle` shape Wikidata uses — and only when the outing's own anchor `kind` agrees
 * that the category is what the place is. Three sources have to line up before a single word
 * is changed: the English noun, the position, and the harvested kind.
 *
 * WHERE THE GERMAN COMES FROM, AND WHY IT IS NOT AN INVENTION. `GERMAN_KIND` mirrors
 * `FEATURE_LABELS` in `public/js/format.js` — the household's own word for each taxonomy
 * kind, already written and already on the screen under "In der Nähe". `names-english.test.ts`
 * asserts the two agree for every kind this stage can fire on, so the day someone changes
 * `cave` from `Höhle` to something else the test says so rather than the two drifting. The
 * proper name is copied VERBATIM: `Weilerwiesen`, `Hörschwag`, `Rotdornweg`,
 * `Scharlenbachtal-Hofwald`, `Untersulmetingen` are German already and nothing may touch
 * them. So `water playground Hörschwag` becomes `Wasserspielplatz Hörschwag` — a table
 * lookup joined to a verbatim string, not a translation anyone judged.
 *
 * THE SUMMARY IS DROPPED, NOT TRANSLATED (ADR 0002). `Extensive playground with varied play
 * equipment in Burladingen-Melchingen` could be rendered into German by a model and the
 * result would be indistinguishable from a sentence a source actually wrote. NULL is the
 * correct value: the card keeps its name, its payoff and its companions, and says nobody has
 * written this one up.
 *
 * THREE GATES ON THE SUMMARY, AND THE FIRST DRAFT HAD ONLY ONE. The first version cleared
 * any summary that was character-for-character the anchor's own `dest_one_text` — which is a
 * true statement about provenance and says NOTHING about language. Its dry run offered to
 * clear 30-odd perfectly good German sentences, `Grillstelle inmitten der Natur. Nur zu Fuß
 * erreichbar.` among them, because those are the destination.one export's own words too. So:
 *
 *  1. the summary is CHARACTER-FOR-CHARACTER the anchor's `dest_one_text`, which confines
 *     this to rows a harvest copied and rules out anything `summarise` or `denkmal` wrote;
 *  2. it carries at least one **standalone English function word** — `the`, `and`, `with`,
 *     `of`, `is`, `are`, `from` — none of which is a German word;
 *  3. it carries **no German function word at all**.
 *
 * Gates 2 and 3 have to agree, and where they disagree the summary is KEPT. That is the ADR
 * 0002 shape rather than a confidence score: `Der Bikepark bietet Freeride and Downhill` has
 * both and is not a sentence this pass may judge. It is also why the test is function words
 * and not vocabulary — `sources/destination-one.ts` declined to guess the language of a
 * two-word German place name and was right to; a SENTENCE containing a standalone `and` and
 * no `und`, `der`, `die`, `ist` or `mit` is a different question with a checkable answer.
 *
 * MEASURED, 2026-09-02: 6 published rows renamed, 5 published summaries dropped, 3 English
 * business names left alone, and 1 row refused — see below.
 *
 * ONE ROW IT CANNOT FIX AND SAYS SO. `Untersulmetingen Castle` is a Wikidata row whose class
 * is `Q23413`, which `sources/wikidata.ts` already reads as `Burg`; the rename to
 * `Burg Untersulmetingen` is that class plus the village name and no judgement of ours. But
 * German usage might call it a Schloss, and the corpus holds no German label to check
 * against — no article, no OSM name, no `source_ref`. It is renamed on the source's own
 * classification and flagged in the output as the one row a person should look at, because a
 * rename we are unsure of is still better than a card that speaks English, and both are worse
 * than the household spending ten seconds on it.
 *
 * WHAT IT REFUSES TO TOUCH. A `human` layer on the field it is about to write, or an unreadable
 * `field_layers` (for a field a person may have set, a provenance blob that will not parse is
 * not permission — the same reasoning `names:qualify` uses). The two fields are asked
 * SEPARATELY: `name` about `$.name` and `summary` about `$.summary`, so a human name does not
 * protect a machine-translated summary and a human summary is never dropped because the name
 * beside it was harvested. Both writes re-check the layer in their own WHERE. Also a
 * `rejected` row — renaming one would orphan the `geohashNameKey` its exclusion was written
 * under. `slug` is never touched: it is in the URLs the family has bookmarked.
 */

/**
 * The household's German word for a taxonomy kind.
 *
 * A COPY of the entries this stage needs from `FEATURE_LABELS` in `public/js/format.js`,
 * pinned by a test rather than imported: that file is browser ESM served as a static asset
 * and the pipeline does not load it. Only the kinds an English category noun below maps to
 * appear here — adding a noun means adding its kind, and the test will demand the word match.
 */
export const GERMAN_KIND: Record<string, string> = {
  playground: "Spielplatz",
  water_park: "Wasserspielplatz",
  nature_res: "Naturschutzgebiet",
  castle: "Burg",
  ruin: "Ruine",
  palace: "Schloss",
  cave: "Höhle",
  museum: "Museum",
};

/**
 * An English category noun, where it sits, and the kind the anchor must already be.
 *
 * `de` is given outright where the German is a compound the kind table cannot express:
 * a `leisure=playground` with a water garden is a `Wasserspielplatz` and an
 * `Abenteuerspielplatz` is neither of the two, and both are `kind = 'playground'` in our
 * taxonomy. Where `de` is absent the word comes from `GERMAN_KIND[kind]`, which is the case
 * that must stay the default.
 *
 * ORDER IS SIGNIFICANT: `adventure playground` and `water playground` are tried before the
 * bare `playground` they contain.
 */
type Category = {
  /** Anchored at one end of the name — never mid-string. See the Adventure Golf note. */
  en: RegExp;
  where: "leading" | "trailing";
  /** The anchor kind that has to agree before the word is replaced. */
  kind: string;
  /** The German noun, where the kind's own word is not specific enough. */
  de?: string;
};

export const CATEGORIES: readonly Category[] = [
  { en: /^adventure\s+playground\s+/iu, where: "leading", kind: "playground", de: "Abenteuerspielplatz" },
  { en: /^water\s+playground\s+/iu, where: "leading", kind: "playground", de: "Wasserspielplatz" },
  { en: /^playground\s+/iu, where: "leading", kind: "playground" },
  { en: /^nature\s+reserve\s+/iu, where: "leading", kind: "nature_res" },
  { en: /\s+castle$/iu, where: "trailing", kind: "castle" },
  { en: /\s+castle\s+ruins?$/iu, where: "trailing", kind: "ruin" },
];

/**
 * The German name for an English one, or null where nothing here applies.
 *
 * Pure and exported so the rule can be stated in a test without a database. Returns null
 * rather than guessing whenever the kind and the noun disagree — a `leisure=playground`
 * called `Adventure Golf 817` reaches neither branch, because `Adventure Golf` is not a
 * category noun in the category position.
 */
export function germanName(name: string, anchorKind: string | null): string | null {
  if (!anchorKind) return null;
  for (const c of CATEGORIES) {
    if (c.kind !== anchorKind) continue;
    if (!c.en.test(name)) continue;
    const proper = name.replace(c.en, "").trim();
    if (!proper) return null; // nothing but the category word: there is no name to keep
    const noun = c.de ?? GERMAN_KIND[c.kind];
    if (!noun) return null;
    const to = `${noun} ${proper}`;
    return to === name ? null : to;
  }
  return null;
}

/**
 * Standalone English function words, none of which is also a German word.
 *
 * Deliberately short and deliberately closed. `was`, `also`, `die`, `war`, `man`, `in`, `bei`
 * and `hat` all look English and are German, and every one of them is left out; so is every
 * noun, because a German sentence quoting an English proper name would trip on those and not
 * on these.
 */
const ENGLISH_FUNCTION_WORDS =
  /\b(the|and|of|with|for|from|is|are|were|been|have|has|this|which|there|their|your|about|near|between|located|into|onto|upon)\b/iu;

/**
 * German function words. One is enough to keep the summary, whatever else it contains.
 *
 * The veto half of the rule: a sentence with both vocabularies is one this pass cannot read,
 * and unreadable means leave alone.
 *
 * NOT `\b`, AND THE DIFFERENCE DELETES GERMAN SENTENCES. JavaScript's `\w` is ASCII even under
 * `/u`, so `ü` is not a word character and there is no boundary between a space and the `ü` of
 * `über` — `/\büber\b/iu.test("Wanderweg über Tal")` is `false`, and the alternative was dead in
 * every position. Since this list is the VETO, a dead word does not merely fail to help: a
 * German sentence whose only listed German word was `über`, carrying one English-list token
 * (`Rundweg über Feld, Wald and Wiese.`), was classified English and its summary dropped. The
 * lookarounds below say "not touching a letter or digit" in Unicode terms, which is what `\b`
 * was meant to mean here. `für` was unaffected only by luck — its umlaut is medial.
 */
const GERMAN_FUNCTION_WORDS =
  /(?<![\p{L}\p{N}_])(?:der|die|das|den|dem|des|ein|eine|einer|einem|einen|und|oder|ist|sind|war|waren|wird|wurde|werden|kann|man|sich|nicht|auch|auf|aus|bei|mit|von|für|im|am|zum|zur|nach|über|durch|zwischen|sowie|hier|dort|es|sie|ihr|dieser|diese|dieses)(?![\p{L}\p{N}_])/iu;

/**
 * Is this sentence provably the English export's, rather than the German one's?
 *
 * Pure and exported so the rule can be stated without a database. Both directions have to
 * agree; a sentence carrying neither vocabulary — a bare `-`, a place name on its own — is
 * not English by this test and is kept.
 */
export function isEnglishSentence(text: string): boolean {
  return ENGLISH_FUNCTION_WORDS.test(text) && !GERMAN_FUNCTION_WORDS.test(text);
}

export type EnglishRow = {
  outingId: number;
  status: string;
  from: string;
  to: string | null;
  /** The English sentence this pass would clear, or null if the summary is staying. */
  summaryDropped: string | null;
  /** Set where the rename rests on a source classification with nothing to check it against. */
  needsAHumanEye: string | null;
};

export type EnglishDecline = {
  outingId: number;
  name: string;
  because: string;
};

export type EnglishStats = {
  considered: number;
  renamed: number;
  renamedPublished: number;
  summariesDropped: number;
  declined: number;
  applied: boolean;
};

type Row = {
  id: number;
  name: string;
  summary: string | null;
  status: string;
  field_layers: string;
  anchor_kind: string | null;
  /** The anchor's own `dest_one_text`, where it has one. */
  dest_one_text: string | null;
};

export function repairEnglishNames(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: EnglishStats; rows: EnglishRow[]; declined: EnglishDecline[] } {
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.summary, o.status, o.field_layers,
              p.kind AS anchor_kind,
              json_extract(p.tags, '$.dest_one_text') AS dest_one_text
         FROM outing o
         LEFT JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
         LEFT JOIN poi p         ON p.id = op.poi_id
        WHERE o.status IN ('candidate', 'published', 'stale')
        ORDER BY o.id`,
    )
    .all() as Row[];

  const stats: EnglishStats = {
    considered: rows.length,
    renamed: 0,
    renamedPublished: 0,
    summariesDropped: 0,
    declined: 0,
    applied: opts.apply === true,
  };
  const out: EnglishRow[] = [];
  const declined: EnglishDecline[] = [];

  for (const r of rows) {
    const to = germanName(r.name, r.anchor_kind);
    // Three gates, and the language one is the gate the first draft did not have — see the
    // header. A summary `summarise` or `denkmal` wrote is out of scope whatever it looks like.
    const englishSummary =
      r.summary !== null &&
      r.dest_one_text !== null &&
      r.summary.trim() === r.dest_one_text.trim() &&
      isEnglishSentence(r.summary);
    if (to === null && !englishSummary) continue;

    // TWO FIELDS, TWO LAYERS, TWO DECISIONS.
    //
    // This used to ask `nameProvenance` once and let the answer govern both writes, which got
    // the rule backwards in both directions. A card with `{"name":"harvested","summary":"human"}`
    // had the summary a person wrote deleted — the pipeline overwriting a `human` field layer,
    // which is the one thing the project says it never does. And a card whose NAME a person had
    // fixed was declined whole, so the English sentence this stage exists to remove stayed on it.
    //
    // `summary` is asked about `summary`, `name` about `name`, and either may proceed alone.
    const nameLayer = nameProvenance(r.field_layers);
    const summaryLayer = fieldProvenance(r.field_layers, "summary");

    const rename = to !== null && nameLayer === "pipeline";
    const dropSummary = englishSummary && summaryLayer === "pipeline";

    if (!rename && !dropSummary) {
      stats.declined++;
      const layer = to !== null ? nameLayer : summaryLayer;
      const field = to !== null ? "name" : "summary";
      declined.push({
        outingId: r.id,
        name: r.name,
        because:
          layer === "human"
            ? `a human set this ${field}`
            : "field_layers will not parse",
      });
      continue;
    }

    if (rename) {
      stats.renamed++;
      if (r.status === "published") stats.renamedPublished++;
    }
    if (dropSummary) stats.summariesDropped++;

    out.push({
      outingId: r.id,
      status: r.status,
      from: r.name,
      // `null` when a human owns the name: the summary drop below still runs.
      to: rename ? to : null,
      summaryDropped: dropSummary ? r.summary : null,
      // The Wikidata castles: renamed off a class, with no German label in the corpus to
      // check the word against. See the header.
      needsAHumanEye:
        rename && r.dest_one_text === null && (r.anchor_kind === "castle" || r.anchor_kind === "ruin")
          ? "renamed from the Wikidata class alone — Burg or Schloss is not evidenced here"
          : null,
    });
  }

  if (opts.apply === true && out.length > 0) {
    const runId = startRun(db, "names-english");
    try {
      tx(db, () => {
        // `slug` is absent on purpose. `field_layers.name` stays `harvested`: the words are
        // still the source's own — its proper name and its own classification — and only the
        // language of the category noun has changed.
        // The layer is re-checked in the WHERE, not only in the loop above. Every other
        // clearing sweep in this pipeline guards the write itself (summarise.ts, the three in
        // wikipedia-repair.ts), and for good reason: the decision was taken against a row read
        // before the transaction, and a stage that decides in one place and writes in another
        // has two chances to disagree about who owns a field.
        const rename = db.prepare(
          `UPDATE outing SET name = ?, name_norm = ?, updated_at = ?
            WHERE id = ?
              AND COALESCE(json_extract(field_layers, '$.name'), '') <> 'human'`,
        );
        // `field_layers.summary` is removed with the summary, so nothing claims a provenance
        // for a value that is no longer there.
        const clear = db.prepare(
          `UPDATE outing
              SET summary = NULL,
                  field_layers = json_remove(field_layers, '$.summary'),
                  updated_at = ?
            WHERE id = ?
              AND COALESCE(json_extract(field_layers, '$.summary'), '') <> 'human'`,
        );
        const now = nowIso();
        for (const w of out) {
          if (w.to !== null) rename.run(w.to, normalizeName(w.to), now, w.outingId);
          if (w.summaryDropped !== null) clear.run(now, w.outingId);
        }
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, rows: out, declined };
}
