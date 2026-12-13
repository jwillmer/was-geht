import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_MODELS, cloudUsable } from "../lib/ollama.ts";
import {
  GEO_LIMIT_M,
  hasDistinctiveName,
  imageSize,
  imageStem,
  isBoilerplate,
  isListicle,
  JUDGE_MODEL,
  nameCarriesMunicipality,
  nearestGeo,
  pageTitleNamesPlace,
  preferredRendition,
  readPage,
  varietyAlreadyHeld,
  verdictIsSamePlace,
  webResultNamesPlace,
} from "./stages/photos-web.ts";

/**
 * The web tier has no licence gate to hide behind — every picture it stores is somebody
 * else's, and shown to nobody. What stands in for that gate is
 * the name gate and the `rights` column: one decides whether a picture may represent a
 * place, the other whether it may ever leave the house. Both are pinned here.
 */

// ── the name gate ─────────────────────────────────────────────────────────────────

test("a page naming both the place and its municipality is accepted", () => {
  assert.ok(
    webResultNamesPlace(
      "Herbstwanderung zum Augstbergturm bei Trochtelfingen | Schwäbischer Albverein",
      "https://badurach.albverein.eu/events/herbstwanderung-zum-augstbergturm/",
      "Augstbergturm",
      "Trochtelfingen",
    ),
  );
});

test("the municipality alone is never enough — the village is not the place", () => {
  // The failure that cost the Commons stage ten deletions, in its web-search form: every
  // one of these pages is about the right village and about something else entirely.
  assert.ok(
    !webResultNamesPlace(
      "Turnierstraße in Plieningen und Pizzeria La-Taverna",
      "https://example.de/plieningen/pizzeria",
      "Burg Plieningen",
      "Stuttgart",
    ),
  );
  assert.ok(
    !webResultNamesPlace(
      "Die schönsten Wanderungen in Trochtelfingen",
      "https://www.outdooractive.com/de/wanderungen/trochtelfingen/",
      "Augstbergturm",
      "Trochtelfingen",
    ),
  );
});

test("the place alone is not enough either — the municipality has to be in the title", () => {
  // A Waldspielplatz page that never says which village. It is one of several hundred.
  assert.ok(
    !webResultNamesPlace(
      "Waldspielplatz — der schönste Spielplatz im Wald",
      "https://example.de/waldspielplatz",
      "Waldspielplatz",
      "Grafenberg",
    ),
  );
  // Naming it only in the URL does not count: a breadcrumb or a site section satisfies that
  // for free, on every page of the site.
  assert.ok(
    !webResultNamesPlace(
      "Waldspielplatz — der schönste Spielplatz im Wald",
      "https://example.de/grafenberg/waldspielplatz",
      "Waldspielplatz",
      "Grafenberg",
    ),
  );
});

test("a generic name plus its municipality in the title is accepted", () => {
  // "Waldspielplatz" identifies nothing; "Waldspielplatz Grafenberg" identifies one place,
  // and it is what the village itself calls it. The residual risk — a second Waldspielplatz
  // in the same village — is a different playground in the right wood, not a pizzeria.
  assert.ok(
    webResultNamesPlace(
      "Waldspielplatz Grafenberg",
      "https://www.spielplatztreff.de/spielplatz/waldspielplatz-grafenberg-in-grafenberg_12042",
      "Waldspielplatz",
      "Grafenberg",
    ),
  );
});

test("a word the page omits sinks the match, plural included", () => {
  // "Höllenlöcher" is not "Höllenloch". Very probably the same ravine; not our call to make.
  assert.ok(
    !webResultNamesPlace(
      "Die Höllenlöcher bei Bad Urach - Alb-Magazin",
      "https://www.alb-magazin.com/die-hoellenloecher-bad-urach/",
      "Höllenloch",
      "Bad Urach",
    ),
  );
});

