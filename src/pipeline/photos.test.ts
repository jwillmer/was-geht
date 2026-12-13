import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commonsTitle,
  fileVarietyKey,
  isWikimediaHosted,
  plain,
  sharedNameWord,
  titleMentionsPlace,
  titleNamesPlace,
} from "./stages/photos.ts";

/**
 * These two functions are the whole safety margin of the photo stage: one decides whether a
 * picture is allowed to represent a place, the other produces the credit that must travel
 * with it. Both fail quietly and plausibly if they are wrong, so they are pinned here.
 */

test("a file naming both the type and the place is accepted", () => {
  assert.ok(titleNamesPlace("File:Burg Hohenneuffen Innenhof.jpg", "Burg Hohenneuffen"));
});

test("the village name alone is NOT enough — this is the whole point of the gate", () => {
  // All three of these were actually accepted by an earlier, looser rule and stored as the
  // photograph of a castle. None of them shows a castle.
  assert.ok(!titleNamesPlace("File:Turnierstrasse in Plieningen und Pizzeria.jpg", "Burg Plieningen"));
  assert.ok(!titleNamesPlace("File:Mutter und Kind (Statue in Hirschau).jpg", "Burg Hirschau"));
  assert.ok(
    !titleNamesPlace("File:Stuttgart, Naegelestrasse 10.jpg", "Aussichtsturm Stuttgart-Degerloch"),
  );
});

test("a stricter gate loses real photographs too, and that is the accepted cost", () => {
  // "Burgruine" is not the word the uploader used, so this file is refused even though it
  // very probably shows the place. A missing picture beats an invented one (ADR 0002).
  assert.ok(!titleNamesPlace("File:Burg Hohenneuffen Innenhof.jpg", "Burgruine Hohenneuffen"));
});

test("umlauts and case do not matter on either side", () => {
  assert.ok(titleNamesPlace("File:NEBELHOEHLE Eingang.jpg", "Nebelhöhle"));
  assert.ok(titleNamesPlace("File:Wimsener Höhle 01.jpg", "Wimsener Hoehle"));
});

test("a word the file omits sinks the match", () => {
  assert.ok(!titleNamesPlace("File:Hoehle Eingang.jpg", "Wimsener Hoehle"));
});

test("a nearby file that does not name the place is refused", () => {
  // The war memorial two hundred metres from the ruin. Close, geotagged, and not the ruin.
  assert.ok(!titleNamesPlace("File:Kriegerdenkmal Beuren.jpg", "Burgruine Hohenneuffen"));
});

test("a generic head word is not enough to match", () => {
  // Otherwise one Aussichtsturm photograph would end up on every Aussichtsturm.
  assert.ok(!titleNamesPlace("File:Aussichtsturm im Wald.jpg", "Aussichtsturm Buchhalde"));
  assert.ok(!titleNamesPlace("File:Spielplatz 2019.jpg", "Spielplatz Kirchheim"));
});

test("stopwords in a place name do not have to appear in the filename", () => {
  assert.ok(titleNamesPlace("File:Achalm Turm Eningen.jpg", "Achalm Turm Eningen unter Achalm"));
});

test("an outing whose whole name is generic matches nothing", () => {
  // The correct outcome is no photograph, not a photograph of some other playground.
  assert.ok(!titleNamesPlace("File:Spielplatz.jpg", "Spielplatz"));
  assert.ok(!titleNamesPlace("File:Grillstelle.jpg", "Grillplatz"));
});

test("short words never carry a match", () => {
  assert.ok(!titleNamesPlace("File:Bad Urach Markt.jpg", "Bad See"));
});

test("plain strips the HTML Commons wraps an author in", () => {
  assert.equal(
    plain('<a href="/wiki/User:Katosams" title="User:Katosams">Katosams</a>'),
    "Katosams",
  );
});

test("plain decodes the entities that actually occur and collapses space", () => {
  assert.equal(plain("Hans   &amp;  Grete &quot;H&quot;"), 'Hans & Grete "H"');
});

test("plain treats an empty or markup-only value as no author at all", () => {
  // This is what makes the attribution gate bite: a blank Artist field must not become an
  // empty credit line, it must stop the image being stored.
  assert.equal(plain(""), null);
  assert.equal(plain(null), null);
  assert.equal(plain("<span></span>   "), null);
});

test("commonsTitle recovers the filename from a Wikidata FilePath link", () => {
  assert.equal(
    commonsTitle(
      "http://commons.wikimedia.org/wiki/Special:FilePath/Burg%20Wildenstein%20%28Horgen%29.jpg",
    ),
    "File:Burg Wildenstein (Horgen).jpg",
  );
});

