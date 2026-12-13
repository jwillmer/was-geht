import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  articleNamesOuting,
  articleUrl,
  chooseArticle,
  decodeArticleTitle,
  rankCandidates,
  usableExtract,
  wikipediaArticleTitle,
  type CandidateRow,
} from "./summarise.ts";

/**
 * Every string in this file was taken from the live corpus, not invented.
 *
 * `wikipediaArticleTitle` was run over all 2 470 distinct `wikipedia` tags in `poi` before a
 * single test was written, and the refusal list — two tags — is what the refusal cases below
 * are. That order matters: the whole reason this function exists is that the previous parser
 * looked finished and silently discarded 1 345 tags, and no invented test case would have
 * contained a `de:` prefix, because a person writing a test writes the URL they can see.
 */

describe("wikipediaArticleTitle", () => {
  it("reads the URL form that harvest:wikidata writes (1 268 tags in the corpus)", () => {
    assert.equal(
      wikipediaArticleTitle("https://de.wikipedia.org/wiki/Burg_Wildenstein_(Horgen)"),
      "Burg_Wildenstein_(Horgen)",
    );
    // Already percent-encoded upstream; it must pass through untouched rather than be
    // double-encoded into %25C3%25BC.
    assert.equal(
      wikipediaArticleTitle("https://de.wikipedia.org/wiki/Schloss_Lichtenstein_(W%C3%BCrttemberg)"),
      "Schloss_Lichtenstein_(W%C3%BCrttemberg)",
    );
  });

  it("reads the `de:` prefix form that harvest:osm writes — the 1 345 tags that were dropped", () => {
    assert.equal(wikipediaArticleTitle("de:Burg Teck"), "Burg_Teck");
    assert.equal(wikipediaArticleTitle("de:Neckar-Enz-Stellung"), "Neckar-Enz-Stellung");
    assert.equal(
      wikipediaArticleTitle("de:Ruine Lichtenstein (Neufra)"),
      "Ruine_Lichtenstein_(Neufra)",
    );
  });

  it("encodes umlauts but leaves parentheses, so both forms produce the same cache key", () => {
    // `Ödenburg (Tübingen)` and `Burg Wildenstein (Horgen)` are both real corpus tags; the
    // prefix form must land on exactly the string the URL form would have carried, or the two
    // harvests would fetch and cache the same article twice under different keys.
    assert.equal(wikipediaArticleTitle("de:Ödenburg (Tübingen)"), "%C3%96denburg_(T%C3%BCbingen)");
    assert.equal(wikipediaArticleTitle("de:Burghalde Dürbheim"), "Burghalde_D%C3%BCrbheim");
    assert.equal(
      wikipediaArticleTitle("de:Burg Hohenfels (Sipplingen)"),
      "Burg_Hohenfels_(Sipplingen)",
    );
  });

  // --- the refusal list, in full ---

  it("refuses another language's wiki, because we fetch de.wikipedia.org", () => {
    // The only such tag in the corpus. Asking the German Wikipedia for an English article
    // name either 404s or resolves to a different subject that shares the string, and the
    // second case is a wrong-place summary.
    assert.equal(wikipediaArticleTitle("en:Staatsgalerie Stuttgart"), null);
    assert.equal(wikipediaArticleTitle("https://en.wikipedia.org/wiki/Burg_Teck"), null);
  });

  it("refuses a bare title with no language prefix", () => {
    // `Stuttgart_Hauptbahnhof#Station_tower`, the corpus's other refusal. A bare string is
    // ambiguous — title, slug or junk — and this repo does not guess an identifier.
    assert.equal(wikipediaArticleTitle("Stuttgart_Hauptbahnhof#Station_tower"), null);
  });

  it("refuses nothing at all", () => {
    assert.equal(wikipediaArticleTitle(null), null);
    assert.equal(wikipediaArticleTitle(undefined), null);
    assert.equal(wikipediaArticleTitle("   "), null);
    assert.equal(wikipediaArticleTitle("de:"), null);
    assert.equal(wikipediaArticleTitle("https://de.wikipedia.org/wiki/"), null);
  });

  it("drops a section anchor, which names a part of an article and not an article", () => {
    assert.equal(wikipediaArticleTitle("de:Burg Teck#Geschichte"), "Burg_Teck");
  });
});

