import { test } from "node:test";
import assert from "node:assert/strict";
import {
  articleNamesPlace,
  articlePhotoTitles,
  describesASettlement,
  parseArticle,
} from "./stages/wikipedia-geo.ts";
import { identifyingWords } from "./stages/photos.ts";
import { normalizeName } from "../lib/geo.ts";

/**
 * The name gate, which is the whole value of the stage.
 *
 * Wikipedia's geosearch answers "what is written about near here", and near here there is
 * always the village, the valley, the river and the Landkreis. Accepting one of those writes
 * a paragraph about somewhere else onto the family's card, with a citation, which is worse
 * than the blank it replaced. So the accept cases below are few and specific and the refusals
 * are the point.
 */

const PFULLINGEN = { municipality: "Pfullingen", district: "Reutlingen" };

test("the case this stage was built for: a compound name and its root", () => {
  // Outing 1939 at 48.4322396, 9.2181883 and the article eleven metres away. The article
  // names the rock, the outing names the cave in the rock — so the article's name is a
  // PREFIX of ours, which is the direction photos.ts deliberately does not accept.
  assert.ok(articleNamesPlace("Wackerstein (Pfullingen)", "Wackersteinhöhle", PFULLINGEN));
});

test("an exact name matches in the ordinary direction too", () => {
  assert.ok(articleNamesPlace("Uracher Wasserfall", "Uracher Wasserfall", {}));
  assert.ok(articleNamesPlace("Burg Hohenneuffen", "Burg Hohenneuffen", {}));
  // The article may be more specific than we are, which is the photos.ts direction.
  assert.ok(articleNamesPlace("Bärenhöhle (Sonnenbühl)", "Bärenhöhle", {}));
});

test("the village article is refused for a place inside the village", () => {
  // The failure that makes a proximity feature worse than useless: 300 m from the cave there
  // is an article about the town, and the town's name is in half the outing names around it.
  assert.equal(articleNamesPlace("Pfullingen", "Wackersteinhöhle", PFULLINGEN), false);
  assert.equal(articleNamesPlace("Pfullingen", "Schloss Pfullingen", PFULLINGEN), false);
  assert.equal(articleNamesPlace("Reutlingen", "Spielplatz Reutlingen", PFULLINGEN), false);
});

test("an unrelated neighbour is refused", () => {
  assert.equal(articleNamesPlace("Echazquelle", "Wackersteinhöhle", PFULLINGEN), false);
  assert.equal(articleNamesPlace("Schönbergturm", "Wackersteinhöhle", PFULLINGEN), false);
});

test("a bare type-noun identifies nothing and is refused", () => {
  // Geosearch only returns geotagged articles so these are unlikely, but the rule that stops
  // them is the same one that stops "Mühle" being accepted for every Hutzelmühle in range.
  assert.equal(articleNamesPlace("Höhle", "Wackersteinhöhle", {}), false);
  assert.equal(articleNamesPlace("Mühle", "Hutzelmühle", {}), false);
  assert.equal(articleNamesPlace("Denkmal", "Denkmalplatz", {}), false);
});

test("a list article is never about one place", () => {
  assert.equal(
    articleNamesPlace("Liste der Naturdenkmale in Pfullingen", "Wackersteinhöhle", PFULLINGEN),
    false,
  );
});

test("umlauts and punctuation do not decide the answer", () => {
  assert.ok(articleNamesPlace("Bärenhöhle", "Baerenhoehle", {}));
  assert.ok(articleNamesPlace("Kalktuff-Lehrpfad (Wiesaztal)", "Kalktuff Lehrpfad", {}));
});

test("with no geocode, the settlement strip does nothing and gate two has to catch it", () => {
  // Honest about the limitation rather than pretending the name gate is complete: before
  // `geocode` has run there is no municipality to remove, so the village article passes here
  // and is refused later by what its own first sentence says it is about.
  assert.ok(articleNamesPlace("Pfullingen", "Schloss Pfullingen", {}));
});

/**
 * Which pictures on an accepted article are allowed onto the card.
 *
 * The rule is one exemption wide: the lead image, and only when the article actually has
 * one. The first live run exempted position zero unconditionally, and position zero is the
 * alphabetically first file on the page whenever the lead is missing or lives on
 * de.wikipedia instead of Commons — so the exemption was handing a free pass to whatever
 * file happened to sort first.
 */

