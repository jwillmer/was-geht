import assert from "node:assert/strict";
import test from "node:test";

import { assertedFeatures, parseTowerPage, towerUrls } from "./stages/towers.ts";

/**
 * Every sentence below is verbatim from the Albverein's own pages. They are the reason the
 * rules have the shape they do, so they are the fixtures: a regex tuned on real German and
 * tested on invented German is tested on nothing.
 */

test("what stands at the tower is taken, all three facts from one sentence", () => {
  const found = assertedFeatures(
    "Beim Turm befinden sich ein Kiosk, zwei Feuerstellen und ein Kinderspielplatz.",
  );
  assert.deepEqual(found.map((f) => f.key).sort(), ["einkehr", "grillstelle", "spielplatz"]);
});

test("the sentence that asserted the fact is kept as its evidence", () => {
  const sentence = "Neben dem Turm wurde eine Feuerstelle eingerichtet.";
  const found = assertedFeatures(`Auf der Turmplattform befinden sich Richtungsweiser. ${sentence}`);
  assert.deepEqual(found, [{ key: "grillstelle", sentence }]);
});

test("a source that says how far away it is, is saying it is not here", () => {
  // Sternbergturm. One sentence asserts a Feuerstelle in unmittelbarer Nähe and a
  // Kinderspielplatz 500 m off, and nothing separates the two halves, so both go.
  assert.deepEqual(
    assertedFeatures(
      "Eine Feuerstelle befindet sich in unmittelbarer Nähe, ein Kinderspielplatz in ca. " +
        "500 m Entfernung.",
    ),
    [],
  );
});

test("the abbreviation inside that sentence does not split it away from its own guard", () => {
  // "in ca. 500 m" would end the sentence under a naive split, and the Entfernung that
  // disqualifies the claim would land in the next one where nothing reads it.
  const split = "Eine Feuerstelle steht da. Ein Kinderspielplatz liegt in ca. 500 m Entfernung.";
  assert.deepEqual(assertedFeatures(split).map((f) => f.key), ["grillstelle"]);
});

test("a hut the page says is NOT bewirtschaftet is not somewhere to eat", () => {
  assert.deepEqual(
    assertedFeatures(
      "Unmittelbar neben dem Turm befindet sich eine nicht bewirtschaftete Unterkunftshütte, " +
        "und eine nur So/F bewirtschaftete Vesperstube.",
    ),
    [],
  );
});

test("the pub in the village is not an Einkehr at the tower", () => {
  // Hagbergturm, telling the story of 1901. `Gasthaus` and `Gasthof` name a village pub as
  // often as an on-site one, so neither is in the vocabulary at all.
  assert.deepEqual(
    assertedFeatures(
      "9 Langholzfuhrwerke brachten das Stammholz nach einem fröhlichen Vesper vor dem " +
        "Gasthaus Rößle auf den Hagberg.",
    ),
    [],
  );
});

test("play equipment and a meadow are not a Spielplatz", () => {
  // Raichbergturm and Uhlbergturm. The Feuerstelle in each is asserted and taken; deciding
  // whether Kinderspielgeräte or a Spielwiese amount to a playground is not ours to do.
  assert.deepEqual(
    assertedFeatures("Vor dem Turm wurden Feuerstellen und Kinderspielgeräte eingerichtet.").map(
      (f) => f.key,
    ),
    ["grillstelle"],
  );
  assert.deepEqual(
    assertedFeatures("Orientierungstafeln, eine Feuerstelle und eine Spielwiese sind vorhanden.").map(
      (f) => f.key,
    ),
    ["grillstelle"],
  );
});

test("one tag per tower however many sentences assert it", () => {
  const found = assertedFeatures(
    "Im Turmsockel befindet sich ein Kiosk. Der Kiosk wird von der Ortsgruppe bewirtschaftet.",
  );
  assert.deepEqual(found.map((f) => f.key), ["einkehr"]);
});

