import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import {
  commonsPointers,
  germanArticleTitle,
  harvestTagPhotos,
  pointerNamesPlace,
} from "./photos-tags.ts";
import { titleMentionsPlace, titleNamesPlace, searchName } from "./photos.ts";

/**
 * The gate, pinned against the tags that are actually in the database.
 *
 * Every case below was read out of the live `poi` table before this stage was written, which
 * is the only reason to trust it: a mapper's pointer is evidence and not proof, and the
 * refusals here are the ones that were caught pointing somewhere else. If a future change
 * makes any of these accept, it has re-opened a hole somebody already fell into.
 */

test("a pointer that names the place is accepted", () => {
  for (const [pointer, outing] of [
    ["Burg Habsberg", "Burg Habsberg"],
    ["Ruine Wielandstein", "Ruine Wielandstein"],
    ["Zollernschloss (Balingen)", "Zollernschloss Balingen"],
    ["Sieben-Täler-Höhle", "Sieben-Täler-Höhle"],
    ["File:Burg Genkingen img7343 01.JPG", "Burg Genkingen"],
  ] as const) {
    assert.ok(titleNamesPlace(pointer, outing), `${outing} <- ${pointer}`);
  }
});

test("the pointers that were caught naming something else are refused", () => {
  // Each of these is a real tag on a real anchor, and each would have put a plausible
  // photograph of the wrong thing on a card.
  for (const [pointer, outing] of [
    ["File:Deckel Schacht Blautopfhoehle 2.jpg", "Vetterhöhle"],
    ["Naturschutzgebiet Schopflochberg", "Burg Littstein"],
    ["Naturschutzgebiet Bürgle", "Frundsburg"],
    ["File:Wilhelma_Seelöwe_am_Felsenrand.jpg", "Burg Stein"],
    ["Blautopfhöhle", "Burg Blauenstein"],
    ["Bahnhofsturm_Stuttgart", "Neues Lusthaus Stuttgart"],
  ] as const) {
    assert.ok(!titleNamesPlace(pointer, outing), `${outing} <- ${pointer}`);
  }
});

test("wikimedia_commons is read as a file or as a category, including the bare forms", () => {
  assert.deepEqual(commonsPointers("File:Mauerreste Ehinger Burg.jpg"), [
    { kind: "file", title: "File:Mauerreste Ehinger Burg.jpg" },
  ]);
  assert.deepEqual(commonsPointers("Category:Burg Habsberg"), [
    { kind: "category", title: "Category:Burg Habsberg" },
  ]);
  // Underscores are the wiki's other spelling of a space; Commons treats them as the same.
  assert.deepEqual(commonsPointers("Category:Hotel_Silber"), [
    { kind: "category", title: "Category:Hotel Silber" },
  ]);
  // The one tag in the live data with no namespace at all. No extension, so: a category.
  assert.deepEqual(commonsPointers("Känzele (Naturschutzgebiet)"), [
    { kind: "category", title: "Category:Känzele (Naturschutzgebiet)" },
  ]);
  // A bare value that IS a filename.
  assert.deepEqual(commonsPointers("Habsberg.jpg"), [
    { kind: "file", title: "File:Habsberg.jpg" },
  ]);
  // OSM's multi-value separator.
  assert.deepEqual(
    commonsPointers("Category:Burg Teck;File:Teck 01.jpg").map((p) => p.kind),
    ["category", "file"],
  );
  assert.deepEqual(commonsPointers(null), []);
  assert.deepEqual(commonsPointers("  "), []);
});

