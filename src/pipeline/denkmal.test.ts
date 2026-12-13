import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { urlHash } from "../lib/http.ts";
import {
  DENKMAL_ATTRIBUTION,
  DENKMAL_SOURCE_KIND,
  SERVICES,
  compressionKey,
  describesSurvivingRemains,
  featureInfoUrl,
  isContentlessVanishedStub,
  noRemainsReason,
  polygonAreaHa,
  readableInfo,
  rejectCompression,
  remainsMentions,
  replaceVanishedStubs,
  ungroundedWords,
} from "./stages/denkmal.ts";

/**
 * The area gate is the whole of this stage's defence against describing the district instead
 * of the place, so the arithmetic under it is pinned rather than trusted.
 */

/** A square of about 0.001° at 48.5°N: ~74 m by ~111 m, so ~0.82 ha. */
const square = (lat: number, lon: number, d: number): unknown => ({
  type: "Polygon",
  coordinates: [
    [
      [lon, lat],
      [lon + d, lat],
      [lon + d, lat + d],
      [lon, lat + d],
      [lon, lat],
    ],
  ],
});

test("a small square measures in the fraction of a hectare the gate cares about", () => {
  const ha = polygonAreaHa(square(48.5, 9.25, 0.001));
  assert.ok(ha !== null);
  assert.ok(ha > 0.7 && ha < 0.9, `expected ~0.8 ha, got ${ha}`);
});

test("winding order does not decide the answer", () => {
  const clockwise = {
    type: "Polygon",
    coordinates: [
      [
        [9.25, 48.5],
        [9.25, 48.501],
        [9.251, 48.501],
        [9.251, 48.5],
        [9.25, 48.5],
      ],
    ],
  };
  assert.equal(polygonAreaHa(clockwise), polygonAreaHa(square(48.5, 9.25, 0.001)));
});

test("a MultiPolygon is the sum of its parts, which is what a district is", () => {
  const one = polygonAreaHa(square(48.5, 9.25, 0.001))!;
  const two = polygonAreaHa({
    type: "MultiPolygon",
    coordinates: [square(48.5, 9.25, 0.001), square(48.5, 9.3, 0.001)].map(
      (p) => (p as { coordinates: number[][][] }).coordinates,
    ),
  });
  assert.ok(two !== null);
  assert.ok(Math.abs(two - 2 * one) < 0.05);
});

test("an inner ring is not subtracted: a hole makes a record no more specific", () => {
  const withHole = {
    type: "Polygon",
    coordinates: [
      (square(48.5, 9.25, 0.001) as { coordinates: number[][][] }).coordinates[0]!,
      (square(48.5004, 9.2504, 0.0002) as { coordinates: number[][][] }).coordinates[0]!,
    ],
  };
  assert.equal(polygonAreaHa(withHole), polygonAreaHa(square(48.5, 9.25, 0.001)));
});

test("a record with no polygon cannot be sized, and null is not zero", () => {
  // Zero would sail through the area gate as the most specific record there is. It has to
  // come back as "cannot tell", so the caller declines it.
  assert.equal(polygonAreaHa({ type: "Point", coordinates: [9.25, 48.5] }), null);
  assert.equal(polygonAreaHa(null), null);
  assert.equal(polygonAreaHa(undefined), null);
  assert.equal(polygonAreaHa({ type: "Polygon" }), null);
});

test("a ring too short to enclose anything is unmeasurable, not zero hectares", () => {
  assert.equal(
    polygonAreaHa({ type: "Polygon", coordinates: [[[9.25, 48.5], [9.26, 48.5]]] }),
    null,
  );
});

test("one usable part is enough for a MultiPolygon that also carries a broken one", () => {
  const good = (square(48.5, 9.25, 0.001) as { coordinates: number[][][] }).coordinates;
  const ha = polygonAreaHa({ type: "MultiPolygon", coordinates: [[[[9.25, 48.5]]], good] });
  assert.equal(ha, polygonAreaHa(square(48.5, 9.25, 0.001)));
});

/** The designation and the description are two records in one string, joined by a newline. */

