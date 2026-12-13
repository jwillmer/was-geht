import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { MAX_IMAGES_PER_OUTING, MIN_IMAGES_PER_OUTING } from "./stages/photos.ts";
import { urlHash } from "../lib/http.ts";
import {
  imagesOf,
  isNamedAuthor,
  itemUrl,
  mergeCopies,
  normalizeImageUrl,
  poolKey,
  searchPois,
  textOf,
  toRecord,
} from "./sources/destination-one.ts";
import { looksEnglish } from "./stages/harvest-destination-one.ts";
import { fillDestinationOneCards, trimToSentence } from "./stages/destination-one-cards.ts";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let db: Db;
beforeEach(() => {
  db = freshDb();
});

/** A record shaped exactly like the pool's, with only the fields a test cares about set. */
const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  global_id: "AAA111",
  title: "Grillstelle Hoheäcker",
  type: "POI",
  categories: ["Campfire site"],
  geo: { main: { latitude: 48.4, longitude: 9.05 } },
  texts: [{ rel: "teaser", type: "text/plain", value: "Grillstelle inmitten der Natur." }],
  attributes: [{ key: "license", value: "CC-BY" }],
  addresses: [{ rel: "author", name: "Stadt Mössingen Tourismus" }],
  source: { value: "opentourism.net" },
  media_objects: [],
  ...over,
});

// ---------------------------------------------------------------- the admission gate

test("a category we recognise admits the place, and names it in our own taxonomy", () => {
  const r = toRecord(item());
  assert.ok(r);
  assert.deepEqual(r.kinds, ["bbq"]);
  assert.equal(r.title, "Grillstelle Hoheäcker");
  assert.equal(r.text, "Grillstelle inmitten der Natur.");
});

test("the commercial two thirds of the pool is refused by having no kind at all", () => {
  // Every one of these is a real record from inside the 60 km box. They are refused because
  // nothing in `POOL_CATEGORY_KIND` claims them, not by a blacklist — the noise is
  // open-ended and a whitelist fails closed on the category nobody has seen yet.
  for (const categories of [
    ["E-Bike Rental"],
    ["Parking"],
    ["Coffee House"],
    ["Direct Marketers"],
    ["Railway Station"],
    ["Event Organizer / Travel Agent"],
    ["Town Hall"],
    ["Something Nobody Has Mapped Before"],
    [],
  ]) {
    assert.equal(toRecord(item({ categories })), null, categories.join(","));
  }
});

test("a viewpoint is deliberately not a place, because the bucket holds benches", () => {
  // 94 records carry `Viewpoint`, among them "Aussichtsbank Leisabühl", "Bank Ettenfeld" and
  // three "Selfie-Point"s. A viewpoint is SUPPORTING in our taxonomy and nothing reads a
  // supporting row from this table, so admitting them would write rows for nobody.
  assert.equal(toRecord(item({ categories: ["Viewpoint"] })), null);
  assert.equal(toRecord(item({ categories: ["Historical Site"] })), null);
});

test("a record with no position is refused rather than placed at the origin", () => {
  assert.equal(toRecord(item({ geo: { main: { latitude: null, longitude: null } } })), null);
  assert.equal(toRecord(item({ geo: {} })), null);
  assert.equal(toRecord(item({ title: "   " })), null);
});

test("the distance is computed here, because the API's own two numbers cannot be trusted", () => {
  // `distance` upstream is advisory (170 of 1 501 records came back beyond a 60 km ask) and
  // `calc_distance` disagrees with the great-circle distance on 707 of them.
  const r = toRecord(item({ geo: { main: { latitude: 48.4831, longitude: 9.2522 } } }));
  assert.ok(r);
  assert.equal(r.distanceM, 0); // Eningen itself
});

// ---------------------------------------------------------------- images

const media = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  rel: "default",
  url: "http://img.oastatic.com/img/42293944/.jpg",
  type: "image/jpeg",
  source: "Walter Biselli",
  license: "CC-BY-SA",
  id: "42293944",
  value: "Schloss Lichtenstein",
  ...over,
});

test("a photograph needs a licence AND a named photographer, or it is declined", () => {
  assert.equal(imagesOf({ media_objects: [media()] }).length, 1);
  // 44 of the pool's 1 967 images have an empty `source`. `rights = 'free'` is a claim about
  // both, so a blank credit is a refusal rather than a row with a hole in it.
  assert.equal(imagesOf({ media_objects: [media({ source: "" })] }).length, 0);
  assert.equal(imagesOf({ media_objects: [media({ source: "   " })] }).length, 0);
  assert.equal(imagesOf({ media_objects: [media({ license: undefined })] }).length, 0);
});

