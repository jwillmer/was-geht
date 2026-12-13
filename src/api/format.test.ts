/**
 * The front end's formatters, exercised as the module the browser actually loads.
 *
 * `public/js/format.js` is plain ESM with no DOM in it, so unlike `push-client.js` it needs
 * no `node:vm` harness — a dynamic import IS the browser's view of it. Kept beside
 * `push-client.test.ts` for the same reason that file lives here: the tests for what we
 * serve out of `public/` belong with the code that serves it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const format = await import(
  pathToFileURL(join(import.meta.dirname, "..", "..", "public", "js", "format.js")).href
);

const feature = (
  name: string,
  kind: string,
  distance_m: number | null,
  role = "member",
): Record<string, unknown> => ({ name, kind, distance_m, role });

test("nearbyFeatures drops a member POI that says the outing's own name", () => {
  const rows = format.nearbyFeatures({
    name: "Burg Hohenurach",
    features: [
      feature("Burg Hohenurach", "castle", 40),
      feature("Rotwildgehege", "wildlife", 141),
    ],
  });
  assert.deepEqual(rows.map((r: { label: string }) => r.label), ["Rotwildgehege"]);
});

test("it is dropped, not counted as its kind", () => {
  // "In der Nähe: Burg · 40 m" on a card called Burg Hohenurach is the same sentence with
  // the name taken out, which is why this falls through to nothing rather than to a bucket.
  const rows = format.nearbyFeatures({
    name: "Burg Hohenurach",
    features: [feature("Burg Hohenurach", "castle", 40)],
  });
  assert.deepEqual(rows, []);
});

test("the outing's qualifier does not make the repetition look like a different place", () => {
  // `names:qualify` renames 191 outings; the POIs under them keep the bare name. Containment
  // has to hold in that direction or the fix stops working the day the qualifier lands.
  const rows = format.nearbyFeatures({
    name: "Burg Reichenstein (Württemberg)",
    features: [feature("Burg Reichenstein", "castle", 20)],
  });
  assert.deepEqual(rows, []);
});

test("a POI whose name merely CONTAINS the outing's is also the same thing", () => {
  const rows = format.nearbyFeatures({
    name: "Burg Derneck",
    features: [feature("Parkplatz Burg Derneck", "parking", 90)],
  });
  assert.deepEqual(rows, []);
});

test("a genuinely different named feature survives", () => {
  const rows = format.nearbyFeatures({
    name: "Burg Hohenurach",
    features: [feature("Rotwildgehege", "wildlife", 141)],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "Rotwildgehege");
  assert.equal(rows[0].distance, 141);
});

test("the anchor is still skipped, name or no name", () => {
  const rows = format.nearbyFeatures({
    name: "Burg Hohenurach",
    features: [feature("Etwas ganz anderes", "castle", 0, "anchor")],
  });
  assert.deepEqual(rows, []);
});

test("unnamed features are still grouped by kind and keep their nearest distance", () => {
  const rows = format.nearbyFeatures({
    name: "Burg Hohenurach",
    features: [feature("", "picnic", 310), feature("", "picnic", 302)],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].distance, 302);
});

test("nearest first, and anything without a distance goes last", () => {
  const rows = format.nearbyFeatures({
    name: "Burg Hohenurach",
    features: [
      feature("Ohne Angabe", "viewpoint", null),
      feature("Weiter weg", "wildlife", 400),
      feature("Ganz nah", "water", 30),
    ],
  });
  assert.deepEqual(rows.map((r: { label: string }) => r.label), ["Ganz nah", "Weiter weg", "Ohne Angabe"]);
});

test("an outing with no name at all suppresses nothing", () => {
  // `namesTheOuting` returns false on an empty name rather than matching everything — an
  // empty string is contained in every string, which would have emptied the whole list.
  const rows = format.nearbyFeatures({
    name: "",
    features: [feature("Rotwildgehege", "wildlife", 141)],
  });
  assert.deepEqual(rows.map((r: { label: string }) => r.label), ["Rotwildgehege"]);
});

// ── the cap, and the collapse that comes before it ───────────────────────────────
//
// Measured on the live corpus: 48 published cards carried ten or more named Einkehr rows
// under "In der Nähe", `Altes Schloss (Stuttgart)` worst at 119 rows over 200 member POIs,
// of which the detail view printed the nearest 10 and said nothing about the other 109.

type Row = { label: string; distance: number | null; count: number; rest?: boolean };
const labels = (rows: Row[]) => rows.map((r) => r.label);

test("named Einkehren are counted, not listed one by one", () => {
  // The whole defect in one assertion: 98 named restaurants were 98 rows.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [
      feature("Café Dürnitz", "restaurant", 7),
      feature("Alte Kanzlei", "restaurant", 89),
      feature("Food Bazar", "restaurant", 120),
    ],
  });
  assert.deepEqual(labels(rows), ["3 Einkehrmöglichkeiten"]);
  assert.equal(rows[0]!.count, 3);
  assert.equal(format.featureDistance(rows[0]), "ab 7 m");
});

test("a lone member of a counted kind keeps its own name", () => {
  // Collapsing one thing into its category word costs a name and buys no room at all.
  const rows: Row[] = format.nearbyFeatures({
    name: "Eninger Weide",
    features: [feature("Waldspielplatz Zwergenland", "playground", 200)],
  });
  assert.deepEqual(labels(rows), ["Waldspielplatz Zwergenland"]);
  assert.equal(format.featureDistance(rows[0]), "200 m");
});

test("two of them collapse again, keeping the nearest distance", () => {
  const rows: Row[] = format.nearbyFeatures({
    name: "Eninger Weide",
    features: [
      feature("Waldspielplatz Zwergenland", "playground", 200),
      feature("Spielplatz Hofgasse", "playground", 120),
    ],
  });
  assert.deepEqual(labels(rows), ["2 Spielplätze"]);
  assert.equal(format.featureDistance(rows[0]), "ab 120 m");
});

test("a destination keeps its name however many share its kind", () => {
  // The other half of the split: for a Höhle or a Museum the name IS the information, so
  // those rows are untouched by the collapse.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [
      feature("Landesmuseum Württemberg", "museum", 6),
      feature("Kindermuseum Junges Schloss", "museum", 41),
    ],
  });
  assert.deepEqual(labels(rows), ["Landesmuseum Württemberg", "Kindermuseum Junges Schloss"]);
});

const manyMuseums = (n: number) =>
  Array.from({ length: n }, (_, i) => feature(`Museum ${i + 1}`, "museum", (i + 1) * 10));

test("the list is capped, and what did not fit is said out loud", () => {
  const rows: Row[] = format.nearbyFeatures({ name: "Altes Schloss", features: manyMuseums(12) });
  assert.equal(rows.length, 9);
  assert.deepEqual(labels(rows).slice(0, 8), manyMuseums(8).map((f) => f.name));
  const tail = rows[8]!;
  assert.equal(tail.label, "4 weitere Punkte");
  assert.equal(tail.rest, true);
  // Its number is the nearest of the four it stands for, so the row still says something.
  assert.equal(format.featureDistance(tail), "ab 90 m");
});

test("the tail counts POIs, not rows", () => {
  // A dropped group of 48 benches is 48 things, and saying "1 weiterer Punkt" would be a
  // false statement about the place rather than a shorter one.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [
      ...manyMuseums(8),
      ...Array.from({ length: 48 }, () => feature("", "bench", 50)),
      ...Array.from({ length: 3 }, () => feature("", "parking", 60)),
    ],
  });
  assert.equal(rows.at(-1)!.label, "51 weitere Punkte");
});

test("one row over the cap is shown rather than summarised away", () => {
  // "48 Bänke · ab 50 m" tells the family more than "48 weitere Punkte · ab 50 m" does, and
  // costs exactly the same one line.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [...manyMuseums(8), ...Array.from({ length: 48 }, () => feature("", "bench", 50))],
  });
  assert.equal(rows.length, 9);
  assert.equal(labels(rows).includes("48 Bänke"), true);
  assert.equal(rows.some((r) => r.rest), false);
});

test("the decisive rows survive the cap even when everything else is nearer", () => {
  // What the section is FOR. A toilet 900 m away outranks a ninth museum at 90 m, because
  // the toilet is what decides whether the family stays.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [
      ...manyMuseums(12),
      feature("", "toilets", 900),
      feature("", "water_point", 800),
      feature("", "shelter", 850),
    ],
  });
  assert.equal(labels(rows).includes("Toilette"), true);
  assert.equal(labels(rows).includes("Trinkwasser"), true);
  assert.equal(labels(rows).includes("Schutzhütte"), true);
  assert.equal(labels(rows).includes("Museum 9"), false);
  assert.equal(rows.at(-1)!.label, "7 weitere Punkte");
});

test("benches and car parks are the first thing given up", () => {
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [
      feature("", "bench", 5),
      feature("", "parking", 6),
      ...manyMuseums(8),
    ],
  });
  // Both are nearer than every museum and both still lose: the museum at 80 m is a reason
  // to walk over, the bench at 5 m is not.
  assert.equal(labels(rows).includes("Bank"), false);
  assert.equal(labels(rows).includes("Parkplatz"), false);
  assert.equal(labels(rows).includes("Museum 8"), true);
});

test("what survives is still read nearest first, tail last", () => {
  // The cap is decided by what a family needs; the ORDER is decided by how far away it is.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [...manyMuseums(12), feature("", "toilets", 900)],
  });
  const distances = rows.slice(0, -1).map((r) => r.distance);
  assert.deepEqual(distances, [...distances].sort((a, b) => (a ?? Infinity) - (b ?? Infinity)));
  assert.equal(rows.at(-1)!.rest, true);
});

test("the limit is a parameter, so a smaller surface can ask for fewer", () => {
  const rows: Row[] = format.nearbyFeatures({ name: "Altes Schloss", features: manyMuseums(12) }, 3);
  assert.deepEqual(labels(rows), ["Museum 1", "Museum 2", "Museum 3", "9 weitere Punkte"]);
});

test("two POIs of a counted kind with the same name are two, not one", () => {
  // Pinned as a DECISION, not as an accident. Measured over the published corpus: 56 such
  // groups, 33 are one place mapped twice and 23 are different places sharing a name (two
  // Starbucks 293 m apart under `Altes Schloss`). Nothing in this function's input can tell
  // them apart - it never sees a coordinate - so it declines to guess and counts rows.
  const rows: Row[] = format.nearbyFeatures({
    name: "Altes Schloss",
    features: [feature("Starbucks", "restaurant", 120), feature("Starbucks", "restaurant", 413)],
  });
  assert.deepEqual(labels(rows), ["2 Einkehrmöglichkeiten"]);
  assert.equal(format.featureDistance(rows[0]!), "ab 120 m");
});

test("a card with nothing over the cap gets no tail row at all", () => {
  assert.equal(format.NEARBY_ROWS, 8);
  const rows: Row[] = format.nearbyFeatures({ name: "Altes Schloss", features: manyMuseums(format.NEARBY_ROWS) });
  assert.equal(rows.length, 8);
  assert.equal(rows.some((r) => r.rest), false);
});

test("areaName still refuses the outing's own name", () => {
  // The same helper, reached the other way round: this behaviour predates the extraction and
  // the test is here so pulling it into `namesTheOuting` cannot have changed it.
  assert.equal(typeof format.areaName, "function");
  assert.equal(format.areaName({ name: "Burg Derneck", parking_note: "Parkplatz Burg Derneck" }), null);
});

test("areaName still returns a car park that names somewhere else", () => {
  // The negative case alone would pass on a function that returns null for everything.
  assert.equal(
    format.areaName({ name: "Burg Derneck", parking_note: "Wanderparkplatz Ehrenfels · kostenpflichtig" }),
    "Ehrenfels",
  );
});

test("a short POI name that is only a SUBSTRING of the outing's survives", () => {
  // `Bärenhöhle`.includes(`höhle`) is true and they are not the same thing. Whole words.
  const rows = format.nearbyFeatures({
    name: "Bärenhöhle",
    features: [feature("Höhle", "cave", 120), feature("See", "water", 80)],
  });
  assert.deepEqual(rows.map((r: { label: string }) => r.label), ["See", "Höhle"]);
});

test("a whole-word sequence is still a repetition", () => {
  const rows = format.nearbyFeatures({
    name: "Seeburger Weg",
    features: [feature("See", "water", 80), feature("Seeburger Weg", "trail", 10)],
  });
  assert.deepEqual(rows.map((r: { label: string }) => r.label), ["See"]);
});

test("areaName refuses when the outing has no name to compare against", () => {
  // `namesTheOuting` answers false on an empty name because `nearbyFeatures` wants the
  // feature kept; `areaName` must not read that as permission to print the car park.
  assert.equal(format.areaName({ name: "", parking_note: "Wanderparkplatz Ehrenfels" }), null);
  assert.equal(format.areaName({ parking_note: "Wanderparkplatz Ehrenfels" }), null);
});

// ── prices ───────────────────────────────────────────────────────────────────────

const eventCost = (price: string) => format.costOf({ kind: "event", price });

test("an event whose source says it is free is free, not unknown", () => {
  for (const said of ["Eintritt frei", "kostenlos", "Freier Eintritt", "gratis"]) {
    const c = eventCost(said);
    assert.equal(c.tier, 0, said);
    assert.equal(c.cents, 0, said);
    assert.equal(format.withinBudget({ kind: "event", price: said }, 0), true, said);
  }
});

test("an unknown price is still NOT free and still fails Nur kostenlos", () => {
  // The rule this whole branch exists for. A NULL price is unknown, never free.
  for (const said of ["", "abc", "Spende erbeten"]) {
    const c = eventCost(said);
    assert.equal(c.tier, null, said);
    assert.equal(c.cents, null, said);
    assert.equal(format.withinBudget({ kind: "event", price: said }, 0), false, said);
  }
});

test("the German no-cents form 70,- € is read as 70 €", () => {
  // A real row: "70,- € zzgl. Museumseintritt". The old regex matched nothing at all in it,
  // so a 70 € event was indistinguishable from one with no stated price.
  assert.equal(eventCost("70,- € zzgl. Museumseintritt").cents, 7000);
  assert.equal(eventCost("70,-€").cents, 7000);
});

test("currency-first and worded currencies parse too", () => {
  assert.equal(eventCost("€ 70").cents, 7000);
  assert.equal(eventCost("12 Euro").cents, 1200);
  assert.equal(eventCost("EUR 8").cents, 800);
});

test("plain and decimal forms are unchanged", () => {
  assert.equal(eventCost("5 €").cents, 500);
  assert.equal(eventCost("5,50 €").cents, 550);
  assert.equal(eventCost("5 € / Kind 3 €").cents, 500);
});

test("a stated amount beats free wording in the same sentence", () => {
  // "frei für Kinder" does not make the event free for the family that pays.
  assert.equal(eventCost("Eintritt frei für Kinder, sonst 5 €").cents, 500);
});

// ── the local day ────────────────────────────────────────────────────────────────

test("todayKey is the phone's day, not the UTC day", () => {
  // 00:30 Berlin is still yesterday in UTC. Everything that compares a stored day against
  // today has to agree with dayDiff, which builds its today from the local getters.
  const justAfterMidnight = new Date(2026, 8, 2, 0, 30);
  assert.equal(format.todayKey(justAfterMidnight), "2026-09-02");
  assert.equal(format.todayKey(new Date(2026, 0, 1, 23, 59)), "2026-01-01");
  assert.equal(format.todayKey(new Date(2026, 11, 31, 12, 0)), "2026-12-31");
});
