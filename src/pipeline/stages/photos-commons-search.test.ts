import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fileIsPlacedHere,
  fileTitleCarriesName,
  IS_A_PHOTO_FILE,
  requeueOnce,
} from "./photos-commons-search.ts";
import { titleNamesPlace } from "./photos.ts";

/**
 * The free half of the search channel's gate, pinned against real files.
 *
 * Every case below is a Commons file that a real `list=search` on a real outing's name
 * actually returned, which is the only reason to trust the list: a search engine ranks by
 * words, and the refusals here are the ones it ranked highly for a place hundreds of
 * kilometres away.
 */

test("a file that carries a distinctive word of the outing's name is let through to the judge", () => {
  for (const [file, outing] of [
    // The worked example. `titleNamesPlace` refuses all nine of these — see below.
    ["File:Sagenweg Pfullingen schlafender Graf.jpg", "Pfullinger Sagenweg"],
    ["File:Sagenweg Pfullingen Pelzmichel 2.jpg", "Pfullinger Sagenweg"],
    // The homonym trap. It is deliberately NOT stopped here: no filename rule can tell one
    // Burg Mühlhausen from another, so it is passed on to the coordinate veto and the judge.
    ["File:Burg Mühlhausen, Burgruine.jpg", "Burg Mühlhausen"],
  ] as const) {
    assert.ok(fileTitleCarriesName(file, outing), `${outing} <- ${file}`);
  }
});

test("the files the naive municipality gate accepted for the wrong subject are refused for free", () => {
  for (const [file, outing] of [
    // A mill in Wildberg, offered for a convent in Wildberg: same municipality, same search
    // hit, and nothing of the outing's own name in it.
    ["File:Wildberg klostermuehle.jpg", "Dominikanerinnenkloster Reutin"],
    // A book scan, offered for a castle, because both mention Tübingen.
    ["File:Die Matrikeln der Universität Tübingen.jpg", "Burg Hirschau"],
  ] as const) {
    assert.ok(!fileTitleCarriesName(file, outing), `${outing} <- ${file}`);
  }
});

test("a correctly named file that is not a photograph is refused for free", () => {
  // All three came back from a real search for a real outing in this corpus. Each is
  // genuinely about the noun in the outing's name and none is a picture of anywhere; an
  // audio file in a gallery shows the family a broken image.
  for (const title of [
    "File:De-Römerstraße.ogg",
    "File:Sandburrs (IA sandburnshenry00lewirich).pdf",
    "File:Digitales Orthofoto von Hohenburg (Bayerische Vermessungsverwaltung).tif",
  ]) {
    assert.ok(!IS_A_PHOTO_FILE.test(title), title);
  }
  assert.ok(IS_A_PHOTO_FILE.test("File:Sagenweg Pfullingen schlafender Graf.jpg"));
  assert.ok(IS_A_PHOTO_FILE.test("File:Burg Genkingen img7343 01.JPG"));
});

test("a name with nothing distinctive in it can never carry, whatever the file is called", () => {
  // "Burg" and "Teck" are both under the six-character bar, so there is no word in this name
  // that could mean one place; the outing is skipped before a request is made in any case.
  assert.ok(!fileTitleCarriesName("File:Burg Teck 01.jpg", "Burg Teck"));
  // A generic head noun on its own identifies a category, not a place.
  assert.ok(!fileTitleCarriesName("File:Spielplatz.jpg", "Spielplatz"));
});

/**
 * The pre-filter that removed 137 of the 140 candidates the judge was refusing anyway.
 *
 * Every file below is one a real search actually returned for a real outing in this corpus,
 * and every rejection is a picture of the right NOUN somewhere else entirely — which is the
 * whole failure mode of the zero-image half of the deck, where the names are common nouns.
 */
test("a file whose own words place it in our municipality reaches the judge", () => {
  const cases = [
    // Municipality in the filename.
    [
      {
        title: "File:Spielplatz Talstraße und Pumpstation Tübingen-Weilheim 01.jpg",
        description: "Spielplatz Talstraße und Pumpstation Tübingen-Weilheim",
        categories: ["Pumpstation (Weilheim)"],
      },
      "Tübingen",
      "Landkreis Tübingen",
    ],
    // Municipality only in the uploader's caption.
    [
      {
        title: "File:Schnaiter Schloss.jpg",
        description: 'Die "3 Schlösser der Herren von Gaisberg" in Weinstadt Schnait.',
        categories: ["Altes Schloss (Schnait)"],
      },
      "Weinstadt",
      "Rems-Murr-Kreis",
    ],
    // ANY word, not every word: "Esslingen am Neckar" against a caption that says only
    // "bei Esslingen". An all-or-nothing rule would lose this photograph.
    [
      {
        title: "File:Landappbw 274834 1822 Sirnauer Hof Esslingen.jpg",
        description: "Sirnauer Hof bei Esslingen, 1241 als Dominikanerinnenkloster angelegt",
        categories: ["Sirnauer Hof (Esslingen-Sirnau)"],
      },
      "Esslingen am Neckar",
      "Landkreis Esslingen",
    ],
  ] as const;
  for (const [file, muni, district] of cases) {
    assert.ok(fileIsPlacedHere(file, muni, district), `${muni} <- ${file.title}`);
  }
});