test("designation and description are joined into one readable sentence", () => {
  const info =
    "Mittelalterliche Burg Wildenau\rAuf einem Bergsporn zwischen Neckar- und " +
    "Reichenbachtal liegen im Wald die Überreste der mittelalterlichen Burg Wildenau.";
  assert.equal(
    readableInfo(info),
    "Mittelalterliche Burg Wildenau: Auf einem Bergsporn zwischen Neckar- und Reichenbachtal " +
      "liegen im Wald die Überreste der mittelalterlichen Burg Wildenau.",
  );
});

test("a designation with no description is left as it is, not given a dangling colon", () => {
  const info = "Heidengraben - Oppidum der Spätlatènezeit";
  assert.equal(readableInfo(info), info);
});

test("the blank lines and stray spaces the register emits are folded away", () => {
  const info = "Neuzeitliche Schießbahnen \r\n\r\n\r1869 wurden   von der  Militärverwaltung";
  assert.equal(readableInfo(info), "Neuzeitliche Schießbahnen: 1869 wurden von der Militärverwaltung");
});

test("a designation that already ends in a colon does not get a second one", () => {
  assert.equal(readableInfo("Kloster, bestehend aus:\r- Fruchtkasten"), "Kloster, bestehend aus: - Fruchtkasten");
});

test("the register's standing note about future excavations is not a description", () => {
  const info =
    "Vorgeschichtliche Befestigungsanlage\rIn diesem Bereich liegt eine mittelalterliche " +
    "Burganlage mit drei Abschnittswällen und -gräben. Nähere Erkenntnisse zur Bau- und " +
    "Nutzungsgeschichte könnten weitere, im Boden zu erwartende Funde und Befunde ermöglichen.";
  assert.equal(
    readableInfo(info),
    "Vorgeschichtliche Befestigungsanlage: In diesem Bereich liegt eine mittelalterliche " +
      "Burganlage mit drei Abschnittswällen und -gräben.",
  );
});

test("the same words in the middle of a record are left alone", () => {
  // Only the closing formula goes. A sentence that happens to open this way and is followed
  // by more about the place is the register describing something.
  const info =
    "Burg X\rNähere Erkenntnisse zur Bau- und Nutzungsgeschichte fehlen. Der Bergfried steht.";
  assert.ok(readableInfo(info).endsWith("Der Bergfried steht."));
  assert.ok(readableInfo(info).includes("Nähere Erkenntnisse"));
});

test("nothing in, nothing out", () => {
  assert.equal(readableInfo("   \r\n  "), "");
});


// --------------------------------------------------------------------------------------
// denkmal:vanished — replacing a contentless vanished-castle stub
// --------------------------------------------------------------------------------------

/**
 * This pass OVERWRITES text on a published card, which inverts what a false positive costs
 * against every other gate in this file: there a wrong yes leaves a field null, here it
 * destroys an accurate sentence. So the tests carrying the weight below are the REFUSALS — a
 * stub that already says something is left alone, a human field is never touched, and a
 * register record that says the remains are gone does not displace the stub that warned about
 * them.
 *
 * Every German string below is verbatim from the live corpus or from the WMS, so a rule that
 * stops matching real German fails here rather than on a card.
 */

// --- which stubs are contentless ---------------------------------------------------------

test("a stub that names surviving remains is left alone", () => {
  // Outing 42, Burg Habsberg.
  assert.equal(
    isContentlessVanishedStub(
      "Burg Habsberg",
      "Die abgegangene Höhenburg Habsberg liegt auf einem 709,2 m hohen Bergkegel bei " +
        "Emerfeld im Landkreis Biberach. Von der um 1600 zerstörten Anlage sind noch Wall- " +
        "und Schuttreste erhalten.",
    ),
    false,
  );
});

test("a stub that says the remains were REMOVED is also left alone", () => {
  // Outing 907, Burg Stein. It tells a parent there is nothing to see, which is worth saying,
  // and it is not this pass's business to decide the register says it better.
  assert.equal(
    isContentlessVanishedStub(
      "Burg Stein",
      "Die Burg Stein ist eine abgegangene mittelalterliche Stadtburg in Stuttgart-Bad " +
        "Cannstatt. Das Gebäude wurde mehrfach umgebaut und 1943 zerstört; letzte Reste " +
        "wurden nach dem Krieg entfernt.",
    ),
    false,
  );
});