test("a name that is only the tail of a longer German word does not match", () => {
  // An outing called "Graben" matched a page about the Heidengraben — a different earthwork
  // three kilometres away that merely ends in the same six letters. On a page full of German
  // compounds, substring matching finds whatever it is asked for, so here a word is a word.
  assert.ok(
    !webResultNamesPlace(
      "Heidengraben bei Hülben — das keltische Zangentor",
      "https://www.verein-keltenwelten.de/keltische-staetten/keltisches-zangentor/",
      "Graben",
      "Hülben",
    ),
  );
  assert.ok(
    webResultNamesPlace("Der Graben bei Hülben", "https://example.de/graben", "Graben", "Hülben"),
  );
});

test("the URL path counts towards the name, and umlauts do not matter", () => {
  assert.ok(
    webResultNamesPlace(
      "Von Bleichstetten zur Klopfjörgleshütte | albtips.de — St. Johann",
      "https://www.albtips.de/2021/04/18/von-bleichstetten-zur-klopfjoergleshuette/",
      "Klopfjörgleshütte",
      "St. Johann",
    ),
  );
});

test("a municipality of several words must be named in full", () => {
  assert.ok(
    webResultNamesPlace(
      "Grabhügel Wiesleshau in Leinfelden-Echterdingen",
      "https://example.de/grabhuegel-wiesleshau",
      "Grabhügel Wiesleshau",
      "Leinfelden-Echterdingen",
    ),
  );
  assert.ok(
    !webResultNamesPlace(
      "Grabhügel Wiesleshau in Leinfelden",
      "https://example.de/grabhuegel-wiesleshau",
      "Grabhügel Wiesleshau",
      "Leinfelden-Echterdingen",
    ),
  );
});

test("without a municipality nothing can be accepted at all", () => {
  // An outing the geocoder never resolved cannot have the second half of the gate applied
  // to it, so it gets no picture rather than an unchecked one.
  assert.ok(!webResultNamesPlace("Augstbergturm", "https://example.de/augstbergturm", "Augstbergturm", ""));
});

test("a municipality too short to survive the word filter still has to be named", () => {
  assert.ok(webResultNamesPlace("Blautopf in Blaubeuren", "https://example.de/blautopf", "Blautopf", "Blaubeuren"));
  // "Ulm" is three letters. Dropping it would leave nothing to check, so it is kept whole
  // rather than waved through — and a page that never mentions Ulm is still refused.
  assert.ok(webResultNamesPlace("Der Tiergarten in Ulm", "https://example.de/tiergarten", "Tiergarten", "Ulm"));
  assert.ok(!webResultNamesPlace("Der Tiergarten", "https://example.de/tiergarten", "Tiergarten", "Ulm"));
});

test("a name that already carries the municipality is not asked for it twice", () => {
  // Bing's own title for two 1024x1024 photographs of this path. Both are of the place;
  // both were refused, before this rule, for a noun the title had no reason to repeat.
  assert.deepEqual(nameCarriesMunicipality("Pfullinger Sagenweg", "Pfullingen"), ["pfullinger"]);
  assert.ok(
    webResultNamesPlace(
      "Auf dem Pfullinger Sagenweg - Stefan und Elke on Tour",
      "https://www.stefanundelke.de/pfullinger-sagenweg/",
      "Pfullinger Sagenweg",
      "Pfullingen",
    ),
  );
  // The carrying word still has to be in the TITLE. A path is not a claim about the subject.
  assert.ok(
    !webResultNamesPlace(
      "Sagenweg - Stefan und Elke on Tour",
      "https://www.stefanundelke.de/pfullinger-sagenweg/",
      "Pfullinger Sagenweg",
      "Pfullingen",
    ),
  );
});