test("the right noun in the wrong place never reaches the judge", () => {
  const cases = [
    [
      {
        title: "File:Keltengrab Tübingen-Kilchberg 05.jpg",
        description: "Keltengrab Tübingen-Kilchberg",
        categories: ["Grabhügel von Kilchberg"],
      },
      "Sindelfingen",
      "Landkreis Böblingen",
    ],
    [
      {
        title: "File:Römerstrasse 17 in Winterthur.jpg",
        description: "AXA-Bürogebäude Römerstrasse 17 in Winterthur",
        categories: ["Office buildings in Winterthur", "Römerstrasse (Winterthur)"],
      },
      "Friolzheim",
      "Enzkreis",
    ],
    [
      {
        title: "File:Wildschweingehege Willared 2023 00.jpg",
        description: "Wildschweingehege Willared (Wildschweingehege bei Breitenau (Hardheim))",
        categories: ["Wildschweingehege Willared"],
      },
      "Eningen unter Achalm",
      "Landkreis Reutlingen",
    ],
  ] as const;
  for (const [file, muni, district] of cases) {
    assert.ok(!fileIsPlacedHere(file, muni, district), `${muni} <- ${file.title}`);
  }
});

test("a three-letter municipality still places its own photographs, district or no district", () => {
  // The short-name fallback has to be computed per source. Asked together with
  // "Alb-Donau-Kreis", "Ulm" is dropped for being under the length bar because the DISTRICT
  // supplied a long word — and the outing is then placed by "Donau", a river, instead.
  const ulm = {
    title: "File:Ulmer Muenster 01.jpg",
    description: "Das Muenster in Ulm",
    categories: ["Ulm"],
  };
  assert.ok(fileIsPlacedHere(ulm, "Ulm", "Alb-Donau-Kreis"));
  assert.ok(fileIsPlacedHere(ulm, "Ulm", null));
});

test("a German connective in a municipality name places nothing", () => {
  // The match is a SUBSTRING match, so "unter" would place every caption containing
  // "unterhalb" — and Eningen unter Achalm is this project's own home municipality.
  assert.ok(
    !fileIsPlacedHere(
      {
        title: "File:Wildschweingehege Willared 2023 00.jpg",
        description: "Wildschweingehege unterhalb von Willared bei Hardheim",
        categories: ["Wildschweingehege Willared"],
      },
      "Eningen unter Achalm",
      "Landkreis Reutlingen",
    ),
  );
});

test("the administrative scaffolding in a district name places nothing", () => {
  // Commons categorises by district, in the outing table's own wording, so "Landkreis" and
  // "Kreis" appear on both sides of the match and place every district in Germany in every
  // other. The categories below are this file's real ones, read off Commons.
  const tower = {
    title: "File:Dachensteinturm.jpg",
    description: null,
    categories: [
      "Buildings in Hohenstein (Württemberg)",
      "Observation towers in Landkreis Reutlingen",
      "Observation towers of Schwäbische Alb",
    ],
  };
  // It IS in Landkreis Reutlingen, and that is the only word the two districts share.
  assert.ok(!fileIsPlacedHere(tower, "Asperg", "Landkreis Ludwigsburg"));
  // "Kreis" alone is the other half of the set, and the form half the districts here use.
  assert.ok(!fileIsPlacedHere(tower, "Weinstadt", "Rems-Murr-Kreis"));
  // The district it really is in still places it, so the filter has not simply blinded us.
  assert.ok(fileIsPlacedHere(tower, "Hohenstein", "Landkreis Reutlingen"));
});

/**
 * Why this gate exists at all rather than reusing the geosearch one.
 *
 * `titleNamesPlace` demands EVERY identifying word, which is right for a hit whose only link
 * to the place is a coordinate and wrong for a hit whose link is that Commons' own index says
 * this file mentions the place. German inflects the settlement into an adjective and the
 * uploader does not: the outing is "Pfullinger Sagenweg" and no file says "Pfullinger". If a
 * future change routes this stage through `titleNamesPlace`, it silently loses the case the
 * channel was built for, so the difference is asserted rather than described.
 */