test("a stub whose only remains word is castle TYPOLOGY is ambiguous, so it is kept", () => {
  // Outings 240 and 961. `Turmhügelburg` and `Wallburg` classify the castle rather than
  // describe the ground — but saying so needs German castle vocabulary rather than the shape
  // of the sentence, and ambiguous is do-not-touch.
  assert.equal(
    isContentlessVanishedStub(
      "Burg Aufhofen (Stetten unter Holstein)",
      "Die Burg Aufhofen ist eine unbekannte abgegangene Turmhügelburg (Motte), unmittelbar " +
        "nördlich des Friedhofes von Stetten unter Holstein.",
    ),
    false,
  );
  assert.equal(
    isContentlessVanishedStub(
      "Burg Burgholz",
      "Die Burg Burgholz ist eine abgegangene Höhenburg (Wallburg) und freizugängliches " +
        "Bodendenkmal auf 375 m ü. NHN 2,5 Kilometer ostsüdöstlich von Tübingen.",
    ),
    false,
  );
});

test("a purely locative stub is contentless", () => {
  // Outing 3, the row this whole pass exists for, and outing 1026.
  assert.equal(isContentlessVanishedStub("Burg Wildenau", WIKI_STUB), true);
  assert.equal(
    isContentlessVanishedStub(
      "Burg Schlat",
      "Die Burg Schlat ist eine abgegangene Ortsburg in Schlat im Landkreis Göppingen in " +
        "Baden-Württemberg.",
    ),
    true,
  );
});

test("`Ruine` as a title is a name, not a wall — in the outing's name or in the sentence", () => {
  // Outing 314 carries it in its own name; outing 99 is called `Burg Randeck` and its article
  // opens "Die Ruine Randeck". Neither says anything about the ground.
  assert.equal(
    isContentlessVanishedStub(
      "Ruine Ehestetten",
      "Die Ruine Ehestetten ist eine abgegangene Spornburg auf dem Taubenfels, einem 855 m " +
        "hohen Felssporn über dem Tal der Schmeie.",
    ),
    true,
  );
  assert.equal(
    isContentlessVanishedStub(
      "Burg Randeck",
      "Die Ruine Randeck ist eine abgegangene Höhenburg bei 790 m ü. NHN an der " +
        "Gemarkungsgrenze zu Ochsenwang im Landkreis Esslingen.",
    ),
    true,
  );
});

test("a ruin that is not being NAMED still counts as remains", () => {
  // The capital letter after `Ruine` is what makes it a title; without one it is a statement.
  assert.deepEqual(remainsMentions("Burg X", "Von der Burg steht noch die Ruine des Turms."), [
    "Ruine",
  ]);
});

test("a summary that never says the place is gone is not in this class at all", () => {
  assert.equal(
    isContentlessVanishedStub(
      "Schloss Lichtenstein",
      "Schloss Lichtenstein ist ein historistisches Schloss auf 817 m ü. NHN.",
    ),
    false,
  );
});

// --- the German the predicate has to survive ---------------------------------------------

test("a compound puts the remains noun at the END, where a leading boundary would miss it", () => {
  for (const text of [
    "sind nur geringe Quadermauerwerkreste vorhanden",
    "von ihr sind nur Wall- und Grabenreste erhalten",
    "Ein Halsgraben trennt die Kernburg vom Vorburgareal ab",
    "Reste des einst umlaufenden Wassergrabens sind noch erkennbar",
  ]) {
    assert.ok(remainsMentions("", text).length > 0, text);
  }
});

test("`Überreste` is found after a space, which an ASCII word boundary never is", () => {
  // `\bÜ` cannot match after a space — `Ü` is not an ASCII word character, so there is no
  // boundary there. That is how `Burg Gaisburg` was missed on the first pass of this rule.
  assert.ok(remainsMentions("", "hat oberirdisch keine Überreste").length > 0);
  assert.ok(remainsMentions("", "sind noch Wälle zu erkennen").length > 0);
});