test("commonsTitle handles every URL form the live table actually contains", () => {
  assert.equal(commonsTitle("File:Röterturm.jpg"), "File:Röterturm.jpg");
  assert.equal(
    commonsTitle("https://commons.wikimedia.org/wiki/File:Ruine_Luginsfeld.JPG"),
    "File:Ruine Luginsfeld.JPG",
  );
  // The thumbnail form names the file twice; the path segment is the real title.
  assert.equal(
    commonsTitle(
      "https://upload.wikimedia.org/wikipedia/commons/thumb/7/7c/07%2C_Ruine_Lengenfeld.JPG/1920px-07%2C_Ruine_Lengenfeld.JPG",
    ),
    "File:07, Ruine Lengenfeld.JPG",
  );
  assert.equal(
    commonsTitle("https://upload.wikimedia.org/wikipedia/commons/2/2a/Achalmschule.jpg"),
    "File:Achalmschule.jpg",
  );
});

test("commonsTitle refuses a URL that names no Commons file", () => {
  // Such a row must be left alone rather than deleted: unresolvable is not unattributable.
  assert.equal(commonsTitle("https://example.org/some/photo.jpg"), null);
  assert.equal(commonsTitle("https://www.reutlingen.de/bilder/burg.jpg"), null);
});

test("commonsTitle survives a malformed percent-escape", () => {
  assert.equal(commonsTitle("http://commons.wikimedia.org/wiki/Special:FilePath/%E0%A4%A.jpg"), null);
});

/**
 * The variety rule that decides whether a card gets a second and third picture.
 *
 * A gallery of three crops of one view is not three photographs. The pair (uploader, title
 * stem) is the cheapest honest discriminator available: one person's numbered series is one
 * walk round one place, two people's pictures of the same subject are two viewpoints.
 */

test("a numbered series by one uploader collapses to a single key", () => {
  const a = fileVarietyKey("File:Burgruine Hohenurach 01.jpg", "Beispielnutzer");
  const b = fileVarietyKey("File:Burgruine Hohenurach 02.jpg", "Beispielnutzer");
  assert.equal(a, b, "same photographer, same subject, numbered — take one and move on");
});

test("the same subject by two uploaders is two different pictures", () => {
  const a = fileVarietyKey("File:Burgruine Hohenurach 01.jpg", "Beispielnutzer");
  const b = fileVarietyKey("File:Burgruine Hohenurach 01.jpg", "Jemand Anders");
  assert.notEqual(a, b, "two people stood in different places on different days");
});

test("a parenthesised qualifier is a crop of the same view, not a new one", () => {
  const a = fileVarietyKey("File:Naturdenkmal Wackerstein.jpg", "Friedi13");
  const b = fileVarietyKey("File:Naturdenkmal Wackerstein (cropped).jpg", "Friedi13");
  assert.equal(a, b);
});

test("genuinely different subjects by one uploader stay distinct", () => {
  const a = fileVarietyKey("File:Burg Hohenneuffen Innenhof.jpg", "Beispielnutzer");
  const b = fileVarietyKey("File:Burg Hohenneuffen Torhaus.jpg", "Beispielnutzer");
  assert.notEqual(a, b);
});

test("a missing author does not collapse everything into one key", () => {
  // An author is never missing by the time this is called — the attribution gate refuses
  // first — but a null must not silently make two different pictures look identical.
  assert.notEqual(fileVarietyKey("File:Alpha.jpg", null), fileVarietyKey("File:Beta.jpg", null));
});

test("bare type-nouns identify nothing, so no photo is claimed for them", () => {
  // Added when the Wikipedia stage began asking the same question of article titles. There
  // are more Alte Mühlen within an hour's drive than anyone has counted, and matching on
  // "muehle" would hand every one of them the same photograph.
  assert.equal(titleNamesPlace("File:Alte Mühle.jpg", "Alte Mühle"), false);
  assert.equal(titleNamesPlace("File:Höhle.jpg", "Höhle"), false);
  // A real name alongside the type-noun still identifies the place.
  assert.equal(titleNamesPlace("File:Alte Mühle Zainingen.jpg", "Alte Mühle Zainingen"), true);
});

/**
 * The loose gate clustering uses on a pointer somebody wrote down, and the host rule that
 * decides whether a tag may be called a Wikimedia photograph at all.
 *
 * Both were written after the ungated version had put 348 rows on the cards, so every
 * example below is a real one from that table. The pair of gates only makes sense together:
 * these tests pin the DIFFERENCE between them, because the obvious "improvement" is to
 * replace `titleMentionsPlace` with `titleNamesPlace` and that deletes about 120 correct
 * photographs.
 */