const article = (files: string[], hasLead: boolean) => ({
  title: "Burg Hohenneuffen",
  files,
  hasLead,
});

test("the lead image needs no name of its own", () => {
  const { titles } = articlePhotoTitles(
    article(["File:Naturdenkmal Wackerstein.jpg"], true),
  );
  assert.deepEqual(titles, ["File:Naturdenkmal Wackerstein.jpg"]);
});

test("with no lead, the first file has to earn its place like the rest", () => {
  // "Alte Mauer.jpg" sorts first out of prop=images and says nothing about the Burg. Under
  // the old rule it went onto the card as the outing's photograph.
  const { titles, rejectedByName } = articlePhotoTitles(
    article(["File:Alte Mauer.jpg", "File:Burg Hohenneuffen Innenhof.jpg"], false),
  );
  assert.deepEqual(titles, ["File:Burg Hohenneuffen Innenhof.jpg"]);
  assert.equal(rejectedByName, 1);
});

test("later files on the page still have to name the subject", () => {
  const { titles, rejectedByName } = articlePhotoTitles(
    article(
      ["File:Lead.jpg", "File:Nebelloch.jpg", "File:Burg Hohenneuffen Tor.jpg"],
      true,
    ),
  );
  assert.deepEqual(titles, ["File:Lead.jpg", "File:Burg Hohenneuffen Tor.jpg"]);
  assert.equal(rejectedByName, 1);
});

test("a coat of arms is not a photograph, lead or not", () => {
  assert.deepEqual(articlePhotoTitles(article(["File:Wappen Neuffen.svg"], true)).titles, []);
  assert.deepEqual(
    articlePhotoTitles(article(["File:Karte Landkreis Esslingen.png"], false)).titles,
    [],
  );
});

/**
 * The three words that were silently dead.
 *
 * `\bmap\b`, `\blogo\b` and `\bflag\b` reached the file as literal backspace characters —
 * a `[BS]` where the two characters of the escape should have been — because the script that
 * wrote the line passed it through a shell that ate the backslash. The regular expression
 * still compiled, still looked exactly right in an editor, and still rejected coats of arms
 * and elevation profiles; it simply never again rejected a map. Run 85 put the Baden-
 * Wuerttemberg relief locator map on thirty-four cards as their photograph. These cases are
 * here so the alternatives are asserted rather than merely read.
 */

test("a locator map is never a photograph of the place", () => {
  const page = (f: string) => ({ title: "Burg Steinhilben", files: [f], hasLead: false });
  assert.deepEqual(articlePhotoTitles(page("File:Baden-Wuerttemberg relief location map.jpg")).titles, []);
  assert.deepEqual(articlePhotoTitles(page("File:Commons-logo.svg")).titles, []);
  assert.deepEqual(articlePhotoTitles(page("File:Flag of Germany.svg")).titles, []);
  assert.deepEqual(articlePhotoTitles(page("File:Flagge Baden-Wuerttemberg.png")).titles, []);
});

test("and the word gate does not swallow ordinary German words", () => {
  // The alternatives are word-bounded for a reason: "Mappe", "Flaggenturm" and "Logostein"
  // are not cartography, and a filter that ate them would be quietly throwing away real
  // photographs the same way the broken one quietly kept maps.
  const page = (f: string) => ({ title: "Burg Steinhilben", files: [f], hasLead: true });
  assert.deepEqual(articlePhotoTitles(page("File:Burg Steinhilben Mappe 1904.jpg")).titles,
    ["File:Burg Steinhilben Mappe 1904.jpg"]);
});

/**
 * The second gate: what the article's own first sentence says it is about.
 *
 * The name gate cannot help here. "Hallenbad Rommelshausen" is inside Rommelshausen and
 * "Minigolfplatz Gamerschwang" is inside Gamerschwang, so the village article passes on its
 * name every time — and both of those really did end up on the card, describing a village
 * instead of a swimming pool. What decides it is whether the settlement noun is what the
 * subject IS or merely where it STANDS, and in German that is the preposition: a castle
 * article names two villages in its first line and puts "im" or "beim" in front of each.
 */