test("the settlement word alone does not carry a municipality that has more to it", () => {
  // Measured, not reasoned: a version of this rule that accepted the settlement word alone
  // put a castle in Thüringen and one in the Odenwald onto "Burg Mühlhausen", which is in
  // Mühlhausen im Täle. "im Täle" is the only thing separating our Mühlhausen from theirs.
  assert.equal(nameCarriesMunicipality("Burg Mühlhausen", "Mühlhausen im Täle"), null);
  assert.ok(
    !webResultNamesPlace(
      "Burgenwelt - Burg Mühlhausen - Deutschland",
      "https://www.burgenwelt.org/deutschland/muehlhaeuser/object.php",
      "Burg Mühlhausen",
      "Mühlhausen im Täle",
    ),
  );
  // The same rule is what stops this outing carrying its municipality on "Neckar", a river
  // two hundred kilometres long: the name never says Freiberg, so the ordinary gate stands.
  assert.equal(nameCarriesMunicipality("Neues Schloss (Geisingen am Neckar)", "Freiberg am Neckar"), null);
  assert.ok(
    !webResultNamesPlace(
      "Neues Schloss in Geisingen am Neckar",
      "https://example.de/neues-schloss",
      "Neues Schloss (Geisingen am Neckar)",
      "Freiberg am Neckar",
    ),
  );
  // A name that does say all of it keeps the gate it always had, word for word.
  assert.deepEqual(
    nameCarriesMunicipality("Kastell Dettingen unter Teck", "Dettingen unter Teck"),
    ["dettingen", "unter", "teck"],
  );
});

test("the German adjectival forms of a municipality carry it", () => {
  assert.deepEqual(nameCarriesMunicipality("Merklinger Klufthöhle", "Merklingen"), ["merklinger"]);
  assert.deepEqual(nameCarriesMunicipality("Tübinger Schloss", "Tübingen"), ["tuebinger"]);
  assert.deepEqual(nameCarriesMunicipality("Stuttgarter Fernsehturm", "Stuttgart"), ["stuttgarter"]);
  assert.deepEqual(nameCarriesMunicipality("Uracher Wasserfall", "Bad Urach"), ["uracher"]);
  assert.deepEqual(nameCarriesMunicipality("Römerstraße Kornwestheim", "Kornwestheim"), ["kornwestheim"]);
  // A different town whose name merely starts the same way is not this one.
  assert.equal(nameCarriesMunicipality("Reutlinger Spitalhof", "Reutlingendorf"), null);
});

test("a municipality word too short to derive from is left to the ordinary gate", () => {
  // "Weil der Stadt" reduces to "weil" and "stadt", and "weil" plus the adjectival ending is
  // "Weiler" — a common noun for a hamlet. A rule that cannot tell those apart declines both.
  assert.equal(nameCarriesMunicipality("Weiler Grillplatz", "Weil der Stadt"), null);
  assert.equal(nameCarriesMunicipality("Ulmer Münster", "Ulm"), null);
  assert.ok(
    !webResultNamesPlace(
      "Weiler Grillplatz",
      "https://example.de/weiler-grillplatz",
      "Weiler Grillplatz",
      "Weil der Stadt",
    ),
  );
});

test("the site's own furniture is not a photograph of the place", () => {
  // On the right page, the right size, and a picture of a logo: the municipality's Open
  // Graph card, served with every article it publishes.
  assert.ok(isBoilerplate("https://www.grabenstetten.de/fileadmin/templates/img/Facebook-Linkvorlage.jpg"));
  assert.ok(isBoilerplate("https://example.de/img/logo-gemeinde.png"));
  assert.ok(isBoilerplate("https://example.de/theme/assets/og_image.jpg"));
  // A trail portal's share card is a rendered MAP with the route drawn on it — the same
  // class of thing as an Open Graph card, and the same class of mistake as storing a locator
  // map as a photograph. Found on the run that trialled reading further down the results.
  assert.ok(isBoilerplate("https://www.alltrails.com/api/alltrails/v3/maps/249867795/share_image"));
  assert.ok(!isBoilerplate("https://www.spielplatztreff.de/bild/waldspielplatz-grafenberg.jpg"));
  // A header image on a page about one place usually IS that place.
  assert.ok(!isBoilerplate("https://example.de/bilder/header-nebelhoehle.jpg"));
});