test("a filename that omits the type noun still names the place", () => {
  // The strict gate refuses all three. A mapper wrote these identifiers onto these objects;
  // that is much better evidence than a coordinate, and the filename is under no obligation
  // to repeat "Burg".
  for (const [file, outing] of [
    ["File:Habsberg.jpg", "Burg Habsberg"],
    ["File:Hielock.jpg", "Burg Hielock"],
    ["File:Hohengundelfingen 2.jpg", "Burg Hohengundelfingen"],
  ] as const) {
    assert.ok(titleMentionsPlace(file, outing), `${file} should name ${outing}`);
    assert.ok(!titleNamesPlace(file, outing), `${file} is exactly what the strict gate loses`);
  }
});

test("the loose gate still catches the photographs of somewhere else", () => {
  // All four were on live cards, promoted with no name gate whatsoever.
  assert.ok(!titleMentionsPlace("File:Fildorado outdoor pool 2022-12-28.jpg", "Burg Bonlanden"));
  assert.ok(!titleMentionsPlace("File:Stuttgarter Straßenbahnmuseum 2.jpg", "Ruine Berg"));
  assert.ok(!titleMentionsPlace("File:Stuttgart Uni Vaihingen campus 05.jpg", "Pfaffensee"));
  assert.ok(!titleMentionsPlace("File:Kelternplatz in Entringen 01.jpg", "Burg Graneck"));
});

test("it refuses the correct-but-unprovable ones too, and that is deliberate", () => {
  // An abbreviation, an English translation, and a place whose OUTING name is the misspelt
  // one. Nothing in the filename can be told apart from a wrong picture, so ADR 0002 says
  // decline — the honest gap beats the invented claim.
  assert.ok(!titleMentionsPlace("File:Wimsen1.JPG", "Wimsener Höhle"));
  assert.ok(!titleMentionsPlace("File:Killesberg Tower.jpg", "Killesbergturm"));
  assert.ok(!titleMentionsPlace("File:Katharinenlindenturm.jpg", "Katherinenlindenturm"));
});

test("a name made only of short words matches nothing", () => {
  // `identifyingWords` returns nothing, and "no words" must mean no match rather than the
  // vacuous truth `every` would give.
  assert.ok(!titleMentionsPlace("File:Bad Urach Markt.jpg", "Bad See"));
});

test("the loose gate does match on a type noun alone — known, measured, and kept", () => {
  // Four rows in the live table pass this way. Three are right and fail the strict rule only
  // on a German adjectival ending; the fourth is a different quarry. Demanding a distinctive
  // word costs twenty right pictures to remove that one, so the hole stays open on purpose.
  assert.ok(titleMentionsPlace("File:Gönningen Wasserfall (1).jpg", "Gönninger Wasserfall"));
  assert.ok(titleMentionsPlace("File:D-BW-ES FND Steinbruch im Gewann Obere Ulrichshalde 01.jpg",
    "Steinbruch Lauster"));
});

test("only a Wikimedia server may be called a Wikimedia photograph", () => {
  assert.ok(isWikimediaHosted("http://commons.wikimedia.org/wiki/Special:FilePath/Habsberg.jpg"));
  assert.ok(isWikimediaHosted("https://upload.wikimedia.org/wikipedia/commons/2/2a/Achalmschule.jpg"));
  assert.ok(isWikimediaHosted("https://de.wikipedia.org/wiki/Datei:Achalm.jpg"));
});

test("the hosts an OSM image tag actually pointed at are refused outright", () => {
  // Every one of these was stored as tier 'wikimedia', took the 'free' rights default, and
  // therefore survived `DELETE FROM image WHERE rights = 'unverified'` — the purge migration
  // 0008 promises is complete. They are refused rather than downgraded to the web tier:
  // `photos:web` is the stage for open-web pictures and clustering is not a photo source.
  assert.ok(!isWikimediaHosted("https://mapio.net/images-p/72410845.jpg"));
  assert.ok(!isWikimediaHosted("https://blackforest-discgolf.de/wp-content/uploads/x.webp"));
  assert.ok(!isWikimediaHosted("https://www.donaueschingen.de/ceasy/resource/11463"));
  assert.ok(!isWikimediaHosted("https://www.tuepedia.de/images/thumb/3/37/Laden.jpeg"));
  // A Wayback capture is somebody else's server no matter whose page it holds.
  assert.ok(
    !isWikimediaHosted("https://web.archive.org/web/2016/https://commons.wikimedia.org/x.jpg"),
  );
  // And a bare title is a claim that Commons holds this file, not proof that it does.
  assert.ok(!isWikimediaHosted("File:Römersäule Rottenburg.JPG"));
});

