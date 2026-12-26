import type { Db } from "../db/index.ts";
import { normalizeName } from "../lib/geo.ts";
import { ADMISSION_EVIDENCE_SQL, admissionOf, type AdmissionInput } from "./admission.ts";
import { HOUSEHOLD_OF } from "./household.ts";
import { FILLER_WORDS, MEANINGS, NEGATIONS, type AskedFact, type Meaning } from "./search-words.ts";

/**
 * The text search over the places: what the app, the open data API and the MCP tools use when no
 * language model runs, which on the live server is always.
 *
 * Every meaningful word of the query has to match, each in the best way it can:
 *
 *   0 exact    the place is called exactly that
 *   1 name     its name or municipality contains the words
 *   2 text     one of its tags or its summary does
 *   3 synonym  an everyday word stands for its kind, a part of its name or a recorded fact
 *   4 synonym  ... or only for a tag, which may come from something nearby
 *
 * and a place ranks by the weakest of its words. It runs in JavaScript over the published rows, a
 * thousand short texts: SQLite folds ASCII case only and has no word boundaries, and without them
 * "Eis" is in every "Landkreis" and "Baden" in every "Baden-Württemberg".
 */
export type SearchTier = 0 | 1 | 2 | 3 | 4;

/** Which way brought in the weakest hit; see `textSearchMode`. */
export type SearchMode = "name" | "text" | "synonym";

export const modeOf = (tier: number): SearchMode => (tier <= 1 ? "name" : tier === 2 ? "text" : "synonym");

/** An everyday word and what it was read as: `{ word: "regen", as: "als drinnen erfasst" }`. */
export type Reading = { word: string; as: string };

type Term = { text: string; meaning: Meaning | null };

const BY_WORD: ReadonlyMap<string, Meaning> = new Map(MEANINGS.flatMap((m) => m.words.map((w) => [w, m] as const)));
const PHRASES = [...BY_WORD.keys()].filter((w) => w.includes(" "));

/** The words of a query worth matching one by one: no filler, nothing shorter than two letters. */
export function queryWords(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter((w) => {
    const norm = normalizeName(w);
    return norm.length >= (BY_WORD.has(norm) ? 2 : 3) && !FILLER_WORDS.has(norm);
  }))];
}

/** Every place is in it, so it narrows nothing, and its "Baden" is not for swimming. */
const STATE = /\bbaden wuerttemberg\b/g;

function termsOf(q: string): Term[] {
  let rest = ` ${normalizeName(q).replace(STATE, "")} `;
  const phrases = PHRASES.filter((p) => rest.includes(` ${p} `));
  for (const p of phrases) rest = rest.replaceAll(` ${p} `, " ");
  return [...phrases, ...new Set(queryWords(rest))].map((text) => ({ text, meaning: BY_WORD.get(text) ?? null }));
}

type Row = AdmissionInput & {
  id: number;
  municipality: string | null;
  tags: string | null;
  kinds: string | null;
  /** 1 when the fact is recorded. Only the facts the query asks for are read. */
} & { [F in Exclude<AskedFact, "free">]?: number | null };

type Doc = { row: Row; fullName: string; name: string; municipality: string; text: string; tagKeys: string[]; tagLabels: string[]; kinds: string[] };

/** A household's own answer wins over the corpus's, as on the card. */
const fact = (field: string, type: "INTEGER" | "TEXT" = "INTEGER"): string =>
  `coalesce((SELECT CAST(uf.value AS ${type}) FROM user_outing_facts uf
              WHERE uf.outing_id = o.id AND uf.field = '${field}' AND uf.household_id = ${HOUSEHOLD_OF.replace("?", "$viewer")}),
            f.${field}) AS ${field}`;

/** What `termTier` needs to answer each fact. `free` goes by the one rule in `admission.ts`. */
const factColumns = (asked: AskedFact): string =>
  asked === "free"
    ? `${fact("cost_adult_cents")}, ${fact("cost_child_cents")}, ${fact("cost_note", "TEXT")},
       ${ADMISSION_EVIDENCE_SQL} AS admission_evidence`
    : fact(asked);

/**
 * `normalizeName`, remembered: one page asks three times (items, total, how it matched), and
 * folding every summary is nine tenths of a search. Emptied when it outgrows the corpus.
 */
const folded = new Map<string, string>();
function fold(text: string | null): string {
  if (!text) return "";
  let out = folded.get(text);
  if (out === undefined) {
    if (folded.size >= 20_000) folded.clear();
    folded.set(text, (out = normalizeName(text)));
  }
  return out;
}