test("a destination portal's brand image is not a photograph of the destination", () => {
  // visit-bw.com serves this as the og:image of every destination page it has: 1200x630, a
  // real JPEG, on exactly the right page, and a picture of the tourist board. It passed every
  // other gate — isBoilerplate, NOT_A_PHOTOGRAPH, the size gate — and its stem is "brand".
  assert.ok(isBoilerplate("https://www.visit-bw.com/image/brand/brand.jpg"));
  assert.ok(isBoilerplate("https://example.de/img/brand.png"));
  // Anchored on purpose: "Brand" is an ordinary German word and a place name.
  assert.ok(!isBoilerplate("https://example.de/bilder/brandenburg/tor.jpg"));
  assert.ok(!isBoilerplate("https://example.de/bilder/Brandhaus-01.jpg"));
});

// ── the variety rule ──────────────────────────────────────────────────────────────

test("one photograph under several names reduces to one stem", () => {
  // A WordPress size suffix. Same file, twice.
  assert.equal(
    imageStem("https://www.roemer-tour.de/wp-content/uploads/2021/02/P1090917-768x576.jpg"),
    imageStem("https://www.roemer-tour.de/wp-content/uploads/2021/02/P1090917.jpg"),
  );
  // TYPO3's csm_ prefix and its crop hash: this is how Lochenbad was offered the same
  // picture twice on one page.
  assert.equal(
    imageStem("https://x.de/csm_Stuga-System-Lochenbad-Balingen_7521d0f3ab.jpg"),
    imageStem("https://x.de/csm_Stuga-System-Lochenbad-Balingen_e02c3d19bb.jpg"),
  );
  // The ARD sites put the aspect ratio and a hash after a tilde. 16x9 and 1x1 are two crops
  // of one photograph of the Kamelhof.
  assert.equal(
    imageStem("https://www.swr.de/leben/1755060916393,kameltour-100~_v-16x9@2dL_-6c42aff4e6.jpg"),
    imageStem("https://www.swr.de/leben/1755060916393,kameltour-100~_v-1x1@2dM_-733e4a95d3.jpg"),
  );
  // A CDN id stamped on the front of an otherwise identical filename.
  assert.equal(
    imageStem("https://cdn.de/12451693_burg-brunneck-altdorf060817-050.webp"),
    imageStem("https://cdn.de/16906585_burg-brunneck-altdorf060817-050.webp"),
  );
});

test("a sequence number is a different photograph, not a different size", () => {
  // Two photographs somebody took of the same ruin. Stripping the trailing number was
  // measured and it removes correct second pictures while removing no duplicate.
  assert.notEqual(
    imageStem("https://x.de/8549-burg-tailfingen-1.jpg"),
    imageStem("https://x.de/8549-burg-tailfingen-2.jpg"),
  );
  assert.notEqual(
    imageStem("https://x.de/pictures/altefasanerie01.jpg"),
    imageStem("https://x.de/pictures/altefasanerie06.jpg"),
  );
  // The id-prefix rule wants four digits, so a file simply called 03-Rutsche keeps its number.
  assert.notEqual(
    imageStem("https://wilih.de/wp-content/uploads/2015/09/03-Rutsche.jpg"),
    imageStem("https://wilih.de/wp-content/uploads/2015/09/17-Rutsche.jpg"),
  );
  // A thirteen-digit upload timestamp is the only thing telling two gallery frames apart.
  assert.notEqual(
    imageStem("https://bilder.spielplatztreff.de/b/spielplatz-grafenberg_1590421652352.jpg"),
    imageStem("https://bilder.spielplatztreff.de/b/spielplatz-grafenberg_1590421653107.jpg"),
  );
});

test("a stem that identifies nothing is empty, and empty is not a name", () => {
  // A CMS serving pictures out of a query string says only that it has a picture endpoint.
  // The caller reads "" as "cannot tell", which is why these must not collide as equal names.
  assert.equal(imageStem("https://www.filderstadtwerke.de/ceasy/resource/?id=1038"), "");
  assert.equal(imageStem("https://x.de/media/view?id=7"), "");
  assert.equal(imageStem("https://x.de/bilder/mainImage.jpg"), "");
  assert.equal(imageStem("https://x.de/8095.jpg"), "");
  assert.equal(imageStem("not a url at all"), "");
  assert.notEqual(imageStem("https://x.de/bilder/nebelhoehle.jpg"), "");
});