test("a stock library is not a photographer, whatever licence the record claims", () => {
  // The alarming one, and a real row: a municipality published a LICENSED Shutterstock image,
  // asset number and all, under a CC-BY-SA declaration it cannot make. We cannot tell that
  // apart from a genuine free-stock picture mislabelled, so both go (ADR 0002).
  for (const source of [
    "Shutterstock 132711494, Stadt Sigmaringen / Shutterstock 132711494",
    "Pixabay, Pixabay",
    "Adobe Stock, Adobe Stock",
    "AdobeStock, AdobeStock",
    "iStock",
  ]) {
    assert.equal(imagesOf({ media_objects: [media({ source })] }).length, 0, source);
  }
  // A person or an organisation is still a credit, including one that merely mentions a town.
  for (const source of [
    "Jana Remensperger, Stadtverwaltung Sigmaringen",
    "Achim Mende, Achim Mende",
    "Loßburg Information",
    "Remstal Tourismus e.V.",
  ]) {
    assert.equal(imagesOf({ media_objects: [media({ source })] }).length, 1, source);
  }
});

test("a credit that is really the rest of the licence string is refused, not reassembled", () => {
  // `license` is "CC-BY" and `source` starts "-SA 4.0 …": one field split across two, so both
  // are wrong. Rebuilding it would mean guessing where the licence stops and the name starts,
  // and writing a licence the record never stated.
  const imgs = imagesOf({
    media_objects: [
      media({ license: "CC-BY", source: "-SA 4.0 Ulm/Neu-Ulm Touristik GmbH, Johannes Gloeggler" }),
    ],
  });
  assert.equal(imgs.length, 0);
  assert.equal(isNamedAuthor("-SA 4.0 WTO Fotostudio"), false);
  assert.equal(isNamedAuthor("CC-BY-SA 4.0"), false);
  assert.equal(isNamedAuthor("Byron Schmidt"), true); // starts with "By" but is not "by"
});

test("only the roles that are photographs of the place, and only images", () => {
  assert.equal(imagesOf({ media_objects: [media({ rel: "imagegallery" })] }).length, 1);
  assert.equal(imagesOf({ media_objects: [media({ rel: "socialmedia" })] }).length, 0);
  assert.equal(imagesOf({ media_objects: [media({ rel: "booking" })] }).length, 0);
  assert.equal(imagesOf({ media_objects: [media({ type: "application/pdf" })] }).length, 0);
});

test("an unexpected host is refused, and http is upgraded to the https it redirects to", () => {
  assert.equal(
    normalizeImageUrl("http://img.oastatic.com/img/1/.jpg"),
    "https://img.oastatic.com/img/1/.jpg",
  );
  assert.equal(normalizeImageUrl("https://dam.destination.one/1/a/b.jpg"), "https://dam.destination.one/1/a/b.jpg");
  // Same argument as `isWikimediaHosted` in the clustering promotion: a `rights = 'free'`
  // row claims we know where the file is, and we have only checked these three hosts.
  assert.equal(normalizeImageUrl("https://mapio.net/whatever.jpg"), null);
  assert.equal(normalizeImageUrl("ftp://img.oastatic.com/x.jpg"), null);
  assert.equal(normalizeImageUrl("not a url"), null);
});

test("one file listed twice on a record is stored once", () => {
  const imgs = imagesOf({ media_objects: [media(), media({ rel: "imagegallery" })] });
  assert.equal(imgs.length, 1);
});

// ---------------------------------------------------------------- text

test("the teaser wins over the details, because a teaser is a description", () => {
  const t = textOf({
    texts: [
      { rel: "details", type: "text/plain", value: "Opening times, prices, how to get here." },
      { rel: "teaser", type: "text/plain", value: "Eine malerische Schlucht." },
      { rel: "teaser", type: "text/html", value: "<p>Eine malerische Schlucht.</p>" },
    ],
  });
  assert.equal(t, "Eine malerische Schlucht.");
});