test("`restauriert` is not a remains noun", () => {
  assert.deepEqual(remainsMentions("", "Die Kapelle wurde 1980 restauriert."), []);
});

// --- what may be written over a stub ------------------------------------------------------

test("the register record that motivated the whole pass is accepted", () => {
  assert.equal(describesSurvivingRemains(readableInfo(WILDENAU_INFO)), true);
});

test("a record that says the remains are gone does NOT displace the stub", () => {
  // Outing 822, Burg Hohloch, verbatim: it names Wall and Graben — and says they are not
  // there. Mentioning remains is not the same as there being any.
  assert.equal(
    noRemainsReason(
      "Mittelalterliche Burg Hohloch: Auf der südlichen Kuppe des Hohloch stand im " +
        "Mittelalter eine kleine Burganlage. Spuren der Befestigung - besonders Wall und " +
        "Graben - sind heute im Gelände nicht mehr sichtbar.",
    ),
    "the record says the remains are gone",
  );
  // Outing 825, Burg Littstein.
  assert.equal(
    noRemainsReason("Von der ehemaligen Burg haben sich keine baulichen Reste erhalten."),
    "the record says the remains are gone",
  );
});

test("a record about charters and owners rather than ground is refused separately", () => {
  // Outing 913, verbatim. The reason matters: nothing here is a claim about remains, so the
  // counter that moves is not the one guarding against a worse stub.
  assert.equal(
    noRemainsReason(
      "Mittelalterliche Burg: In diesem Gebiet liegt eine abgegangene Burg, die um 1100 " +
        "erbaut und ungefähr gegen die Mitte des 13. Jh. wieder aufgegeben wurde.",
    ),
    "the record describes no remains",
  );
});

// --- the stage against a database ---------------------------------------------------------

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let db: Db;
let nextId = 1;

beforeEach(() => {
  db = freshDb();
  nextId = 1;
});

const LAT = 48.47;
const LON = 9.23;

/** Outing 3's summary, verbatim: the sentence that locates an absence and nothing else. */
const WIKI_STUB =
  "Die Burg Wildenau ist eine abgegangene Niederungsburg im Ortsteil Rübgarten der Gemeinde " +
  "Pliezhausen im Landkreis Reutlingen in Baden-Württemberg.";

/** What the WMS answers on that coordinate: designation, carriage return, description. */
const WILDENAU_INFO =
  "Mittelalterliche Burg Wildenau\rAuf einem Bergsporn zwischen Neckar- und Reichenbachtal " +
  "liegen im Wald die Überreste der mittelalterlichen Burg Wildenau. Die trapezförmige, ca. " +
  "45 x 20 m große Anlage ist nach Westen und Osten durch zwei noch etwa 5 m breite und tiefe " +
  "Gräben von der Umgebung abgeschnitten.";