/**
 * The identity of a stored photograph.
 *
 * `cluster` guarded itself with a SQL `NOT EXISTS ... url = ?`, and `photos:licences`
 * rewrites `url` when it credits a row — so the guard stopped matching and 291 outings ended
 * up holding the same picture twice. These pin the two halves of the fix: the same file under
 * two URL spellings is ONE file, and two genuinely different files are still two.
 */

test("the same Commons file under two URL spellings has one identity", () => {
  // Exactly the pair that went wrong: Wikidata's P18 form, and what the licence backfill
  // rewrites it to once the file has been credited.
  const a = commonsTitle("http://commons.wikimedia.org/wiki/Special:FilePath/Hohengundelfingen%202.jpg");
  const b = commonsTitle(
    "https://upload.wikimedia.org/wikipedia/commons/thumb/1/1a/Hohengundelfingen_2.jpg/800px-Hohengundelfingen_2.jpg",
  );
  assert.equal(a, "File:Hohengundelfingen 2.jpg");
  assert.equal(b, "File:Hohengundelfingen 2.jpg");
});

test("a numbered series is NOT one file, whatever the variety rule says about views", () => {
  // The dedupe sweep must never use `fileVarietyKey`: it strips digits and folds in the
  // uploader, so it would call these one picture and delete a real photograph — and it would
  // not even match the credited/uncredited pairs it was meant to catch, because the
  // uncredited twin has a NULL author. Measured on the live table: 291 groups by title, 0 by
  // variety key.
  const two = commonsTitle("http://commons.wikimedia.org/wiki/Special:FilePath/Hohengundelfingen%202.jpg");
  const three = commonsTitle("http://commons.wikimedia.org/wiki/Special:FilePath/Hohengundelfingen%203.jpg");
  assert.notEqual(two, three);
  assert.equal(fileVarietyKey(two!, null), fileVarietyKey(three!, null), "same view, different file");
});

test("underscores and case do not make a second copy of a file", () => {
  // Commons treats these as one title, so the duplicate guard has to as well.
  const key = (t: string): string => t.replace(/_/g, " ").trim().toLowerCase();
  assert.equal(
    key(commonsTitle("https://commons.wikimedia.org/wiki/File:Ruine_Luginsfeld.JPG")!),
    key(commonsTitle("File:Ruine Luginsfeld.JPG")!),
  );
});

// --- sharedNameWord: the loosest member of the family, and the only one that reads BOTH
// --- sides as a name written by a different person about the same place.

test("a German compound contains the shorter name it is built on", () => {
  // The tower on the Roßberg is described by the Roßberg's own article, and that is correct.
  assert.equal(sharedNameWord("rossbergturm", "rossberg"), "rossberg");
  assert.equal(sharedNameWord("wackersteinhoehle", "wackerstein"), "wackerstein");
});

test("an adjectival ending is the same word, and six shared characters is what says so", () => {
  // `Gönninger Wasserfall` against Gönningen: the settlement inflects, the name does not
  // change. Verbatim from the corpus.
  assert.equal(sharedNameWord("goenninger", "goenningen"), "goenninge");
});

test("two spellings of one name are one word — both of these are real corpus rows", () => {
  // The outing carries the misspelling and the article the correct spelling; `Reutin` and
  // `Reuthin` are the same convent. Without this rule both summaries are deleted as
  // wrong-place, and both are correct.
  assert.equal(sharedNameWord("katherinenlindenturm", "katharinenlindenturm"), "katherinenlindenturm");
  assert.equal(sharedNameWord("reutin", "reuthin"), "reutin");
});

test("a four-character head is NOT an agreement, which is what keeps `wald` out", () => {
  // "Im Oberen Wald befinden sich vier hallstattzeitliche Grabhügel" is not a description of
  // `Waldspielplatz Saulach`, and `wald` inside `waldspielplatz` is the only thing the two
  // share. Containment still answers here, so the caller's `hasDistinctiveWord` is what
  // refuses it — but the stem and edit rules must not manufacture a match of their own.
  assert.equal(sharedNameWord("saulach", "grabhuegel"), null);
  assert.equal(sharedNameWord("burgstall", "burgruine"), null);
});

test("one edit in the ONSET is a different name, not a different spelling", () => {
  // `Ehingen` and `Eningen` are one substitution apart and sixty kilometres apart, and one of
  // them is where this project's family lives. Both spellings the edit rule exists for differ
  // in the middle of the word, so demanding the first four characters costs nothing.
  assert.equal(sharedNameWord("ehingen", "eningen"), null);
  assert.equal(sharedNameWord("egelsee", "wartenberg"), null);
});