test("a village article says it is a village, however it phrases the date", () => {
  assert.ok(describesASettlement("Gamerschwang ist ein Teilort der Großen Kreisstadt Ehingen (Donau)."));
  assert.ok(describesASettlement(
    "Rommelshausen ist seit dem 20. September 1975 ein Teilort der Gemeinde Kernen im Remstal.",
  ));
  assert.ok(describesASettlement("Pfullingen ist eine Stadt im Landkreis Reutlingen."));
  assert.ok(describesASettlement("Vaihingen ist ein großer äußerer Stadtbezirk von Stuttgart."));
});

test("a river or a range is not somewhere you take a three-year-old either", () => {
  assert.ok(describesASettlement("Die Erms ist ein 32 km langer Fluss auf der Schwäbischen Alb."));
  assert.ok(describesASettlement("Die Schwäbische Alb ist ein Mittelgebirge in Baden-Württemberg."));
});

test("a castle that merely STANDS in a village is kept", () => {
  // The sentence names an Ortsteil and a Gemeinde four words in, and it is exactly the
  // article we came for. The preposition is the whole difference.
  assert.equal(
    describesASettlement(
      "Die Burg Wildenau ist eine abgegangene Niederungsburg im Ortsteil Rübgarten der Gemeinde Pliezhausen im Landkreis Reutlingen.",
    ),
    false,
  );
  assert.equal(
    describesASettlement(
      "Die Burg Hohenhundersingen ist die Ruine einer Felsenburg auf einem Felsen über dem Lautertal beim Stadtteil Hundersingen.",
    ),
    false,
  );
  assert.equal(
    describesASettlement("Die Schwälblesklinge ist ein kleines Kerbtal im Stuttgarter Stadtteil Kaltental."),
    false,
  );
  assert.equal(describesASettlement("Der Uracher Wasserfall ist ein Wasserfall bei Bad Urach."), false);
});

/**
 * Parsing one article response, which is the half of this stage a repair has to replay.
 *
 * `wikipedia:repair` audits what the stage stored by running THIS function over the cached
 * bodies the stage itself received. An audit that rebuilds the file list by hand instead gets
 * a different answer, and one already did: it took the lead image straight off the end of
 * `original.source` without dropping the query string, so `files[0]` was a title with
 * `?utm_source=...` glued to it, matched nothing, and 31 genuine editor-chosen lead images
 * were reported as wrong photographs. That is the same class of mistake as the backspace
 * bytes in `NOT_A_PHOTOGRAPH` — a copy of a rule drifting from the rule.
 */

const body = (page: Record<string, unknown>): string =>
  JSON.stringify({ query: { pages: [{ pageid: 1, title: "Burg Graneck", ...page }] } });

test("the lead image survives the tracking parameters Wikipedia appends", () => {
  const article = parseArticle(
    body({
      original: {
        source:
          "https://upload.wikimedia.org/wikipedia/commons/3/3a/B%C3%BCrgerhaus_Entringen.jpg" +
          "?utm_source=de.wikipedia.org&utm_campaign=api&utm_content=original",
      },
      images: [{ title: "Datei:Baden-Wuerttemberg relief location map.jpg" }],
    }),
    1,
  );
  assert.equal(article?.files[0], "File:Bürgerhaus Entringen.jpg", "no query string in the title");
  assert.equal(article?.hasLead, true);
  // And therefore the lead keeps its exemption from the name gate, which is the whole point.
  assert.deepEqual(articlePhotoTitles(article!).titles, ["File:Bürgerhaus Entringen.jpg"]);
});

test("an article with no lead image has nothing exempt in position zero", () => {
  const article = parseArticle(
    body({ images: [{ title: "Datei:Baden-Wuerttemberg relief location map.jpg" }] }),
    1,
  );
  assert.equal(article?.hasLead, false);
  // The locator map is first only because it is first alphabetically, and it is refused by
  // NOT_A_PHOTOGRAPH regardless — this is the pair of holes that put it onto 33 cards.
  assert.deepEqual(articlePhotoTitles(article!).titles, []);
});

test("German Datei: titles are normalised so Commons will answer for them", () => {
  const article = parseArticle(body({ images: [{ title: "Datei:Burg Graneck 01.jpg" }] }), 1);
  assert.deepEqual(article?.files, ["File:Burg Graneck 01.jpg"]);
});