/**
 * The page's real shape, entities and all. WordPress leaves umlauts as bytes and turns the
 * typographic quotes and dashes into numeric entities, which is why `decode` handles the
 * numeric form: `&#8222;Unterhose&#8220;` is a nickname, not markup.
 */
const PAGE = `
<div class="entry-content">
<h3><a class="noArrow" name="§ 1"></a>Daten und Fakten</h3>
<p><strong>Höhe über NN:</strong><br />
793 m</p>
<p><strong>Höhe des Turms:</strong><br />
28 m</p>
<p>GPS Koordinaten:<br />
N 48.44133° E 009.22943°</p>
<p><strong>Öffnungszeiten:</strong><br />
Der Turm ist ständig geöffnet, der Kiosk an So + F.</p>
<p><strong>Nächste Parkmöglichkeit:</strong><br />
Auf der Wanne, 500 m, Zufahrt von der B 312</p>
<h3><a class="noArrow" name="§ 2"></a>Allgemeines</h3>
<p>Der Volksmund erfand die Bezeichnung &#8222;Unterhose&#8220;. Beim Turm befinden sich ein
Kiosk, zwei Feuerstellen und ein Kinderspielplatz.</p>
<p><a href="#TOP">Zur Übersicht</a></p>
<h3><a class="noArrow" name="§ 3"></a>Aussicht</h3>
<p>Zu Füßen des Berges liegen Pfullingen und Reutlingen. Dort gibt es einen
großen Kinderspielplatz.</p>
</div><!-- .entry-content -->`;

const html = (body: string): string =>
  `<h1 class="entry-title">Schönbergturm bei Pfullingen &amp; Umgebung</h1>${body}`;

test("the fact table and the coordinates come off the page as they were printed", () => {
  const page = parseTowerPage("https://example.invalid/t/", html(PAGE));
  assert.ok(page);
  assert.equal(page.title, "Schönbergturm bei Pfullingen & Umgebung");
  assert.equal(page.lat, 48.44133);
  assert.equal(page.lon, 9.22943);
  assert.equal(page.fields["Höhe des Turms"], "28 m");
  assert.equal(page.fields["Nächste Parkmöglichkeit"], "Auf der Wanne, 500 m, Zufahrt von der B 312");
  assert.equal(page.fields["Öffnungszeiten"], "Der Turm ist ständig geöffnet, der Kiosk an So + F.");
});

test("only Allgemeines is read, because Aussicht describes the horizon", () => {
  // The playground in the Aussicht section is in Pfullingen, down in the valley. Reading the
  // whole page would put it on this tower's card.
  const page = parseTowerPage("https://example.invalid/t/", html(PAGE));
  assert.ok(page);
  assert.ok(!page.general.includes("Pfullingen und Reutlingen"));
  assert.ok(page.general.includes("„Unterhose“"), page.general);
  assert.deepEqual(assertedFeatures(page.general).map((f) => f.key).sort(), [
    "einkehr",
    "grillstelle",
    "spielplatz",
  ]);
});

test("a page with no GPS is declined rather than matched some other way", () => {
  const page = parseTowerPage(
    "https://example.invalid/t/",
    html(PAGE.replace("N 48.44133° E 009.22943°", "")),
  );
  assert.equal(page, null);
});

test("the index yields each tower once and never itself", () => {
  const index = `
    <a href="https://tuerme-wanderheime.albverein.net/aussichtstuerme/">Aussichtstürme</a>
    <a href="https://tuerme-wanderheime.albverein.net/aussichtstuerme/rossbergturm/">Roßberg</a>
    <a href="https://tuerme-wanderheime.albverein.net/aussichtstuerme/rossbergturm/">again</a>
    <a href="https://tuerme-wanderheime.albverein.net/wanderheime/rossberghaus/">Heim</a>`;
  assert.deepEqual(towerUrls(index), [
    "https://tuerme-wanderheime.albverein.net/aussichtstuerme/rossbergturm/",
  ]);
});