function makeOuting(name: string, summary: string, layer: string): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, summary, lat, lon, geohash7, status,
                         discovery, drive_minutes, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'u0v9xyz', 'published', 'anchor', 20, ?,
             '2026-01-01', '2026-01-01')`,
  ).run(id, `outing-${id}`, name, name.toLowerCase(), summary, LAT, LON, JSON.stringify({ summary: layer }));
  return id;
}

/**
 * The WMS answer, seeded into `fetch_cache` against the URL the STAGE builds — `featureInfoUrl`
 * rather than a second copy of it, so the test cannot end up asking a different question from
 * the thing it is testing. A cached answer also means no network and no politeness sleep.
 */
function seedRecord(info: string | null): void {
  for (const svc of SERVICES) {
    const url = featureInfoUrl(svc, LAT, LON);
    const body =
      info === null || svc.name === "bau"
        ? { features: [] }
        : {
            features: [
              {
                properties: { info, objektid: "TEST-1" },
                // ~0.5 ha, comfortably inside the 12 ha gate.
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [LON, LAT],
                      [LON + 0.0008, LAT],
                      [LON + 0.0008, LAT + 0.0008],
                      [LON, LAT + 0.0008],
                      [LON, LAT],
                    ],
                  ],
                },
              },
            ],
          };
    db.prepare(
      "INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body) VALUES (?, ?, ?, 200, ?)",
    ).run(urlHash(url), url, nowIso(), JSON.stringify(body));
  }
}

const summaryOf = (id: number): string =>
  (db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string }).summary;

test("a dry run reports both texts and changes nothing", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(WILDENAU_INFO);

  const { stats, replacements } = await replaceVanishedStubs(db);
  assert.equal(stats.replaced, 1);
  assert.equal(replacements[0]?.outingId, id);
  assert.equal(replacements[0]?.before, WIKI_STUB);
  assert.match(replacements[0]!.after, /Überreste der mittelalterlichen Burg Wildenau/);
  assert.equal(summaryOf(id), WIKI_STUB);
});

test("--apply writes the register's text, keeps the layer harvested, and records the swap", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(WILDENAU_INFO);

  const { replacements } = await replaceVanishedStubs(db, { apply: true });
  const row = db
    .prepare(
      "SELECT summary, json_extract(field_layers, '$.summary') AS layer FROM outing WHERE id = ?",
    )
    .get(id) as { summary: string; layer: string };
  assert.equal(row.summary, replacements[0]?.after);
  // Still machine-derived, so still 'harvested'. Nothing here promotes a field.
  assert.equal(row.layer, "harvested");

  // Provenance: the register's attribution reaches the card's own source list, and the
  // sentence that was replaced is kept verbatim so the swap can be undone from the row.
  const ref = db
    .prepare(
      `SELECT source_kind, attribution, raw FROM source_ref
        WHERE subject_kind = 'outing' AND subject_id = ?`,
    )
    .get(id) as { source_kind: string; attribution: string; raw: string };
  assert.equal(ref.source_kind, DENKMAL_SOURCE_KIND);
  assert.equal(ref.attribution, DENKMAL_ATTRIBUTION);
  assert.equal((JSON.parse(ref.raw) as { replacedSummary: string }).replacedSummary, WIKI_STUB);
});

test("running it twice is a no-op: what it wrote is no longer contentless", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(WILDENAU_INFO);

  const first = await replaceVanishedStubs(db, { apply: true });
  const written = summaryOf(id);
  const second = await replaceVanishedStubs(db, { apply: true });
  assert.equal(first.stats.replaced, 1);
  assert.equal(second.stats.replaced, 0);
  assert.equal(summaryOf(id), written);
});

test("a summary the family typed is never touched, however good the record is", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "human");
  seedRecord(WILDENAU_INFO);

  const { stats } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.contentless, 0);
  assert.equal(stats.replaced, 0);
  assert.equal(summaryOf(id), WIKI_STUB);
});

test("a substantive stub is never even asked", async () => {
  const substantive =
    "Die abgegangene Höhenburg Habsberg liegt auf einem 709,2 m hohen Bergkegel. Von der um " +
    "1600 zerstörten Anlage sind noch Wall- und Schuttreste erhalten.";
  const id = makeOuting("Burg Habsberg", substantive, "harvested");
  seedRecord(WILDENAU_INFO);

  const { stats } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.contentless, 0);
  assert.equal(stats.queried, 0);
  assert.equal(stats.replaced, 0);
  assert.equal(summaryOf(id), substantive);
});

test("a record that says the remains are gone leaves the stub in place", async () => {
  const id = makeOuting("Burg Hohloch", WIKI_STUB, "harvested");
  seedRecord(
    "Mittelalterliche Burg Hohloch\rAuf der südlichen Kuppe des Hohloch stand im Mittelalter " +
      "eine kleine Burganlage. Spuren der Befestigung - besonders Wall und Graben - sind " +
      "heute im Gelände nicht mehr sichtbar.",
  );

  const { stats, kept } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.contentless, 1);
  assert.equal(stats.saysRemainsAreGone, 1);
  assert.equal(stats.replaced, 0);
  assert.equal(kept[0]?.reason, "the record says the remains are gone");
  assert.equal(summaryOf(id), WIKI_STUB);
});

test("no record on the spot is not a reason to clear the stub", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(null);

  const { stats } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.noRecord, 1);
  assert.equal(stats.replaced, 0);
  assert.equal(summaryOf(id), WIKI_STUB);
});

test("a record too long for a card does not reach one on its own", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  // Real prose about real remains, just past the 600-character ceiling. It can only get onto a
  // card through a compression a dry run computed and a reader approved; on its own the length
  // gate stands and the stub stays.
  seedRecord(
    "Mittelalterliche Burg Wildenau\rAuf einem Bergsporn liegen im Wald die Überreste der " +
      "Burg. ".padEnd(660, "Die Anlage ist von einem Graben umgeben. "),
  );

  const { stats } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.tooLongToStore, 1);
  assert.equal(stats.replaced, 0);
  assert.equal(summaryOf(id), WIKI_STUB);
});

// --- the anti-paraphrase rule ---------------------------------------------------------------

/**
 * `ungroundedWords` is the only thing standing between a model and a card, so it is pinned on
 * both sides: what it must let through, and what it must catch.
 */

test("a noun the record buries at the end of a compound is grounded", () => {
  // German puts the noun last, so a compression that says `Graben` where the record wrote
  // `Halsgraben` has invented nothing. This is the case that made a naive word-set rule
  // reject 22 of 26 real compressions.
  assert.deepEqual(
    ungroundedWords(
      "Die Anlage ist nach Osten durch einen Halsgraben und einen Ringwall gesichert.",
      "Die Anlage ist nach Osten durch einen Graben und einen Wall gesichert.",
    ),
    [],
  );
});

test("a noun the record never used is caught, which is the whole point", () => {
  // The failure being prevented, in one word: a card that sends a family to look for a ditch
  // the register never mentioned.
  assert.deepEqual(
    ungroundedWords(
      "Auf dem Bergsporn liegen die Überreste der Burg.",
      "Auf dem Bergsporn liegen die Überreste der Burg mit einem Halsgraben.",
    ),
    ["halsgraben"],
  );
});

test("a number that is not in the record verbatim is caught, rounding included", () => {
  // "ca. 45 x 20 m" is what a family plans around. A model that rounds it has asserted.
  assert.deepEqual(
    ungroundedWords("Die Anlage ist ca. 45 x 20 m groß.", "Die Anlage ist ca. 50 m groß."),
    ["50"],
  );
});

test("a capital that only opens a sentence is judged as the word it is, not as a noun", () => {
  // `Erhalten` here is a participle wearing a capital because it starts the sentence. Treating
  // it as a noun would demand it appear capitalised in the record, which it does not.
  assert.deepEqual(
    ungroundedWords(
      "Von der Burg haben sich Mauerreste erhalten.",
      "Erhalten sind Mauerreste der Burg.",
    ),
    [],
  );
});

// --- the register's own idiom for "and now there is nothing there" --------------------------

test("remains that have VANISHED are the remains being gone, not remains", () => {
  // Outing 831 `Burg Möhringen`, verbatim. Every remains word in the record is past tense and
  // the last clause is what says so; without this the row read as the best candidate in the
  // whole pass and the compression of it kept only the buried-finds boilerplate.
  assert.equal(
    noRemainsReason(
      'Bis um 1970 waren immerhin "in den Baumgärten beiderseits der Burgstraße noch flache ' +
        'Wälle" sowie "Grabenreste" sichtbar; heute sind diese Geländespuren verschwunden.',
    ),
    "the record says the remains are gone",
  );
});

test("a castle that vanishes from the CHARTERS has not vanished from the ground", () => {
  // Five of the six sentences using the word in 1468 cached records are this, which is why the
  // rule wants a remains noun in front of it rather than the bare verb.
  assert.equal(
    noRemainsReason(
      "Die Burg verschwindet aus den Urkunden. Von der Ringmauer sind noch Reste erhalten.",
    ),
    null,
  );
});

// --- the compression cache, which is what lets a dry run make a promise ----------------------

/**
 * Put a compression in the cache the way an approved dry run would have left it.
 *
 * Keyed on the READABLE record rather than the raw WMS blob, because that is the text the
 * stage compresses: `readableInfo` has already folded the carriage return into a colon and
 * stripped the register's standing note about future excavations by the time a model sees it.
 */
function seedCompression(raw: string, output: string): void {
  const source = readableInfo(raw);
  db.prepare(
    `INSERT INTO model_cache (key, purpose, label, model, source, output, created_at)
     VALUES (?, 'denkmal-vanished/compress', 'test', 'test-model', ?, ?, ?)`,
  ).run(compressionKey(source), source, output, nowIso());
}

/** A real record, just past the 600-character ceiling, that genuinely describes remains. */
const LONG_RECORD =
  "Mittelalterliche Burg Wildenau\rAuf einem Bergsporn zwischen Neckar- und Reichenbachtal " +
  "liegen im Wald die Überreste der mittelalterlichen Burg Wildenau. Die trapezförmige, ca. " +
  "45 x 20 m große Anlage ist nach Westen und Osten durch zwei noch etwa 5 m breite und tiefe " +
  "Gräben von der Umgebung abgeschnitten. Im Westteil des Burgplateaus deutet ein annähernd " +
  "quadratischer Hügel den Standort eines steinernen Burgturms an. Nordwestlich davon " +
  "verweist eine längliche Grube auf ein hier abgegangenes Gebäude mit Keller. Die Burg " +
  "dürfte um 1200 als Sitz der Herren von Wildenau errichtet worden sein, die in Diensten der " +
  "Pfalzgrafen von Tübingen standen.";

const SHORT_ENOUGH =
  "Im Wald auf einem Bergsporn zwischen Neckar- und Reichenbachtal liegen die Überreste der " +
  "um 1200 errichteten Burg Wildenau. Die Anlage ist durch zwei Gräben abgeschnitten.";

test("--apply with nothing cached skips the row rather than asking a model", async () => {
  // The asymmetry that makes the dry run a promise instead of an estimate: --apply reads what
  // was approved or refuses, so running it first is a no-op rather than a surprise. Nothing
  // here can reach a model — there is no server in a unit test — and that is the assertion.
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(LONG_RECORD);

  const { stats } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.notCached, 1);
  assert.equal(stats.replaced, 0);
  assert.equal(summaryOf(id), WIKI_STUB);
});

test("--apply writes the cached compression verbatim, and says which model made it", async () => {
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(LONG_RECORD);
  seedCompression(LONG_RECORD, SHORT_ENOUGH);

  const { stats, replacements } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.compressed, 1);
  assert.equal(stats.compressionsFromCache, 1);
  assert.equal(summaryOf(id), SHORT_ENOUGH);
  assert.equal(replacements[0]?.compressedBy, "test-model");
  // The full record is kept beside the shortened text, so a reader can check the shortening
  // against the register without refetching it.
  assert.equal(replacements[0]?.record, readableInfo(LONG_RECORD));
});

test("a compression struck out by hand keeps the stub and is never asked again", async () => {
  // The veto exists for the fault no code check can see: `Burg Mündelstein`'s compression used
  // only the record's own words and still moved the castle off its spur. A rejection is stored
  // rather than deleted precisely so the next run cannot recompute the same text.
  const id = makeOuting("Burg Wildenau", WIKI_STUB, "harvested");
  seedRecord(LONG_RECORD);
  seedCompression(LONG_RECORD, SHORT_ENOUGH);

  const struck = rejectCompression(db, readableInfo(LONG_RECORD), "moves it off the spur");
  assert.equal(struck?.output, SHORT_ENOUGH);

  const { stats } = await replaceVanishedStubs(db, { apply: true });
  assert.equal(stats.compressionRejected, 1);
  assert.equal(stats.compressed, 0);
  assert.equal(summaryOf(id), WIKI_STUB);
});

test("striking out a record nothing was cached for changes nothing and says so", () => {
  assert.equal(rejectCompression(db, readableInfo(LONG_RECORD), "no reason needed"), null);
});