/**
 * The pair of conditions `summaries:repair` deletes on.
 *
 * `describesASettlement` is an ADMISSION gate: a wrong yes there skips one outing, a wrong yes
 * in a repair destroys a correct description. On its own it catches ten stored summaries and
 * two of them are right, so the repair also requires that the outing's own name is absent from
 * the opening. These pin both halves against the real sentences.
 */

test("a village declaration on a tower is caught by the settlement gate", () => {
  for (const head of [
    "Pliezhausen ist eine Gemeinde in Baden-Württemberg, die zur Region Neckar-Alb gehört.",
    "Münsingen ist eine Stadt im Landkreis Reutlingen in Baden-Württemberg.",
    "Bittelbronn ist ein Stadtteil von Haigerloch im Zollernalbkreis.",
    "Weilimdorf ist ein Stadtbezirk im Nordwesten von Stuttgart.",
    "Rommelshausen ist seit dem 20. September 1975 ein Teilort der Gemeinde Kernen im Remstal.",
  ]) {
    assert.ok(describesASettlement(head), head.slice(0, 40));
  }
});

test("the settlement gate also fires on summaries that are correct, which is why it is not enough", () => {
  // Both of these are the outing's OWN description and merely mention the town they stand in.
  // Deleting on the gate alone would have destroyed them.
  assert.ok(
    describesASettlement("Das Schloss Leonberg war Teil der Befestigung der Stadt Leonberg in Baden-Württemberg."),
  );
  // Note WHERE the trigger is: the opening sentence is about the castle and it is the SECOND
  // sentence, still inside the 300-character head, that declares the village. That is exactly
  // why the second condition looks only at the opening — the subject of a summary is what it
  // starts with, not everything it goes on to mention.
  assert.ok(
    describesASettlement(
      "Das Schloss Granheim liegt am nördlichen Ortsende von Granheim in Richtung Frankenhofen. " +
        "Granheim ist ein Ortsteil der Stadt Ehingen im Alb-Donau-Kreis in Baden-Württemberg.",
    ),
  );
});

test("a summary that opens by naming the outing is the outing's own", () => {
  // The second condition, as the repair applies it: every identifying word of the name present
  // in the opening means keep, however settlement-shaped the sentence reads.
  const opensWithTheName = (summary: string, name: string): boolean => {
    const words = identifyingWords(name);
    const opening = normalizeName(summary.slice(0, 160));
    return words.length > 0 && words.every((w) => opening.includes(w));
  };
  assert.ok(opensWithTheName("Das Schloss Leonberg war Teil der Befestigung der Stadt Leonberg.", "Schloss Leonberg"));
  assert.ok(
    opensWithTheName(
      "Das Schloss Granheim liegt am nördlichen Ortsende von Granheim in Richtung Frankenhofen. " +
        "Granheim ist ein Ortsteil der Stadt Ehingen im Alb-Donau-Kreis in Baden-Württemberg.",
      "Schloss Granheim",
    ),
  );
  // And the eight that go: the tower is nowhere in a sentence about the municipality.
  assert.ok(!opensWithTheName("Pliezhausen ist eine Gemeinde in Baden-Württemberg.", "Zwei-Eichen-Turm"));
  assert.ok(!opensWithTheName("Heroldstatt ist eine Gemeinde im Alb-Donau-Kreis.", "Heroldstatt-Turm"));
  assert.ok(!opensWithTheName("Bittelbronn ist ein Stadtteil von Haigerloch.", "Wasserturm Bittelbronn"));
  assert.ok(!opensWithTheName("Weilimdorf ist ein Stadtbezirk im Nordwesten von Stuttgart.", "Lindenbachsee"));
});

test("a different PLACE is not a settlement, so this repair leaves it alone", () => {
  // Outing 625 `Sternbergturm` carries the Burg Gomadingen article. That is the failure the
  // NAME gate exists to catch, not this one, and reaching it would need a rule invented for a
  // single row — which would also destroy correct summaries whose subject is spelled
  // differently, like `Ruine Limburg (Schwäbische Alb)` against "Die Limburg ist eine ...".
  assert.ok(
    !describesASettlement("Die Burg Gomadingen ist eine abgegangene Höhenburg auf dem Burgfelsen in der Gemeinde Gomadingen."),
  );
  assert.ok(
    !describesASettlement("Die Limburg ist eine abgegangene Höhenburg bei der Stadt Weilheim an der Teck."),
  );
});
