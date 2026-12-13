import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  emptyPressStats,
  grantSentence,
  parsePressPage,
  showsActivity,
  storePressImages,
  type PressSource,
} from "./stages/press-photos.ts";

/**
 * The fixture is the museum's own Pressebilder page, saved verbatim, because
 * `docs/findings.md` records twice over that a parser tuned on real HTML and tested on
 * invented HTML is tested on nothing. Every number below was read off that page first and
 * written down afterwards.
 */
const here = dirname(fileURLToPath(import.meta.url));
const PAGE_URL = "https://www.freilichtmuseum-beuren.de/service/presse/pressebilder/";
const html = readFileSync(join(here, "fixtures", "beuren-pressebilder.html"), "utf8");

const SOURCE: PressSource = {
  outingId: 3984,
  hostKey: "museum:3984",
  pageUrl: PAGE_URL,
  grantPhrase:
    "kostenfrei zur Nutzung zur Verfügung unter der Verwendung des jeweiligen Bildnachweises",
};

test("all twenty-two pictures pair with a caption and a Bildnachweis", () => {
  const page = parsePressPage(html, PAGE_URL);
  assert.equal(page.blocks, 22);
  assert.equal(page.images.length, 22);
  assert.deepEqual(page.refused, []);
});

test("the grant is taken verbatim, and it is the sentence the config keys on", () => {
  const page = parsePressPage(html, PAGE_URL);
  assert.equal(
    page.grant,
    "Das Bildmaterial steht ihnen kostenfrei zur Nutzung zur Verfügung unter der " +
      "Verwendung des jeweiligen Bildnachweises.",
  );
  assert.ok(page.grant?.includes(SOURCE.grantPhrase));
});

test("a page that no longer states a grant states none — no default, no memory", () => {
  const without = html.replace(
    /Das Bildmaterial steht ihnen kostenfrei[^<]*/,
    "Bitte wenden Sie sich an die Pressestelle.",
  );
  assert.equal(grantSentence(without), null);
  // And the pictures are still parseable, which is the point: the refusal to store them has
  // to be the stage's decision about rights, not a parser that silently found nothing.
  assert.equal(parsePressPage(without, PAGE_URL).images.length, 22);
});

test("the credit is stored exactly as printed, including the two odd shapes", () => {
  const page = parsePressPage(html, PAGE_URL);
  const by = (needle: string) => page.images.find((i) => i.file.includes(needle));

  // No space after the ©. Normalising it would be editing a rights holder's credit line.
  assert.equal(by("exit-rathaus-von-oben")?.credit, "©Reiner Enkelmann");
  // A credit slot that carries a caption of its own before the ©. Cutting it back to
  // "© Sven Falk" would be tidier and would be us rewriting what the museum published.
  assert.equal(
    by("im_zentrum_museumspaedagogik")?.credit,
    "Zentrum Museumspädagogik mit Spielküche © Sven Falk",
  );
  assert.equal(by("allege_1")?.credit, "© neumannteufeldesign, nexd");
});

test("eleven distinct credit lines over twenty-two pictures, nine rights holders", () => {
  const page = parsePressPage(html, PAGE_URL);
  const lines = new Set(page.images.map((i) => i.credit));
  assert.equal(lines.size, 11);
  // The two extra lines are shapes of names already in the set, which is exactly why the
  // count of LINES is not the count of people and neither number is inferred from the other.
  assert.ok(lines.has("© Reiner Enkelmann") && lines.has("©Reiner Enkelmann"));
});

test("the page's stated pixel size is carried, and it is the page's claim not ours", () => {
  const page = parsePressPage(html, PAGE_URL);
  const fuehrung = page.images.find((i) => i.file.startsWith("erkunden_sie_bei_einer_fuehrung"));
  assert.equal(fuehrung?.width, 6000);
  assert.equal(fuehrung?.height, 4000);
  assert.ok(page.images.every((i) => i.width !== null && i.height !== null));
});

test("the download URL is absolute and points at the file, not at the thumbnail", () => {
  const page = parsePressPage(html, PAGE_URL);
  assert.ok(page.images.every((i) => i.url.startsWith("https://www.freilichtmuseum-beuren.de/download/?file=")));
  assert.ok(page.images.every((i) => !i.url.includes("rex_media_type")));
});