test("a picture whose id is in the path, not the filename, still has a stem", () => {
  // komoot, toubiz and oastatic all leave the filename empty or generic and put the identity
  // in the path. Read only from the filename, a card could hold exactly ONE picture from each
  // of the three best-structured sources in the corpus, however many places it covered.
  const komootA = "https://d2exd72xrrp1s7.cloudfront.net/www/000/1k1/1t/1tb31pfqk8uyx1xohleb8zd8rc26gjq59u-uhi994150/0?width=768&height=576";
  const komootB = "https://d2exd72xrrp1s7.cloudfront.net/www/000/1k2/1e/1ett5bgeb0ajk54jxo6unzbac2ikewzr5-uhi2167442/0?width=768&height=576";
  assert.notEqual(imageStem(komootA), "");
  assert.notEqual(imageStem(komootA), imageStem(komootB));
  // The rendition is in the query string, so two sizes of one komoot picture stay one stem.
  assert.equal(imageStem(komootA), imageStem(komootA.replace("width=768&height=576", "width=1600&height=1200")));
  assert.notEqual(
    imageStem("https://mein.toubiz.de/api/v1/media/552396a8-27df-11ef-be0d-00163e2945d0/view"),
    imageStem("https://mein.toubiz.de/api/v1/media/9fa04472-8422-46a8-9bbf-2303c42ba1da/view?w=500&fm=jpg"),
  );
  assert.notEqual(imageStem("https://img.oastatic.com/img/42293944/.jpg"), "");
  // Eight characters and a digit, so a width or a year is never mistaken for a picture id:
  // two sizes of one photograph must keep the same stem or the card shows it twice.
  assert.equal(imageStem("https://x.de/thumb/900/view.jpg"), "");
  assert.equal(imageStem("https://x.de/bilder/2021/download"), "");
});

test("a name that identifies nothing is refused before a request is made", () => {
  assert.ok(!hasDistinctiveName("Spielplatz"));
  assert.ok(!hasDistinctiveName("Grillplatz"));
  assert.ok(!hasDistinctiveName("Bad See"));
  assert.ok(hasDistinctiveName("Waldspielplatz"));
  assert.ok(hasDistinctiveName("Klopfjörgleshütte"));
  assert.ok(hasDistinctiveName("Grabhügel Rainerwald"));
});

// ── the rights flag ───────────────────────────────────────────────────────────────

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function makeOuting(db: DatabaseSync, name: string): number {
  const res = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, extras, created_at, updated_at)
       VALUES (?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', 20, '{}', '{}',
               '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run(name.toLowerCase(), name, name.toLowerCase());
  return Number(res.lastInsertRowid);
}

const addImage = (db: DatabaseSync, outingId: number, tier: string, rights: string): void => {
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, created_at)
     VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
  ).run(outingId, tier, `https://example.org/${tier}-${rights}.jpg`, rights);
};

test("the variety a card has already spent is carried into the next run", () => {
  // The rule protects the gallery, not the run. Before this, a resumed run started with an
  // empty set and could put the same photograph beside itself under a WordPress size suffix,
  // which is the defect photos:dedupe had to sweep off 291 cards.
  const db = freshDb();
  const id = makeOuting(db, "Waldspielplatz Spatzensee");
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, source_url, rights, created_at)
     VALUES (?, 'web', 'https://spielplatznet.de/pics/10708-zwischenablage02.jpg',
             'https://www.spielplatznet.de/spielplatz/10708/Boeblingen', 'unverified',
             '2026-01-01T00:00:00Z')`,
  ).run(id);

  const held = varietyAlreadyHeld(db, id);
  assert.equal(held.hosts.get("spielplatznet.de"), 1, "the page's host is spent, www stripped");
  assert.ok(
    held.stems.has(imageStem("https://spielplatznet.de/pics/10708-zwischenablage02-800x600.jpg")),
    "and so is that picture, under any size the site serves it at",
  );

  // An outing with nothing on it starts empty, which is the ordinary case.
  assert.equal(varietyAlreadyHeld(db, makeOuting(db, "Nebelhoehle")).hosts.size, 0);
});

test("a photograph is free unless it says otherwise", () => {
  const db = freshDb();
  const id = makeOuting(db, "Nebelhoehle");
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, created_at)
     VALUES (?, 'wikimedia', 'https://upload.wikimedia.org/x.jpg', '2026-01-01T00:00:00Z')`,
  ).run(id);
  const row = db.prepare("SELECT rights FROM image WHERE outing_id = ?").get(id) as {
    rights: string;
  };
  assert.equal(row.rights, "free", "the Wikidata path inserts without naming rights");
});