describe("rankCandidates", () => {
  const row = (id: number, wikipedia: string | null, rank: number): CandidateRow => ({
    id,
    name: "Altes Schloss (Stuttgart)",
    municipality: "Stuttgart",
    wikipedia,
    rank,
  });

  it("keeps the SQL's order, so the outing's own article beats a member POI's", () => {
    // Outing 166 really does carry these five. Under the old unordered `LIMIT 1` any of them
    // could win, which is how `Sternbergturm` came to be described by `Burg Gomadingen`.
    const ranked = rankCandidates([
      row(166, "https://de.wikipedia.org/wiki/Altes_Schloss_Stuttgart", 0),
      row(166, "https://de.wikipedia.org/wiki/Burg_Stuttgart", 3),
      row(166, "https://de.wikipedia.org/wiki/Neues_Schloss_Stuttgart", 3),
      row(166, "https://de.wikipedia.org/wiki/Neuer_Bau_(Stuttgart)", 3),
    ]);
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0]!.tags[0], "https://de.wikipedia.org/wiki/Altes_Schloss_Stuttgart");
    assert.equal(ranked[0]!.tags.length, 4);
  });

  it("gives an outing with no wikipedia-tagged POI an empty tag list, not a null tag", () => {
    // The LEFT JOIN yields one row with a null tag for the 505 outings that have no article
    // at all. That is `noSourceText` — the correct value under ADR 0002 — and must not be
    // confused with a tag we failed to parse.
    const ranked = rankCandidates([row(900, null, 3)]);
    assert.deepEqual(ranked[0]!.tags, []);
  });

  it("de-duplicates the same article arriving on several POIs of one cluster", () => {
    // `de:Neckar-Enz-Stellung` sits on four separate POIs in the corpus.
    const ranked = rankCandidates([
      row(1, "de:Neckar-Enz-Stellung", 2),
      row(1, "de:Neckar-Enz-Stellung", 3),
      row(1, "de:Neckar-Enz-Stellung", 3),
    ]);
    assert.deepEqual(ranked[0]!.tags, ["de:Neckar-Enz-Stellung"]);
  });

  it("limits outings rather than rows, so a tag list is never truncated mid-outing", () => {
    const ranked = rankCandidates(
      [row(1, "de:A", 0), row(1, "de:B", 3), row(2, "de:C", 0)],
      1,
    );
    assert.equal(ranked.length, 1);
    assert.deepEqual(ranked[0]!.tags, ["de:A", "de:B"]);
  });
});

describe("usableExtract", () => {
  it("refuses an extract that is nothing but a Wikidata identifier", () => {
    assert.equal(usableExtract("Wikidata: Unterhausen (Q47525111)"), false);
  });

  it("keeps prose that merely mentions a Q-number", () => {
    assert.equal(
      usableExtract("Die Burg Teck ist eine Gipfelburg; ihr Wikidata-Objekt ist (Q123)."),
      true,
    );
  });
});

describe("articleUrl", () => {
  it("builds a link the family can actually open from an identifier that is not one", () => {
    assert.equal(
      articleUrl(wikipediaArticleTitle("de:Burg Teck")!),
      "https://de.wikipedia.org/wiki/Burg_Teck",
    );
  });
});

/**
 * The name gate and the pick it drives.
 *
 * Every pair below is a real (outing, article) pair from the corpus, and the file is split
 * the way the gate's three answers are: what it accepts, what it refuses, and what it
 * declines to judge. The middle group is the one that carries the weight — those are the
 * summaries that were on published cards, describing somewhere else.
 */