/**
 * The one that justifies the design. Pairing on the file name and pairing on adjacency agree
 * on this page and disagree the moment an editor removes one caption — and the disagreement
 * is a correct-looking credit under the wrong photograph.
 */
test("a missing caption block refuses ONE picture and shifts none of the others", () => {
  const broken = html.replace(
    /<div class='c-text float download'><a href='\/download\/\?file=exit-rathaus-von-oben_enkelmann_1\.jpg'[^]*?<\/div>\n/,
    "",
  );
  assert.notEqual(broken, html, "the fixture no longer contains the block this test removes");

  const page = parsePressPage(broken, PAGE_URL);
  assert.equal(page.blocks, 22);
  assert.equal(page.images.length, 21);
  assert.deepEqual(page.refused, [
    { file: "exit-rathaus-von-oben_enkelmann_1.jpg", reason: "no caption block names the same file" },
  ]);
  // Adjacency would have handed this one the caption and the credit of the picture before it.
  const shifted = page.images[1]!;
  assert.equal(shifted.file, "das_freilichtmuseum_beuren_liegt_am_rande_der_schwaebischen_alb_900_x_600.jpg");
  assert.equal(shifted.credit, "© Reiner Enkelmann");
  assert.ok(shifted.caption.startsWith("Inmitten des schwäbischen Streuobstparadieses"));
});

test("no readable Bildnachweis is a refusal, never a NULL credit", () => {
  const broken = html.replace("<br />© Manuela Göhner\n", "");
  assert.notEqual(broken, html);
  const page = parsePressPage(broken, PAGE_URL);
  assert.equal(page.images.length, 21);
  assert.equal(page.refused.length, 1);
  assert.ok(page.refused[0]!.file?.includes("gaenseschar"));
  assert.match(page.refused[0]!.reason, /no Bildnachweis line/);
  assert.ok(page.images.every((i) => i.credit !== ""));
});

test("five of the twenty-two captions describe people doing something", () => {
  const page = parsePressPage(html, PAGE_URL);
  const acts = page.images.filter((i) => i.activity).map((i) => i.file);
  assert.equal(acts.length, 5);
  assert.ok(acts.some((f) => f.startsWith("schaefertage")));            // Tierfütterung
  assert.ok(acts.includes("imfrei_1.jpg"));                             // ausprobieren
  assert.ok(acts.some((f) => f.startsWith("erkunden_sie_bei_einer")));  // Führung
  assert.ok(acts.some((f) => f.startsWith("angebote_zum_mitmachen")));  // Kochen, Mitmachen
  assert.ok(acts.some((f) => f.startsWith("im_zentrum_museumspaedagogik"))); // Spielküche
});

test("an empty farmhouse is not an activity, and neither is a garden", () => {
  assert.equal(showsActivity("Zehn historische Küchen und zwei Backhäuser gibt es im Freilichtmuseum Beuren."), false);
  assert.equal(showsActivity("Der Bauerngarten des Hauses aus Öschelbronn ist wie die Ausstattung des Hauses im Zeitschnitt 1927 angelegt"), false);
  assert.equal(showsActivity("Die Museumsschafe können bei der täglichen Tierfütterung kennengelernt werden."), true);
});

// ── storing ────────────────────────────────────────────────────────────────────────────

/** The `image` table exactly as migration 0019 leaves it, CHECK and unique indexes included. */
function imageDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE image (
    id INTEGER PRIMARY KEY, outing_id INTEGER, event_id INTEGER, host_key TEXT,
    tier TEXT NOT NULL, url TEXT, local_path TEXT, width INTEGER, height INTEGER,
    licence TEXT, attribution TEXT, author TEXT, source_url TEXT, distance_m INTEGER,
    is_primary INTEGER NOT NULL DEFAULT 0,
    rights TEXT NOT NULL DEFAULT 'free' CHECK (rights IN ('free','unverified')),
    created_at TEXT NOT NULL,
    CHECK ((outing_id IS NOT NULL) + (event_id IS NOT NULL) + (host_key IS NOT NULL) = 1))`);
  db.exec(`CREATE UNIQUE INDEX image_host_source ON image (host_key, source_url)
             WHERE host_key IS NOT NULL AND source_url IS NOT NULL`);
  return db;
}

const addExisting = (db: DatabaseSync, n: number): void => {
  for (let i = 0; i < n; i++) {
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, rights, created_at)
       VALUES (3984, 'wikimedia', ?, 'free', '2026-01-01T00:00:00Z')`,
    ).run(`https://commons.example/${i}.jpg`);
  }
};