test("rights has exactly two values, and a third is refused by the schema", () => {
  const db = freshDb();
  const id = makeOuting(db, "Nebelhoehle");
  assert.throws(() => addImage(db, id, "web", "unknown"), /CHECK constraint/);
  assert.throws(() => addImage(db, id, "geklaut", "unverified"), /CHECK constraint/);
});

test("one DELETE removes every unverified image and touches nothing else", () => {
  // This is the whole promise of the column: publishing the app is one statement, not an
  // investigation. If anything unfree could hide outside this query, that promise is void.
  const db = freshDb();
  const a = makeOuting(db, "Nebelhoehle");
  const b = makeOuting(db, "Waldspielplatz");
  addImage(db, a, "wikimedia", "free");
  addImage(db, a, "web", "unverified");
  addImage(db, b, "web", "unverified");

  const removed = db.prepare("DELETE FROM image WHERE rights = 'unverified'").run().changes;
  assert.equal(Number(removed), 2);
  const left = db.prepare("SELECT tier, rights FROM image").all() as Array<{
    tier: string;
    rights: string;
  }>;
  assert.deepEqual(left.map((i) => `${i.tier}/${i.rights}`), ["wikimedia/free"]);
});

// ── the og:image channel ──────────────────────────────────────────────────────────
//
// This channel takes the photograph a PAGE chose to represent itself with, which the name
// gate above never sees. Ungated it is wrong on 35% of outings and it was killed once for
// that. What brought it back is two gates that are not interchangeable — a coordinate check
// in code, then a judge in the cloud — and what is pinned here is that neither can be
// quietly skipped, because skipping either puts the 35% back.

test("a page's own coordinate more than five kilometres away refuses the page", () => {
  const nebelhoehle = { lat: 48.4045, lon: 9.2612 };

  // The same name, a hundred kilometres off: this is the whole failure class, and it is
  // caught by arithmetic rather than by a model.
  assert.ok(nearestGeo([{ lat: 49.3, lon: 9.1 }], nebelhoehle)! > GEO_LIMIT_M);
  // A car park at the other end of the site is not a different place.
  assert.ok(nearestGeo([{ lat: 48.4102, lon: 9.2701 }], nebelhoehle)! < GEO_LIMIT_M);
  // The nearest of several wins: a page listing its region's office does not lose its cave.
  assert.ok(
    nearestGeo([{ lat: 48.49, lon: 9.21 }, { lat: 48.4048, lon: 9.2615 }], nebelhoehle)! <
      GEO_LIMIT_M,
  );
});

test("a page that publishes no coordinate has not failed the check — it has not taken it", () => {
  // NULL is not "far away". Demanding a coordinate was measured and it throws away 87 of the
  // 109 correct photographs, because three pages in four publish none. ADR 0002 cuts the
  // other way here: the check declines to answer, and the judge underneath still has to.
  assert.equal(nearestGeo([], { lat: 48.4045, lon: 9.2612 }), null);
});

test("the judge is a model the free cloud tier has, and without a key there is no judge", () => {
  // The two halves of the hard rule, at the seam where this stage depends on `ollama.ts`:
  // the model must be one an unpaid key may use, and with no key at all `ogImagePicks`
  // refuses before it opens a single page.
  assert.ok(CLOUD_MODELS.includes(JUDGE_MODEL));
  const before = process.env.OLLAMA_CLOUD_KEY;
  delete process.env.OLLAMA_CLOUD_KEY;
  try {
    assert.equal(cloudUsable(JUDGE_MODEL), false);
  } finally {
    if (before !== undefined) process.env.OLLAMA_CLOUD_KEY = before;
  }
});