test("a punctuation mark is not a description", () => {
  // Real: "playground Salmendingen" ships the teaser "-", and it reached a card as its whole
  // description. NULL reads honestly in the app; "-" reads as a bug.
  assert.equal(textOf({ texts: [{ rel: "teaser", type: "text/plain", value: "-" }] }), null);
  assert.equal(textOf({ texts: [{ rel: "teaser", type: "text/plain", value: "   ...  " }] }), null);
  assert.equal(textOf({ texts: [{ rel: "teaser", type: "text/plain", value: "Kurz." }] }), null);
  // A short teaser that still says something is kept.
  assert.equal(
    textOf({ texts: [{ rel: "teaser", type: "text/plain", value: "Grillstelle im Wald." }] }),
    "Grillstelle im Wald.",
  );
});

test("a teaser too thin to be a description falls through to the details", () => {
  assert.equal(
    textOf({
      texts: [
        { rel: "teaser", type: "text/plain", value: "-" },
        { rel: "details", type: "text/plain", value: "Nur zu Fuß über Wanderwege erreichbar." },
      ],
    }),
    "Nur zu Fuß über Wanderwege erreichbar.",
  );
});

test("with no teaser the details are used, and HTML never is", () => {
  assert.equal(
    textOf({ texts: [{ rel: "details", type: "text/plain", value: "Nur zu Fuß erreichbar heute." }] }),
    "Nur zu Fuß erreichbar heute.",
  );
  assert.equal(textOf({ texts: [{ rel: "teaser", type: "text/html", value: "<p>x</p>" }] }), null);
  assert.equal(textOf({ texts: [] }), null);
});

test("English descriptions are counted, never refused", () => {
  assert.equal(looksEnglish("playground directly at Bürgerhaus in the middle of Hörschwag."), true);
  assert.equal(looksEnglish("Die Grillstelle mit schöner Aussicht befindet sich am Waldrand."), false);
});

test("a summary is cut at a sentence, never mid-word", () => {
  const three = "Erste Sache hier. Zweite Sache dort. Dritte Sache nirgends.";
  assert.equal(trimToSentence(three, 1000), three);
  assert.equal(trimToSentence(three, 30), "Erste Sache hier.");
  // A first sentence longer than the cap is kept whole: the alternative is no description at
  // all for a place whose source did describe it.
  assert.equal(trimToSentence("Ein sehr langer erster Satz ohne Ende in Sicht. Danach.", 10),
    "Ein sehr langer erster Satz ohne Ende in Sicht.");
  assert.equal(trimToSentence("   ", 100), null);
});

// ---------------------------------------------------------------- the pool's own duplicates

test("the same record from two channels is one place", () => {
  // 252 of the 1 501 titles appear more than once: several channels carry one municipality's
  // data and each copy gets its own `global_id`, so `upsertPoi` would happily store both.
  const a = toRecord(item({ global_id: "AAA" }));
  const b = toRecord(item({ global_id: "BBB" }));
  assert.ok(a && b);
  assert.equal(poolKey(a), poolKey(b));
  // A different place at the same coordinate is still a different place.
  const c = toRecord(item({ global_id: "CCC", title: "Grillstelle Filsenberg" }));
  assert.ok(c);
  assert.notEqual(poolKey(a), poolKey(c));
});

test("merging two copies keeps the smallest id and the union of what they carry", () => {
  // The identity must not depend on the CONTENT, or tightening a gate moves it to another
  // `global_id`, `upsertPoi` writes a second row, and the first sits in `poi` forever holding
  // the ungated payload while still anchoring its outing. That happened.
  const withImage = toRecord(
    item({ global_id: "ZZZ", media_objects: [media()], texts: [] }),
  );
  const withText = toRecord(item({ global_id: "AAA" }));
  assert.ok(withImage && withText);

  for (const [x, y] of [
    [withImage, withText],
    [withText, withImage],
  ] as const) {
    const merged = mergeCopies(x, y);
    assert.equal(merged.globalId, "AAA", "the smallest id is the identity, whatever it holds");
    assert.equal(merged.images.length, 1, "and the union of the images comes with it");
    assert.equal(merged.text, "Grillstelle inmitten der Natur.");
  }
});

test("merging never stores one file twice", () => {
  const a = toRecord(item({ global_id: "AAA", media_objects: [media()] }));
  const b = toRecord(item({ global_id: "BBB", media_objects: [media()] }));
  assert.ok(a && b);
  assert.equal(mergeCopies(a, b).images.length, 1);
});

// ---------------------------------------------------------------- the search