test("the cap is respected, and what gets in is the activities", () => {
  const db = imageDb();
  // Beuren already holds three free Commons pictures on the live corpus, so five slots of
  // MAX_IMAGES_PER_OUTING are free and exactly the five activity photographs take them.
  addExisting(db, 3);
  const page = parsePressPage(html, PAGE_URL);
  const stats = emptyPressStats();
  storePressImages(db, SOURCE, page.images, stats);

  assert.equal(stats.stored, 5);
  assert.equal(stats.cappedOut, 17);
  const rows = db
    .prepare("SELECT url, attribution, rights, licence, author, tier FROM image WHERE outing_id = 3984 AND rights = 'unverified'")
    .all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => r.rights === "unverified"), "a press grant is not a licence");
  assert.ok(rows.every((r) => r.licence === null && r.author === null), "we know neither");
  assert.ok(rows.every((r) => typeof r.attribution === "string" && (r.attribution as string).includes("©")));
  assert.ok(rows.some((r) => String(r.url).includes("angebote_zum_mitmachen")));
});

test("running it twice stacks no duplicates", () => {
  const db = imageDb();
  const page = parsePressPage(html, PAGE_URL);

  const first = emptyPressStats();
  storePressImages(db, SOURCE, page.images, first);
  const second = emptyPressStats();
  storePressImages(db, SOURCE, page.images, second);

  assert.equal(first.stored, 8, "the empty outing fills to MAX_IMAGES_PER_OUTING");
  assert.equal(second.stored, 0);
  // The split is the point: the eight it already holds are reported as held, not as refused
  // for lack of room. Asking the cap first would have said `cappedOut: 22`.
  assert.equal(second.alreadyHeld, 8);
  assert.equal(second.cappedOut, 14);
  const n = db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = 3984").get() as { n: number };
  assert.equal(n.n, 8);
});

test("the organiser gets exactly one picture, and a second run does not collide with it", () => {
  const db = imageDb();
  const page = parsePressPage(html, PAGE_URL);

  const first = emptyPressStats();
  storePressImages(db, SOURCE, page.images, first);
  assert.equal(first.hostStored, 1);

  // The unique index on (host_key, source_url) permits one row. A second run that inserted
  // blind would throw here rather than skip; the lookup is what makes the stage re-runnable.
  const second = emptyPressStats();
  storePressImages(db, SOURCE, page.images, second);
  assert.equal(second.hostStored, 0);
  assert.equal(second.hostAlreadyHeld, 1);

  const host = db
    .prepare("SELECT host_key, outing_id, event_id, url, attribution, rights FROM image WHERE host_key IS NOT NULL")
    .all() as Array<Record<string, unknown>>;
  assert.equal(host.length, 1);
  assert.equal(host[0]!.host_key, "museum:3984");
  assert.equal(host[0]!.outing_id, null);
  assert.equal(host[0]!.rights, "unverified");
  // The organiser's one picture shows the museum doing something, not an empty building.
  assert.ok(String(host[0]!.url).includes("schaefertage") || String(host[0]!.url).includes("imfrei"));
});

test("an outing already at the cap gains nothing and says so", () => {
  const db = imageDb();
  addExisting(db, 8);
  const page = parsePressPage(html, PAGE_URL);
  const stats = emptyPressStats();
  storePressImages(db, SOURCE, page.images, stats);
  assert.equal(stats.stored, 0);
  assert.equal(stats.cappedOut, 22);
  // The organiser rung is not capped by the outing's ladder — it is a different subject.
  assert.equal(stats.hostStored, 1);
});