test("both spellings of the wikipedia tag reach the same German article", () => {
  // OSM's spelling, and the Wikidata harvest's — 1 268 of the 2 595 values in the raw layer
  // are the URL form, so reading only the first would silently halve this route.
  assert.equal(germanArticleTitle("de:Burg Hohenurach"), "Burg Hohenurach");
  assert.equal(
    germanArticleTitle("https://de.wikipedia.org/wiki/Burg_Hohenurach"),
    "Burg Hohenurach",
  );
  assert.equal(
    germanArticleTitle("https://de.wikipedia.org/wiki/Sch%C3%B6nes%20Schloss"),
    "Schönes Schloss",
  );
  // A section anchor names part of an article, not a different article.
  assert.equal(
    germanArticleTitle("Stuttgart_Hauptbahnhof#Station_tower"),
    null,
    "no language prefix at all is not a German article",
  );
  assert.equal(germanArticleTitle("de:Stuttgart Hauptbahnhof#Turm"), "Stuttgart Hauptbahnhof");
  // Other languages are ignored rather than followed.
  assert.equal(germanArticleTitle("en:Hohenzollern Castle"), null);
  assert.equal(germanArticleTitle("https://en.wikipedia.org/wiki/Hohenzollern_Castle"), null);
  assert.equal(germanArticleTitle(null), null);
});

/**
 * The Wikidata P373 route, pinned against what it actually returned for the live anchors.
 *
 * The route reaches a Commons category from the `wikidata` tag instead of the
 * `wikimedia_commons` one, and the category's members are then trusted without a per-file
 * check — so this gate is the only thing standing between a card and twelve photographs of
 * somewhere else. Every value below is a real P373 read off the item a real anchor's tag
 * names. If a future change makes any of the refusals accept, that hole is open again.
 */
test("a P373 category that names the place is accepted", () => {
  for (const [category, outing] of [
    ["Naturschutzgebiet Wendelstein (Eningen unter Achalm)", "Wendelstein"],
    ["Villa Rustica (Nürtingen-Oberensingen)", "Villa Rustica Oberensingen"],
    ["Große Heuneburg (Upflamör)", "Große Heuneburg"],
    ["Naturschutzgebiet Teufelsloch-Kaltenwang", "Teufelsloch-Kaltenwang"],
    ["Schauwerk Sindelfingen", "SCHAUWERK Sindelfingen"],
  ] as const) {
    assert.ok(titleNamesPlace(category, outing), `${outing} <- Category:${category}`);
  }
});

test("a P373 category naming the notable thing NEXT to the anchor is refused", () => {
  // A clustered anchor's `wikidata` tag routinely names the neighbour rather than the place,
  // and P373 then hands back a category of the neighbour. Twelve of the seventeen refusals in
  // the measured sample of 80 were this shape.
  for (const [category, outing] of [
    ["Killesbergturm", "Streichelzoo"],
    ["Strafvollzugsmuseum Ludwigsburg", "Großvoliere / Sardischer Garten"],
    ["Motorworld Region Stuttgart", "Wichtel"],
    ["Museum am Löwentor", "Naturkundemuseum"],
    ["Saint Remigius Church (Merklingen, Weil der Stadt)", "Kirchenburg"],
    ["Silcher-Museum", "Schnaiter Schloß"],
  ] as const) {
    assert.ok(!titleNamesPlace(category, outing), `${outing} <- Category:${category}`);
  }
});

test("the loose gate is not usable on a category, and this is why", () => {
  // `titleMentionsPlace` would admit six more of the 80. Two are right, one is arguable, and
  // three are a category of something else that merely shares a word — and a category brings
  // up to twelve files, so a wrong one is not one wrong picture but a wrong card. Measured,
  // and the reason `titleNamesPlace` is the gate on this route.
  for (const [category, outing] of [
    ["Spielplatz Amselweg (Sindelfingen)", "SCHAUWERK Sindelfingen"],
    ["Torfelsen (Neufra)", 'Höhle im Fels "Hänsel und Gretel"'],
    ["Serach", "Schloß Serach"],
  ] as const) {
    assert.ok(titleMentionsPlace(category, outing), `loose admits ${outing} <- ${category}`);
    assert.ok(!titleNamesPlace(category, outing), `strict refuses ${outing} <- ${category}`);
  }
});

/**
 * The member gate on the P373 route, pinned against the files the ungated version stored.
 *
 * A `wikimedia_commons` category is a mapper naming this object's pictures; a P373 category is
 * a Wikidata editor naming an ITEM's pictures, and the items this route reaches are mostly
 * protected areas — where membership says where the photograph was taken and not what it
 * shows. Both halves matter: the drops below are pictures of somewhere inside the reserve, and
 * the keeps are detail views the strict gate would have thrown away.
 */