test("only the word gleich is a yes", () => {
  assert.equal(verdictIsSamePlace('{"urteil":"gleich","grund":"nennt Grafenberg"}'), true);
  assert.equal(verdictIsSamePlace('{"urteil":"anders"}'), false);
  assert.equal(verdictIsSamePlace('{"urteil":"unklar"}'), false);
  // Everything a truncated or confused answer can look like is a refusal, not a pass.
  assert.equal(verdictIsSamePlace('{"urteil":'), false);
  assert.equal(verdictIsSamePlace(""), false);
  assert.equal(verdictIsSamePlace("gleich"), false);
  assert.equal(verdictIsSamePlace('{"verdict":"same"}'), false);
});

test("a listicle names our place truthfully and shows a photograph of somewhere else", () => {
  assert.ok(isListicle("Die 12 schönsten Ausflugsziele im Kreis Reutlingen"));
  assert.ok(isListicle("Top 10 Wanderungen auf der Schwäbischen Alb"));
  assert.ok(isListicle("Ausflugsziele in Bad Urach mit Kindern"));
  assert.ok(isListicle("Die schönsten Höhlen der Schwäbischen Alb"));
  // A page about one place, however many words it uses.
  assert.ok(!isListicle("Nebelhöhle – Tropfsteinhöhle bei Sonnenbühl"));
  assert.ok(!isListicle("Waldspielplatz Grafenberg | Gemeinde Grafenberg"));
});

test("the page's own headline has to name the place, and the municipality is not asked for", () => {
  // Weaker than `webResultNamesPlace` on purpose: dropping the municipality from the headline
  // is the relaxation this channel makes, and the coordinate check and the judge are what
  // pay for it.
  assert.ok(pageTitleNamesPlace("Nebelhöhle – die Tropfsteinhöhle", "Nebelhöhle"));
  assert.ok(pageTitleNamesPlace("Waldspielplatz Grafenberg", "Waldspielplatz Grafenberg"));
  // Every identifying word still has to be there, as a whole word.
  assert.ok(!pageTitleNamesPlace("Die Höhle", "Nebelhöhle"));
  assert.ok(!pageTitleNamesPlace("Heidengraben bei Grabenstetten", "Graben"));
  assert.ok(!pageTitleNamesPlace("Waldspielplatz", "Waldspielplatz Grafenberg"));
  // A name that identifies nothing cannot be named by anything.
  assert.ok(!pageTitleNamesPlace("Spielplatz", "Spielplatz"));
});

test("a page is read for what it says about itself, and for nothing it does not say", () => {
  const html = `<html><head>
    <title>Ignoriert, weil es ein og:title gibt</title>
    <meta property="og:title" content="Nebelh&ouml;hle bei Sonnenb&uuml;hl">
    <meta property="og:description" content="Eine Tropfsteinh&ouml;hle auf der Alb.">
    <meta property="og:image" content="/media/nebelhoehle.jpg">
    <meta name="twitter:image" content="https://cdn.example.org/nebel-2.jpg">
    <meta name="geo.position" content="48.4045; 9.2612">
    <script type="application/ld+json">
      {"@type":"TouristAttraction","image":{"url":"https://example.org/ld.jpg"},
       "address":{"addressLocality":"Sonnenbühl"},
       "geo":{"latitude":"48.4046","longitude":"9.2613"}}
    </script>
    </head><body>
    <script>var hidden = "nicht im Text";</script>
    <p>Die Nebelh&ouml;hle liegt bei Sonnenb&uuml;hl.</p>
    </body></html>`;

  const page = readPage(html, "https://example.org/hoehlen/nebelhoehle");
  assert.equal(page.title, "Nebelhöhle bei Sonnenbühl", "og:title wins over <title>");
  assert.equal(page.description, "Eine Tropfsteinhöhle auf der Alb.");
  // og:image first, because that is the picture the site chose; relative URLs resolved
  // against the page, and the same file never offered twice.
  assert.deepEqual(page.images, [
    "https://example.org/media/nebelhoehle.jpg",
    "https://cdn.example.org/nebel-2.jpg",
    "https://example.org/ld.jpg",
  ]);
  assert.deepEqual(page.localities, ["Sonnenbühl"]);
  assert.equal(page.geos.length, 2, "JSON-LD geo and the geo.position meta tag both count");
  assert.ok(nearestGeo(page.geos, { lat: 48.4045, lon: 9.2612 })! < 100);
  assert.ok(page.text.includes("Die Nebelhöhle liegt bei Sonnenbühl."));
  assert.ok(!page.text.includes("nicht im Text"), "script bodies are not page text");
});