/** Seed `fetch_cache` so the search reads a fixture instead of the network. */
function seedPage(radiusM: number, offset: number, body: unknown): void {
  const url =
    `https://meta.et4.de/rest.ashx/search/ET2014A.json/?experience=open-data&type=POI` +
    `&limit=250&offset=${offset}&latitude=48.4831&longitude=9.2522&distance=${radiusM}`;
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body) VALUES (?, ?, ?, 200, ?)`,
  ).run(urlHash(url, ""), url, nowIso(), JSON.stringify(body));
}

test("a record the API sends beyond the radius it was asked for is dropped", async () => {
  // The parameter is advisory upstream, so the filter is ours. Frankfurt is well outside a
  // 60 km box and the API is perfectly capable of returning it.
  seedPage(60_000, 0, {
    overallcount: 2,
    items: [
      item({ global_id: "NEAR", title: "Grillstelle Nah" }),
      item({
        global_id: "FAR",
        title: "Grillstelle Weit",
        geo: { main: { latitude: 50.11, longitude: 8.68 } },
      }),
    ],
  });

  const { records, stats } = await searchPois(db, { radiusM: 60_000 });
  assert.equal(stats.pages, 1);
  assert.equal(stats.returned, 2);
  assert.equal(stats.beyondRadius, 1);
  assert.deepEqual(records.map((r) => r.title), ["Grillstelle Nah"]);
});

test("paging stops at overallcount rather than running until the API says stop", async () => {
  seedPage(60_000, 0, {
    overallcount: 2,
    items: [item({ global_id: "A", title: "Grillstelle A" })],
  });
  seedPage(60_000, 1, {
    overallcount: 2,
    items: [item({ global_id: "B", title: "Grillstelle B" })],
  });
  const { records, stats } = await searchPois(db, { radiusM: 60_000 });
  assert.equal(stats.pages, 2);
  assert.deepEqual(records.map((r) => r.title).sort(), ["Grillstelle A", "Grillstelle B"]);
});

// ---------------------------------------------------------------- filling the card

/** An outing anchored on one destination.one POI, which is the only shape the stage reads. */
function seedAnchoredOuting(
  tags: Record<string, unknown>,
  outing: { summary?: string | null; fieldLayers?: Record<string, string> } = {},
): number {
  const now = nowIso();
  const poi = db
    .prepare(
      `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                        is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
       VALUES ('destination_one', 'GID1', 'Grillstelle Hoheäcker', 'grillstelle hoheaecker',
               48.4, 9.05, 'u0v0abc', 'bbq', 1, ?, 'CC-BY', 'Stadt Mössingen', ?, ?)
       RETURNING id`,
    )
    .get(JSON.stringify(tags), now, now) as { id: number };
  const outingRow = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           summary, field_layers, created_at, updated_at)
       VALUES ('g-h', 'Grillstelle Hoheäcker', 'grillstelle hoheaecker', 48.4, 9.05,
               'u0v0abc', 'candidate', 'anchor', ?, ?, ?, ?)
       RETURNING id`,
    )
    .get(
      outing.summary ?? null,
      JSON.stringify(outing.fieldLayers ?? {}),
      now,
      now,
    ) as { id: number };
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(outingRow.id, poi.id);
  return outingRow.id;
}

const IMAGES = [
  { id: "1", url: "https://img.oastatic.com/img/1/.jpg", author: "A. Fock", licence: "CC-BY-SA", caption: null },
  { id: "2", url: "https://img.oastatic.com/img/2/.jpg", author: "A. Fock", licence: "CC-BY-SA", caption: null },
  { id: "3", url: "https://img.oastatic.com/img/3/.jpg", author: "A. Fock", licence: "CC-BY-SA", caption: null },
  { id: "4", url: "https://img.oastatic.com/img/4/.jpg", author: "A. Fock", licence: "CC-BY-SA", caption: null },
];