test("a member of an AREA category that shows something else inside the area is dropped", () => {
  for (const [file, outing] of [
    ["File:170127 Bussard.jpg", "Am Rank (Röhmsee)"],
    ["File:Dammbau HRB Wuhrwiesen (August 2019).jpg", "Bühler Tal und Unterer Bürg"],
    ["File:Mistelbaum in Tübingen-Bühl 01.jpg", "Bühler Tal und Unterer Bürg"],
    ["File:Mühlhausen 4444, LSG und Stollen.JPG", "Unteres Feuerbachtal mit Hangwäldern und Umgebung"],
    ["File:Bolzplatz an der Ernst-Barlach-Straße Sindelfingen 01.jpg", "Spielplatz am Naturfreundehaus"],
  ] as const) {
    assert.ok(!titleMentionsPlace(file, outing), `${outing} <- ${file}`);
  }
});

test("a detail view inside the right category still gets through", () => {
  // Each of these fails `titleNamesPlace` and is a correct photograph of the place, which is
  // why the member gate on this route is the loose one and not the strict one.
  for (const [file, outing] of [
    ["File:S18Wielandstein01.jpg", "Tobeltal mit Mittagsfels und Wielandstein"],
    ["File:Der bronzezeitliche Menhir von Tübingen-Weilheim.jpg", "Weilheimer Menhir"],
    ["File:NSG Am Rank (Röhmsee) IMG 4311 by Vux.jpg", "Am Rank (Röhmsee)"],
    ["File:Schüle-See.jpg", "Grienwiesen (Schüle-See)"],
  ] as const) {
    assert.ok(titleMentionsPlace(file, outing), `${outing} <- ${file}`);
  }
});

// ── searchName: only OUR qualifier comes off ──────────────────────────────────────

test("the municipality qualifier is stripped, so a gate sees the name it was written for", () => {
  // `names:qualify` writes these so the family can tell eleven Grillplätze apart. To a gate,
  // "sonnenbuehl" is a ten-character non-generic word that would smuggle identity into a
  // common noun that has none.
  assert.equal(searchName("Grillplatz (Sonnenbühl)", "Sonnenbühl"), "Grillplatz");
  assert.equal(searchName("Märchenpfad (Hechingen)", "Hechingen"), "Märchenpfad");
  assert.equal(searchName("Grabhügel (Neustetten)", "Neustetten"), "Grabhügel");
});

test("a source-given parenthetical is NOT stripped — it is the identity", () => {
  // The regression this function exists to avoid. Blind stripping of every trailing
  // parenthesis breaks the `Grienwiesen (Schüle-See)` <- `File:Schüle-See.jpg` match that the
  // category test above pins, and loses the only distinctive word several names have.
  assert.equal(searchName("Grienwiesen (Schüle-See)", "Pfullingen"), "Grienwiesen (Schüle-See)");
  assert.equal(
    searchName("Burg Göffingen (Die alte Schlossmauer)", "Unlingen"),
    "Burg Göffingen (Die alte Schlossmauer)",
  );
  assert.equal(searchName("Burg Weiler (Bechingen)", "Riedlingen"), "Burg Weiler (Bechingen)");
});

test("the comparison folds the way German is actually typed", () => {
  // `Sonnenbuehl` and `Sonnenbühl` are the same town, and the qualifier is written from the
  // municipality column while the match runs through `normalizeName`.
  assert.equal(searchName("Grillplatz (Sonnenbühl)", "Sonnenbuehl"), "Grillplatz");
  assert.equal(searchName("Grillplatz (SONNENBÜHL)", "sonnenbühl"), "Grillplatz");
});

test("no municipality means nothing is stripped, which is the safe direction", () => {
  // A qualifier left on TIGHTENS a gate; removing a real word LOOSENS one, and loosening is
  // how a photograph of somewhere else reaches a card.
  assert.equal(searchName("Grillplatz (Sonnenbühl)", null), "Grillplatz (Sonnenbühl)");
  assert.equal(searchName("Grillplatz (Sonnenbühl)", ""), "Grillplatz (Sonnenbühl)");
});

