import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  bySubject,
  candidatesFor,
  distanceKm,
  IS_A_PHOTO_FILE,
  looksHistorical,
  NOT_A_VIEW,
  subjectRank,
} from "./photos-hosts.ts";

/**
 * Every case here is a file Commons actually offered during the dry runs. The rules are cheap to
 * re-break — dropping PNG back into the extension filter or losing the coordinate preference
 * both look like tidying and both put a wrong village on a card.
 */

describe("photos:hosts — what is not a photograph of the place", () => {
  it("refuses the symbols a municipality publishes about itself", () => {
    for (const t of [
      "File:Wappen Aidlingen.svg",
      "File:Coat of arms of Beuren.png",
      "File:Logo Stadt Winnenden.jpg",
      "File:Karte Gemeinde Lenningen.png",
      "File:Lageplan Rathaus.jpg",
      "File:Flagge Baden-Wuerttemberg.svg",
    ]) {
      assert.equal(NOT_A_VIEW.test(t), true, t);
    }
  });

  it("cannot catch a locator map that says nothing about being one", () => {
    // The whole reason PNG had to go: this is a Lencer locator map and no word in it says so.
    assert.equal(NOT_A_VIEW.test("File:Wiernsheim im Enzkreis.png"), false);
    assert.equal(IS_A_PHOTO_FILE.test("File:Wiernsheim im Enzkreis.png"), false);
  });

  it("does not refuse an ordinary village view", () => {
    for (const t of [
      "File:Beuren mit Burg Hohenneuffen.jpg",
      "File:Blick auf Hettingen.jpg",
      "File:Marktplatz in Wiernsheim - panoramio.jpg",
    ]) {
      assert.equal(NOT_A_VIEW.test(t), false, t);
    }
  });

  it("accepts only JPEG and WebP — PNG on Commons is usually a map or a drawing", () => {
    assert.equal(IS_A_PHOTO_FILE.test("File:Dornstadt.jpeg"), true);
    assert.equal(IS_A_PHOTO_FILE.test("File:Jungingen.JPG"), true);
    assert.equal(IS_A_PHOTO_FILE.test("File:Sindelfingen.webp"), true);
    // The two duds the other rules could not catch.
    assert.equal(IS_A_PHOTO_FILE.test("File:Wiernsheim im Enzkreis.png"), false);
    assert.equal(IS_A_PHOTO_FILE.test("File:Ehningen, Andreas Kieser.png"), false);
    assert.equal(IS_A_PHOTO_FILE.test("File:Wappen.svg"), false);
  });

  it("reads a pre-1950 year in the title as history, not as the village today", () => {
    assert.equal(looksHistorical("File:Winnenden 1898.jpg"), true);
    assert.equal(looksHistorical("File:Ehningen 1685 Kieser.jpg"), true);
    // A recent year is not a refusal, and neither is a number outside the year range: the
    // 1288 below is a modern photograph of Schelklingen and is stored, correctly.
    assert.equal(looksHistorical("File:Schelklingen 1288.jpg"), false);
    assert.equal(looksHistorical("File:Sulz am Neckar 2019.jpg"), false);
    assert.equal(looksHistorical("File:Ansichten von Heimsheim 04.jpg"), false);
    assert.equal(looksHistorical("File:13.05.03 Weissach VT410.jpg"), false);
  });
});

describe("photos:hosts — the homonym veto", () => {
  const beuren = { lat: 48.5648, lon: 9.3931 };

  it("measures the distance that separates the two Beurens", () => {
    // Beuren in Opfenbach, Bavaria. The file that passed every name gate in the repo.
    const opfenbach = { lat: 47.6, lon: 9.87 };
    assert.ok(distanceKm(beuren.lat, beuren.lon, opfenbach.lat, opfenbach.lon) > 100);
  });

  it("leaves a photograph taken from the ridge above the village inside the limit", () => {
    // Burg Hohenneuffen, where the view of Beuren is taken from.
    assert.ok(distanceKm(beuren.lat, beuren.lon, 48.5544, 9.3853) < 25);
  });

  it("is symmetric and zero at the same point", () => {
    assert.equal(Math.round(distanceKm(beuren.lat, beuren.lon, beuren.lat, beuren.lon)), 0);
    assert.equal(
      Math.round(distanceKm(48.5, 9.3, 48.6, 9.4)),
      Math.round(distanceKm(48.6, 9.4, 48.5, 9.3)),
    );
  });
});

describe("photos:hosts — subject ranking", () => {
  it("puts a view first and municipal infrastructure last", () => {
    assert.equal(subjectRank("File:Blick über Sindelfingen 01.jpg"), 0);
    assert.equal(subjectRank("File:Westerheim Dorfmitte.jpg"), 0);
    assert.equal(subjectRank("File:St Maurice church in Langenenslingen.jpg"), 1);
    assert.equal(subjectRank("File:Kläranlage Neckarwestheim Mai 2013.jpg"), 2);
    assert.equal(subjectRank("File:Ladestation in Zwiefalten.jpg"), 2);
    assert.equal(subjectRank("File:Weissach Gedenktafel.jpg"), 2);
  });

  it("reorders without dropping anything — a demotion is not a refusal", () => {
    const given = [
      "File:Ladestation in Zwiefalten.jpg",
      "File:Zwiefalten, Baden-Württemberg.jpg",
      "File:Blick auf Zwiefalten.jpg",
    ];
    const ranked = bySubject(given);
    assert.equal(ranked.length, given.length);
    assert.deepEqual([...ranked].sort(), [...given].sort());
    assert.equal(ranked[0], "File:Blick auf Zwiefalten.jpg");
    assert.equal(ranked[2], "File:Ladestation in Zwiefalten.jpg");
  });

  it("keeps Commons search rank inside a rank group", () => {
    const given = ["File:Aichtal-Aich Kirchweg 01.jpg", "File:Dornstadt.jpeg"];
    assert.deepEqual(bySubject(given), given);
  });
});

describe("photos:hosts — the subject gate reads the title without the place name", () => {
  it("does not refuse Neckartenzlingen for containing the letters of Karte", () => {
    // The deadlock: titleNamesPlace REQUIRES the town name in the title, and NOT_A_VIEW matched
    // `karte` inside `Ne-ckarte-nzlingen`, so every file that could pass one gate had to fail
    // the other. Our own docs recorded it as "Commons has nothing named them".
    assert.deepEqual(
      candidatesFor(
        ["File:Blick auf Neckartenzlingen.jpg", "File:Neckartenzlingen Rathaus.jpg"],
        "Neckartenzlingen",
      ),
      ["File:Blick auf Neckartenzlingen.jpg", "File:Neckartenzlingen Rathaus.jpg"],
    );
  });

  it("still refuses a map or a crest, because those words are never the place name", () => {
    assert.deepEqual(candidatesFor(["File:Karte Gemeinde Lenningen.jpg"], "Lenningen"), []);
    assert.deepEqual(candidatesFor(["File:Wappen Aidlingen.jpg"], "Aidlingen"), []);
    assert.deepEqual(candidatesFor(["File:Lageplan Beuren.jpg"], "Beuren"), []);
  });
});

describe("photos:hosts — the name gate", () => {
  it("keeps files that name the place and drops the rest", () => {
    const kept = candidatesFor(
      [
        "File:Beuren mit Burg Hohenneuffen.jpg",
        "File:Wappen Beuren.svg",
        "File:Winnenden 1898.jpg",
        "File:Stuttgart Hauptbahnhof.jpg",
      ],
      "Beuren",
    );
    assert.deepEqual(kept, ["File:Beuren mit Burg Hohenneuffen.jpg"]);
  });
});