test("the anchor's own text and pictures land on the card, credited", () => {
  const id = seedAnchoredOuting({
    dest_one_text: "Grillstelle inmitten der Natur. Nur zu Fuß erreichbar.",
    dest_one_images: JSON.stringify(IMAGES),
    dest_one_author: "Stadt Mössingen Tourismus",
  });

  const stats = fillDestinationOneCards(db);
  assert.equal(stats.considered, 1);
  assert.equal(stats.summariesWritten, 1);

  const o = db.prepare("SELECT summary, field_layers FROM outing WHERE id = ?").get(id) as {
    summary: string;
    field_layers: string;
  };
  assert.match(o.summary, /^Grillstelle inmitten der Natur\./);
  assert.equal(JSON.parse(o.field_layers).summary, "harvested");

  // All four, not three. Three is the floor a card must reach, not the number it stops at:
  // the record offered four credited pictures in the response we had already paid for, and
  // discarding one of them would have bought nothing. `MAX_IMAGES_PER_OUTING` is the ceiling
  // that actually truncates, and it is well above four.
  const imgs = db
    .prepare("SELECT tier, licence, author, rights, distance_m FROM image WHERE outing_id = ?")
    .all(id) as Array<Record<string, unknown>>;
  assert.equal(imgs.length, 4);
  assert.ok(imgs.length >= MIN_IMAGES_PER_OUTING && imgs.length <= MAX_IMAGES_PER_OUTING);
  for (const i of imgs) {
    assert.equal(i["tier"], "destination_one");
    assert.equal(i["rights"], "free");
    assert.equal(i["licence"], "CC-BY-SA");
    assert.equal(i["author"], "A. Fock");
    // NULL here is clustering's signature and `photos:repair` reads it as one. The picture
    // belongs to the record the outing IS, so the honest distance is zero.
    assert.equal(i["distance_m"], 0);
  }

  // The provenance of the text is recorded, not just the text.
  const ref = db
    .prepare("SELECT source_kind, licence, attribution, url FROM source_ref WHERE subject_kind='outing' AND subject_id=?")
    .get(id) as Record<string, unknown>;
  assert.equal(ref["source_kind"], "destination_one");
  assert.equal(ref["licence"], "CC-BY");
  assert.equal(ref["attribution"], "Stadt Mössingen Tourismus");
  assert.equal(ref["url"], itemUrl("GID1"));
});

test("a summary the family wrote is never overwritten", () => {
  const id = seedAnchoredOuting(
    { dest_one_text: "Die Tourismusbroschüre sagt etwas anderes." },
    { summary: "Wir waren da, es war matschig.", fieldLayers: { summary: "human" } },
  );
  const stats = fillDestinationOneCards(db);
  assert.equal(stats.summariesWritten, 0);
  assert.equal(stats.summaryAlreadySet, 1);
  const o = db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string };
  assert.equal(o.summary, "Wir waren da, es war matschig.");
});

test("running twice stores nothing twice", () => {
  const id = seedAnchoredOuting({
    dest_one_text: "Grillstelle inmitten der Natur.",
    dest_one_images: JSON.stringify(IMAGES.slice(0, 2)),
  });
  fillDestinationOneCards(db);
  const second = fillDestinationOneCards(db);
  assert.equal(second.imagesWritten, 0);
  assert.equal(second.summariesWritten, 0);
  const n = db.prepare("SELECT count(*) n FROM image WHERE outing_id = ?").get(id) as { n: number };
  assert.equal(n.n, 2);
});

test("a record with nothing to give writes nothing, which is the correct answer", () => {
  const id = seedAnchoredOuting({});
  const stats = fillDestinationOneCards(db);
  assert.equal(stats.noText, 1);
  assert.equal(stats.noUsableImage, 1);
  const o = db.prepare("SELECT summary FROM outing WHERE id = ?").get(id) as { summary: string | null };
  assert.equal(o.summary, null);
});

test("an outing anchored on OSM is not reachable from here at all", () => {
  const now = nowIso();
  const poi = db
    .prepare(
      `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                        is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
       VALUES ('osm', 'node/1', 'Burg Andeck', 'burg andeck', 48.4, 9.05, 'u0v0abc', 'castle',
               1, '{}', 'ODbL', 'OSM', ?, ?) RETURNING id`,
    )
    .get(now, now) as { id: number };
  const o = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           field_layers, created_at, updated_at)
       VALUES ('b-a', 'Burg Andeck', 'burg andeck', 48.4, 9.05, 'u0v0abc', 'candidate',
               'anchor', '{}', ?, ?) RETURNING id`,
    )
    .get(now, now) as { id: number };
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(o.id, poi.id);

  assert.equal(fillDestinationOneCards(db).considered, 0);
});

test("a malformed images tag costs one card, not the run", () => {
  seedAnchoredOuting({ dest_one_text: "Da.", dest_one_images: "{not json" });
  const stats = fillDestinationOneCards(db);
  assert.equal(stats.summariesWritten, 1);
  assert.equal(stats.noUsableImage, 1);
});