test("the strict geosearch gate would refuse the worked example, which is why it is not used", () => {
  assert.ok(!titleNamesPlace("File:Sagenweg Pfullingen schlafender Graf.jpg", "Pfullinger Sagenweg"));
});

/**
 * The two files the "let the judge see the unplaced ones too" experiment turned on.
 *
 * Both are real Commons files that a real `list=search` returned for a real outing in this
 * corpus, and both are refused for free today. Pinned here because the experiment that
 * removed the gate accepted them BOTH — and one of them is a photograph taken in Austria.
 * The measurement is on `fileIsPlacedHere`; these two rows are what it comes down to.
 */
test("the gate refuses the Austrian Fensterstollen, which is the pick the judge got wrong", () => {
  // `Walgauwerk` and `Lünerseewerk II` are power stations in Vorarlberg. Nothing in the
  // file's own words says Veringenstadt or Sigmaringen — and the model asked to judge it
  // without this gate answered "gleich" on the invented ground that "Bürs ist ein Ortsteil
  // von Veringenstadt". Code refuses it for nothing.
  assert.ok(
    !fileIsPlacedHere(
      {
        title: "File:Statue am Fensterstollen Bürs.jpg",
        description: "Statue am Fensterstollen in Bürs",
        categories: ["Bürs", "Lünerseewerk II", "Reliefs of women", "Walgauwerk"],
      },
      "Veringenstadt",
      "Landkreis Sigmaringen",
    ),
  );
});

test("the gate refuses the Barfußpfad in the wrong Ortsteil, the judge's second invention", () => {
  // Tieringen is part of Meßstetten, sixty kilometres from Tübingen. Asked to judge this file
  // with the gate removed, the model answered "gleich" because "Tieringen ist ein Ortsteil von
  // Tübingen" — the same fabricated containment claim as the Bürs case above, on a different
  // pair of places. Two of the three files that experiment accepted failed this way.
  assert.ok(
    !fileIsPlacedHere(
      {
        title: "File:Tieringen Barfußpfad 03.jpg",
        description: "Barfußpfad in Tieringen",
        categories: ["Tieringen", "Barefoot paths in Germany"],
      },
      "Tübingen",
      "Landkreis Tübingen",
    ),
  );
});

test("the gate also refuses a correct photograph filed under an Ortsteil, and that is its known cost", () => {
  // The other half of the same measurement, kept honest: this file really is that outing's
  // own Goldloch, and the gate cannot see it because Commons files it under the village
  // rather than the municipality. About one photograph across the whole corpus. Asserted so
  // that anyone adding a VERIFIED Ortsteil list has the case to test against — and so that
  // the day it starts passing, somebody has to have meant it.
  assert.ok(
    !fileIsPlacedHere(
      {
        title: "File:Goldloch Schlattstall.jpg",
        description: "Das Schlattstaller Goldloch im Lenninger Tal",
        categories: [
          "Karst springs in Baden-Württemberg",
          "Naturschutzgebiet Oberes Lenninger Tal mit Seitentälern",
          "Schlattstall",
          "Schwarze Lauter",
        ],
      },
      "Lenningen",
      "Landkreis Esslingen",
    ),
  );
});

/**
 * The retry queue, whose two properties are invisible from outside a run.
 *
 * A run asks Commons twice per outing for a thousand outings and it answers some of that
 * with a 429; before this, such an outing was counted `failed` and never looked at again.
 * Measured after run 166: 15 of the 163 outings whose search found a plausible file lost
 * their whole shortlist that way.
 */
test("a throttled outing goes to the BACK of the queue, exactly once", () => {
  const a = { id: 1 };
  const b = { id: 2 };
  const queue = [b];
  const retried = new Set<number>();

  // Appended, never unshifted: a retry at the front is another request to the host that has
  // just refused one, and the row already waiting must not be pushed behind it.
  assert.equal(requeueOnce(queue, retried, a), "requeued");
  assert.deepEqual(queue, [b, a]);

  // And once only, so a Commons that is down drains the queue rather than looping on it.
  assert.equal(requeueOnce(queue, retried, a), "failed");
  assert.deepEqual(queue, [b, a]);

  // The ledger is per outing, so one throttled row does not spend another row's second turn.
  assert.equal(requeueOnce(queue, retried, b), "requeued");
  assert.deepEqual(queue, [b, a, b]);
});