test("a page with nothing on it yields nothing, rather than something empty", () => {
  const page = readPage("<html><head></head><body>hallo</body></html>", "https://example.org/");
  assert.equal(page.title, "");
  assert.deepEqual(page.images, []);
  assert.deepEqual(page.geos, []);
  // Malformed JSON-LD is ordinary on the open web and must not take the rest of the page
  // down with it.
  const broken = readPage(
    '<html><head><title>Burg</title>' +
      '<script type="application/ld+json">{"@type": oops}</script>' +
      '<meta property="og:image" content="https://example.org/burg.jpg"></head></html>',
    "https://example.org/",
  );
  assert.equal(broken.title, "Burg");
  assert.deepEqual(broken.images, ["https://example.org/burg.jpg"]);
});

test("the size floor is read from the file itself, because nobody else has told us", () => {
  // A 1x1 tracking pixel and a 16x16 favicon both pass a content-type check and neither is a
  // photograph. PNG and GIF headers, built by hand so the test needs no fixture.
  const png = Buffer.alloc(32);
  png.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  png.writeUInt32BE(1200, 16);
  png.writeUInt32BE(630, 20);
  assert.deepEqual(imageSize(png), { width: 1200, height: 630 });

  const gif = Buffer.alloc(16);
  gif.write("GIF89a", 0, "latin1");
  gif.writeUInt16LE(1, 6);
  gif.writeUInt16LE(1, 8);
  assert.deepEqual(imageSize(gif), { width: 1, height: 1 });

  // A JPEG is a chain of segments and the size sits in the start-of-frame one, which is not
  // the first: a reader that does not walk the chain reads the thumbnail's size or nothing.
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0, skipped
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x76, 0x04, 0xb0, // SOF0: 630 high, 1200 wide
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.deepEqual(imageSize(jpeg), { width: 1200, height: 630 });

  // Anything this cannot read is null, and the caller keeps no picture it cannot measure.
  assert.equal(imageSize(Buffer.from("<html>not an image</html>", "latin1")), null);
});

test("a width in the URL is a request, not the size of the picture", () => {
  // The whole reason schwaebischealb.de produced nothing for a month: its og:image is published at
  // w=500, which is 500x375, and MIN_WIDTH is 640. The file behind it is 1200x900.
  assert.equal(
    preferredRendition("https://mein.toubiz.de/api/v1/media/abc/view?w=500&hash=df535b&fm=jpg"),
    "https://mein.toubiz.de/api/v1/media/abc/view?w=1200&hash=df535b&fm=jpg",
  );
});

test("a rendition already big enough is left alone", () => {
  const big = "https://mein.toubiz.de/api/v1/media/abc/view?w=1600&fm=jpg";
  assert.equal(preferredRendition(big), big);
});

test("only hosts measured to honour the parameter are rewritten", () => {
  // Rewriting a width we have not measured would be a guess about a stranger's CMS, and a 404 or a
  // 500-pixel-wide upscale is a worse answer than the picture we were offered.
  const other = "https://example.org/photo.jpg?w=500";
  assert.equal(preferredRendition(other), other);
});

test("something that is not a URL comes back untouched", () => {
  assert.equal(preferredRendition("not a url"), "not a url");
});