test("an unqualified name is returned unchanged", () => {
  assert.equal(searchName("Pfullinger Sagenweg", "Pfullingen"), "Pfullinger Sagenweg");
  assert.equal(searchName("Nebelhöhle", "Sonnenbühl"), "Nebelhöhle");
});

test("only a TRAILING parenthetical counts, and only a whole one", () => {
  assert.equal(searchName("Burg (Pfullingen) Ruine", "Pfullingen"), "Burg (Pfullingen) Ruine");
  assert.equal(searchName("(Pfullingen)", "Pfullingen"), "(Pfullingen)");
});

/**
 * The spelling tolerance of the one-file routes (`file`, `p18`, `page`), pinned against the
 * pointers it was written for and the wrong pointers it must keep refusing. Every outing /
 * municipality / pointer triple below was read out of the seed DB.
 */
const gate = (pointer: string, outing: string, municipality: string): ReturnType<typeof pointerNamesPlace> =>
  pointerNamesPlace(pointer, searchName(outing, municipality));

test("a pointer one vowel off the outing's name is accepted, and marked as tolerated", () => {
  assert.equal(gate("File:ND_Birtenle_01.jpg", "Birtinle", "Rottenburg am Neckar"), "fuzzy");
  // Through P18. Here the OUTING is the misspelling, the file is right.
  assert.equal(
    gate("File:Katharinenlindenturm.jpg", "Katherinenlindenturm", "Esslingen am Neckar"),
    "fuzzy",
  );
});

test("a pointer the strict gate already accepts is reported exact, not tolerated", () => {
  assert.equal(gate("File:Burg Genkingen img7343 01.JPG", "Burg Genkingen", "Sonnenbühl"), "exact");
});

test("a bare category word plus the town is not a spelling difference, and stays refused", () => {
  // `searchName` strips `(Tübingen)`; what is left is `Freibad`, which identifies nothing.
  // Umlauts are not the problem: `normalizeName` already folds ü to ue on both sides.
  assert.equal(gate("File:Freibad-tuebingen.jpg", "Freibad (Tübingen)", "Tübingen"), null);
});

test("the wrong pointers measured on the seed DB are still refused", () => {
  for (const [pointer, outing, municipality] of [
    [
      "File:Landappbw 183259 1822 Weinbergshäuschen Wengertschützenhaus Plochingen.jpg",
      "Weinbergtürmle",
      "Plochingen",
    ],
    ["File:Schloßfelsen2.jpg", "Burg Tailfingen", "Albstadt"],
    ["File:Ruine Stetten.JPG", "Burg Hölnstein", "Burladingen"],
    ["File:Wildberg klostermuehle axb01.jpg", "Dominikanerinnenkloster Reutin", "Wildberg"],
    ["File:Deckel Schacht Blautopfhoehle 2.jpg", "Vetterhöhle", "Blaubeuren"],
    ["File:Wilhelma_Seelöwe_am_Felsenrand.jpg", "Burg Stein", "Stuttgart"],
  ] as const) {
    assert.equal(gate(pointer, outing, municipality), null, `${outing} <- ${pointer}`);
  }
});

test("near-misses that are two different places stay refused", () => {
  // Onset differs: two towns sixty kilometres apart, and two towns in the same county.
  assert.equal(pointerNamesPlace("File:Burg Eningen.jpg", "Burg Ehingen"), null);
  assert.equal(pointerNamesPlace("File:Kapelle Bisingen.jpg", "Kapelle Bissingen"), null);
  // The one letter falls inside a place-name ending.
  assert.equal(pointerNamesPlace("File:Burg Steinbach.jpg", "Burg Steinach"), null);
  assert.equal(pointerNamesPlace("File:Kapelle Altenberg.jpg", "Kapelle Altenburg"), null);
  // ... and inside one in the middle of a compound, not only at its end.
  assert.equal(pointerNamesPlace("File:Altenbergweg.jpg", "Altenburgweg"), null);
  // A short word must match exactly: `burg` vs `berg` is not tolerated.
  assert.equal(pointerNamesPlace("File:Berg Hohenneuffen.jpg", "Burg Hohenneuffen"), null);
  // Only ONE word may be tolerated per name.
  assert.equal(pointerNamesPlace("File:Birtenle Katharinenturm.jpg", "Birtinle Katherinenturm"), null);
  // A word shorter than seven characters gets no tolerance.
  assert.equal(pointerNamesPlace("File:Reuthin.jpg", "Reutin"), null);
});