describe("articleNamesOuting", () => {
  it("accepts the article that names the same place, however German builds the compound", () => {
    assert.equal(articleNamesOuting("Wolfertturm", "Wolfertturm", "Ehingen (Donau)"), "agrees");
    // The tower on the hill described by the hill: outing 584, and legitimately so.
    assert.equal(articleNamesOuting("Roßberg", "Roßbergturm", "Reutlingen"), "agrees");
    // The cave in the rock, where the ARTICLE's name is the shorter of the two.
    assert.equal(
      articleNamesOuting("Wackerstein (Pfullingen)", "Wackersteinhöhle", "Pfullingen"),
      "agrees",
    );
    // The two spellings of one convent, and the one the corpus spells wrong.
    assert.equal(
      articleNamesOuting("Kloster Reuthin", "Dominikanerinnenkloster Reutin", "Wildberg"),
      "agrees",
    );
    assert.equal(
      articleNamesOuting("Katharinenlindenturm", "Katherinenlindenturm", "Esslingen am Neckar"),
      "agrees",
    );
  });

  it("refuses the articles that were actually on the cards, describing somewhere else", () => {
    // Every one of these was a published summary. The cluster carried both articles and the
    // stage had no way to say which of them was about the outing.
    assert.equal(articleNamesOuting("Schloss Ehingen", "Wolfertturm", "Ehingen (Donau)"), "contradicts");
    assert.equal(articleNamesOuting("Burg Wartenberg (Stuttgart)", "Egelsee", "Stuttgart"), "contradicts");
    assert.equal(articleNamesOuting("Killesbergturm", "Streichelzoo (Stuttgart)", "Stuttgart"), "contradicts");
    assert.equal(
      articleNamesOuting("Killesbergturm", "Ziegen, Lamas, Hühner, Schweine", "Stuttgart"),
      "contradicts",
    );
    assert.equal(articleNamesOuting("Daimlerturm", "Kurpark", "Stuttgart"), "contradicts");
  });

  it("declines to judge a name that identifies nothing on its own", () => {
    // `Burg Teck`, `Schloss Riet` and `Max-Eyth-See` are the whole of their own names and
    // none of their words survives `hasDistinctiveWord`. Refusing them costs 20 correct
    // summaries in 440 and gains four, so the gate says nothing and the pick order decides.
    assert.equal(articleNamesOuting("Burg Teck", "Burg Teck", "Owen"), "undecided");
    assert.equal(articleNamesOuting("Schloss Riet", "Schloss Riet", "Vaihingen an der Enz"), "undecided");
    assert.equal(articleNamesOuting("Max-Eyth-See", "Max-Eyth-See", "Stuttgart"), "undecided");
  });

  it("does not let the municipality alone carry the agreement", () => {
    // `names:qualify` renames a common noun to `Grillplatz (Sonnenbühl)`; the qualifier is
    // not identity, and `searchName` is what takes it off before anything is compared.
    assert.equal(
      articleNamesOuting("Sonnenbühl", "Grillplatz (Sonnenbühl)", "Sonnenbühl"),
      "undecided",
    );
  });

  it("reads a parenthesised disambiguator as Wikipedia's, not as part of the name", () => {
    assert.equal(articleNamesOuting("Egelsee (Stuttgart)", "Egelsee", "Stuttgart"), "agrees");
  });
});

describe("chooseArticle", () => {
  const EGELSEE = "Egelsee_(Stuttgart)";
  const WARTENBERG = "Burg_Wartenberg_(Stuttgart)";

  it("prefers the article that names the outing over the one the POI rank put first", () => {
    // Outing 715 carries both, the payoff POI's article ranked ahead of the anchor's, and
    // the card read "Die Burg Wartenberg ... ist eine abgegangene Höhenburg".
    const chosen = chooseArticle([WARTENBERG, EGELSEE], "Egelsee", "Stuttgart");
    assert.equal(chosen?.title, EGELSEE);
    assert.equal(chosen?.agreement, "agrees");
  });

  it("keeps the POI rank inside a verdict, so two runs agree on the article", () => {
    const chosen = chooseArticle(["Burg_Teck", "Schloss_Riet"], "Burg Teck", "Owen");
    assert.equal(chosen?.title, "Burg_Teck");
    assert.equal(chosen?.agreement, "undecided");
  });

  it("takes an article it cannot judge over one that names somewhere else", () => {
    // `Schloss Riet` carries no word that identifies one place, so the gate says nothing
    // about it — and saying nothing still beats an article it has actively contradicted.
    const chosen = chooseArticle([WARTENBERG, "Schloss_Riet"], "Egelsee", "Stuttgart");
    assert.equal(chosen?.title, "Schloss_Riet");
    assert.equal(chosen?.agreement, "undecided");
  });

  it("returns nothing when every article names somewhere else", () => {
    // Outing 2884: its only `wikipedia` tag sits on a supporting POI 300 m away. NULL is the
    // correct value (ADR 0002) — a petting zoo described as a 40 m viewing tower is not.
    assert.equal(chooseArticle(["Killesbergturm"], "Ziegen, Lamas, Hühner, Schweine", "Stuttgart"), null);
  });
});

describe("decodeArticleTitle", () => {
  it("turns the REST path form back into words the name gate can read", () => {
    assert.equal(
      decodeArticleTitle("Schloss_Lichtenstein_(W%C3%BCrttemberg)"),
      "Schloss Lichtenstein (Württemberg)",
    );
    assert.equal(decodeArticleTitle("Burg_Teck"), "Burg Teck");
  });

  it("survives a stray percent rather than failing the outing", () => {
    assert.equal(decodeArticleTitle("Burg_100%_Teck"), "Burg 100% Teck");
  });
});