function documents(db: Db, userId: number, terms: Term[]): Doc[] {
  const asked = [...new Set(terms.flatMap(({ meaning }) => (meaning?.fact ? [meaning.fact] : [])))];
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.municipality, o.summary,
              (SELECT group_concat(t.key || '=' || t.label, '|') FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
                WHERE ot.outing_id = o.id) AS tags,
              (SELECT group_concat(p.kind) FROM outing_poi op JOIN poi p ON p.id = op.poi_id
                WHERE op.outing_id = o.id AND op.role = 'anchor') AS kinds
              ${asked.map((a) => `, ${factColumns(a)}`).join("")}
         FROM outing o LEFT JOIN outing_facts f ON f.outing_id = o.id
        WHERE o.status = 'published'`,
    )
    .all(asked.length > 0 ? { viewer: userId } : {}) as Row[];
  return rows.map((row) => {
    const tags = (row.tags ?? "").split("|").filter(Boolean).map((t) => t.split("=") as [string, string]);
    return {
      row,
      fullName: fold(row.name),
      name: fold(row.name).replace(STATE, ""),
      municipality: fold(row.municipality),
      text: fold(row.summary).replace(STATE, ""),
      tagKeys: tags.map(([key]) => key),
      tagLabels: tags.map(([, label]) => fold(label)),
      kinds: (row.kinds ?? "").split(",").filter(Boolean),
    };
  });
}

/** Up to this length a word is part of too many others to be looked for inside them. */
const SHORT = 3;

const wholeWord = (text: string, term: string): boolean => ` ${text} `.includes(` ${term} `);
/** German puts what a thing IS last: "Zoo" is in "Streichelzoo", "See" in "Baggersee". */
const inName = (name: string, term: string): boolean =>
  term.length > SHORT ? name.includes(term) : `${name} `.includes(`${term} `);
/** At the beginning or the end of a word: "Grab" in "Grabhügel" and "Hügelgrab", not in "vergraben". */
const inText = (text: string, term: string): boolean =>
  term.length > SHORT ? ` ${text}`.includes(` ${term}`) || `${text} `.includes(`${term} `) : wholeWord(text, term);

const inTags = (d: Doc, term: string): boolean =>
  d.tagKeys.includes(term) || d.tagLabels.some((label) => wholeWord(label, term));

const FACTS: Record<AskedFact, (r: Row) => boolean> = {
  indoor: (r) => r.indoor === 1,
  stroller_ok: (r) => r.stroller_ok === 1,
  shade: (r) => (r.shade ?? 0) > 0,
  toilets: (r) => r.toilets === 1,
  picnic_ok: (r) => r.picnic_ok === 1,
  food_onsite: (r) => r.food_onsite === 1,
  free: (r) => admissionOf(r) === "free",
};

function termTier(d: Doc, { text, meaning }: Term): SearchTier | null {
  if (meaning?.fact || meaning?.ambiguous) {
    // "Kuchen" is a town as well; a summary that mentions rain is no answer to "Regen".
    if (wholeWord(d.name, text) || wholeWord(d.municipality, text)) return 1;
    if (meaning.fact) return FACTS[meaning.fact](d.row) ? 3 : null;
  } else if (inName(d.name, text) || inText(d.municipality, text)) {
    return 1;
  } else if (inTags(d, text) || inText(d.text, text)) {
    return 2;
  }
  if (!meaning) return null;
  if (meaning.kinds?.some((k) => d.kinds.includes(k)) || meaning.names?.some((n) => d.name.includes(n))) return 3;
  return meaning.tags?.some((t) => d.tagKeys.includes(t)) ? 4 : null;
}

const AMBIGUOUS: ReadonlySet<string> = new Set(MEANINGS.flatMap((m) => (m.fact || m.ambiguous ? m.words : [])));

function tierOf(d: Doc, whole: string, terms: Term[]): SearchTier | null {
  if (d.fullName === whole) return 0;
  // A name typed in full counts even when all of its words are filler ("Kinder").
  if (inName(d.fullName, whole) && !AMBIGUOUS.has(whole)) return 1;
  let tier: SearchTier | null = null;
  for (const term of terms) {
    const t = termTier(d, term);
    if (t === null) return null;
    if (tier === null || t > tier) tier = t;
  }
  return tier;
}

/** The published places a query finds, for this viewer, by tier. */
export function searchPlaces(db: Db, userId: number, q: string): Map<number, SearchTier> {
  const found = new Map<number, SearchTier>();
  const whole = normalizeName(q);
  if (whole === "") return found;
  const terms = termsOf(q);
  // "Ohne Schatten" must not find the shady places, wherever else "ohne" occurs in their texts.
  if (terms.some((t) => NEGATIONS.has(t.text)) && terms.some((t) => t.meaning?.fact)) return found;
  for (const d of documents(db, userId, terms)) {
    const tier = tierOf(d, whole, terms);
    if (tier !== null) found.set(d.row.id, tier);
  }
  return found;
}

/**
 * What the everyday words in a query were read as, for the answer to say so. Only words that
 * brought in one of `ids` by their reading: the "Bad" of Bad Urach is no swimming pool.
 */
export function readingsOf(db: Db, userId: number, q: string, ids: ReadonlySet<number>): Reading[] {
  const terms = termsOf(q);
  const docs = documents(db, userId, terms).filter((d) => ids.has(d.row.id));
  return terms.flatMap((term) =>
    term.meaning && docs.some((d) => (termTier(d, term) ?? 0) >= 3) ? [{ word: term.text, as: term.meaning.as }] : [],
  );
}