test("the cross-outing accepts that killed plain one-edit tolerance stay refused", () => {
  // Each pair is an outing name and ANOTHER outing's Commons file from the seed DB, accepted by
  // one-edit-on-a-7-char-distinctive-word. The first kind was 76 of the 112.
  for (const [pointer, outing] of [
    ["File:Wimsener Höhle 01.jpg", "Im Höhlet"],
    ["File:Landappbw 203930 1824 Hauptgebäude eines römischen Gutshofs Pforzheim.jpg", "Römischer Gutshof"],
    ["File:Mauerrest Oberrommental.jpg", "Mauerreste"],
    ["File:Schloss Böbingen.jpg", "Schloss Böblingen"],
    ["File:Landappbw 251472 1818 Schloss Grafeneck Bei Gomadingen.jpg", "Schloss Gomaringen"],
    ["File:Burg Hornberg (1).jpg", "Burg Hornsberg"],
    ["File:Naturschutzgebiet Bei der Olgahöhe, Mössingen.jpg", "Olgahöhle"],
    ["File:Naturdenkmal Wackerstein.jpg", "Wackelstein"],
    ["File:Kernerturm-01.jpg", "Kernenturm"],
    ["File:Waldspielplatz Spatzensee Böblingen 03.jpg", "Waldspieplatz"],
    ["File:Stuttgart Engelburg.jpg", "Engelsburg"],
  ] as const) {
    assert.equal(pointerNamesPlace(pointer, outing), null, `${outing} <- ${pointer}`);
  }
});

test("only a vowel counts, so a right picture one consonant off is lost — the measured price", () => {
  assert.equal(pointerNamesPlace("File:Giraffe Wilhema Stuttgart.JPG", "Wilhelma"), null);
  assert.equal(pointerNamesPlace("File:Katharinenlindentrum.jpg", "Katharinenlindenturm"), null);
});

// --------------------------------------------------------------- the stat, end to end

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function outingWithPointer(db: Db, id: number, name: string, municipality: string, commons: string): void {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, municipality, status,
                         discovery, field_layers, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 'published', 'anchor', '{}', 30,
             '2026-01-01', '2026-01-01')`,
  ).run(id, `outing-${id}`, name, name.toLowerCase(), municipality);
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, lat, lon, geohash7, kind, is_anchor,
                      tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, 48.47, 9.23, 'u0v9xyz', 'attraction', 1, ?, 'ODbL-1.0', 'x',
             '2026-01-01', '2026-01-01')`,
  ).run(id, `id-${id}`, name, JSON.stringify({ wikimedia_commons: commons }));
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(id, id);
}

test("a run counts the pointers that passed only thanks to the tolerance", async (t) => {
  // Commons answers every lookup with no pages: nothing is stored, which keeps this a test of
  // the GATE's bookkeeping and not of the licence path, and nothing reaches the network.
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
  const db = freshDb();
  outingWithPointer(db, 1, "Birtinle", "Rottenburg am Neckar", "File:ND_Birtenle_01.jpg");
  outingWithPointer(db, 2, "Burg Genkingen", "Sonnenbühl", "File:Burg Genkingen img7343 01.JPG");
  outingWithPointer(db, 3, "Vetterhöhle", "Blaubeuren", "File:Deckel Schacht Blautopfhoehle 2.jpg");

  const stats = await harvestTagPhotos(db);
  assert.equal(stats.considered, 3);
  assert.equal(stats.acceptedFuzzy, 1);
  assert.equal(stats.rejectedName, 1);
  assert.equal(stats.stored, 0);
});
