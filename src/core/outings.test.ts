import assert from "node:assert/strict";

import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import {
  addToCollection,
  addVisit,
  collectionItems,
  countOutings,
  createCollection,
  getOuting,
  listCollections,
  listDiscarded,
  listOutings,
  removeFromCollection,
  snooze,
  textSearchMode,
} from "./outings.ts";
import { queryWords } from "./search.ts";
import { normalizeName } from "../lib/geo.ts";
import { discard, isExcluded } from "../pipeline/exclusions.ts";
import { createPerson, deletePerson, listPeople } from "./people.ts";
import { createHouseholdOfOne } from "./household.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

function makeOuting(db: DatabaseSync, name: string, tags: string[] = []): number {
  const res = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, extras, created_at, updated_at)
       VALUES (?, ?, ?, 48.47, 9.23, 'u0v9abc', 'published', 'anchor', 20, '{}', '{}',
               '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run(name.toLowerCase(), name, name.toLowerCase());
  const id = Number(res.lastInsertRowid);
  for (const key of tags) {
    db.prepare(
      "INSERT INTO outing_tag (outing_id, tag_id) SELECT ?, id FROM tag WHERE key = ?",
    ).run(id, key);
  }
  return id;
}

const names = (db: DatabaseSync, cool: boolean): string[] =>
  listOutings(db, HOUSEHOLD_USER_ID, { cool })
    .map((o) => o.name)
    .sort();

test("a cool place is a cave, water, or somewhere with recorded shade", () => {
  const db = freshDb();
  makeOuting(db, "Bazlenhoehle", ["hoehle"]);
  makeOuting(db, "Wasserfall", ["wasser"]);
  makeOuting(db, "Kletterfelsen", ["klettern"]);

  assert.deepEqual(names(db, true), ["Bazlenhoehle", "Wasserfall"]);
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { cool: true }), 2, "the count agrees with the page");
  assert.equal(names(db, false).length, 3, "without the filter nothing is hidden");
});

test("shade only counts as an answer, never as an absence of one", () => {
  const db = freshDb();
  const felsen = makeOuting(db, "Kletterfelsen", ["klettern"]);
  makeOuting(db, "Aussichtsturm", ["aussicht"]);

  // An unanswered question: NULL is the correct value (ADR 0002), not a hole to fill, and
  // it must not quietly widen the filter.
  db.prepare("INSERT INTO outing_facts (outing_id, shade) VALUES (?, NULL)").run(felsen);
  assert.deepEqual(names(db, true), []);

  db.prepare("UPDATE outing_facts SET shade = 0 WHERE outing_id = ?").run(felsen);
  assert.deepEqual(names(db, true), [], "'no shade' is an answer, and the answer is no");

  db.prepare("UPDATE outing_facts SET shade = 1 WHERE outing_id = ?").run(felsen);
  assert.deepEqual(names(db, true), ["Kletterfelsen"], "shade alone is enough, with no tag");
});

test("a logged visit takes its ages from the roster as it stands now", () => {
  const db = freshDb();
  const id = makeOuting(db, "Bazlenhoehle", ["hoehle"]);
  const thisYear = new Date().getFullYear();

  addVisit(db, HOUSEHOLD_USER_ID, { outingId: id });
  const first = db.prepare("SELECT unseal(kids_ages) AS kids_ages FROM visit WHERE outing_id = ?").get(id) as {
    kids_ages: string;
  };
  assert.deepEqual(JSON.parse(first.kids_ages), [thisYear - 2024, thisYear - 2022, thisYear - 2019]);

  // Paul is at a friend's and a cousin comes instead. The next visit says so by itself.
  deletePerson(db, HOUSEHOLD_USER_ID, listPeople(db, HOUSEHOLD_USER_ID).find((p) => p.name === "Paul")!.id);
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Nora", role: "kid", bornYear: 2021 });
  addVisit(db, HOUSEHOLD_USER_ID, { outingId: id, clientRef: "second" });

  const second = db.prepare("SELECT unseal(kids_ages) AS kids_ages FROM visit WHERE client_ref = 'second'").get() as {
    kids_ages: string;
  };
  assert.deepEqual(JSON.parse(second.kids_ages), [
    thisYear - 2024,
    thisYear - 2022,
    thisYear - 2021,
  ]);
});

test("a freely licensed photograph outranks an unverified one on the same outing", () => {
  // Web material is kept for private use only, so it must never displace a picture the app
  // may actually show — including one harvested after it, without anyone remembering to go
  // and delete the stand-in.
  const db = freshDb();
  const id = makeOuting(db, "Nebelhoehle", ["hoehle"]);
  const addImage = (tier: string, rights: string, url: string): void => {
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, rights, created_at)
       VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
    ).run(id, tier, url, rights);
  };

  addImage("web", "unverified", "https://example.de/netzfund.jpg");
  const [found] = listOutings(db, HOUSEHOLD_USER_ID, {});
  assert.equal(found!.image, "https://example.de/netzfund.jpg");
  assert.equal(found!.image_rights, "unverified", "the card can say where the picture came from");

  addImage("wikimedia", "free", "https://upload.wikimedia.org/hoehle.jpg");
  const [better] = listOutings(db, HOUSEHOLD_USER_ID, {});
  assert.equal(better!.image, "https://upload.wikimedia.org/hoehle.jpg");
  assert.equal(better!.image_rights, "free");
});

test("the card carries the credit of the picture it leads with, from the same row", () => {
  // CC BY and BY-SA ask for author, licence and source wherever the picture is shown, and the
  // deck shows it from this summary alone. A credit taken from a different row than the picture
  // would attribute one photographer's work to another.
  const db = freshDb();
  const id = makeOuting(db, "Burg Hornstein", ["aussicht"]);
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, licence, author, source_url, created_at)
     VALUES (?, 'wikimedia', 'https://upload.wikimedia.org/b.jpg', 'free', 'CC BY-SA 3.0 de', 'Harke',
             'https://commons.wikimedia.org/wiki/File:B.jpg', '2026-01-01T00:00:00Z'),
            (?, 'web', 'https://example.de/w.jpg', 'unverified', NULL, NULL,
             'https://example.de/seite', '2026-01-01T00:00:00Z')`,
  ).run(id, id);
  const [card] = listOutings(db, HOUSEHOLD_USER_ID, {});
  assert.equal(card!.image, "https://upload.wikimedia.org/b.jpg");
  assert.equal(card!.image_licence, "CC BY-SA 3.0 de");
  assert.equal(card!.image_author, "Harke");
  assert.equal(card!.image_source_url, "https://commons.wikimedia.org/wiki/File:B.jpg");
});

// ── free pictures only, for viewers outside the owner household ──────────────────

/** One free and one unverified picture, the unverified one ranked higher (press above wikimedia). */
function freeAndUnverified(db: DatabaseSync, name: string): number {
  const id = makeOuting(db, name, ["aussicht"]);
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, licence, author, source_url, created_at)
     VALUES (?, 'press', 'https://example.de/presse.jpg', 'unverified', 'Pressefoto', 'Museum',
             'https://example.de/presse', '2026-01-01T00:00:00Z'),
            (?, 'wikimedia', 'https://upload.wikimedia.org/frei.jpg', 'free', 'CC BY 4.0', 'Harke',
             'https://commons.wikimedia.org/wiki/File:Frei.jpg', '2026-01-01T00:00:00Z')`,
  ).run(id, id);
  return id;
}

test("freeImagesOnly picks the free picture and its own credit; the default is unchanged", () => {
  const db = freshDb();
  const id = freeAndUnverified(db, "Freilichtmuseum");

  const [plain] = listOutings(db, HOUSEHOLD_USER_ID, {});
  assert.equal(plain!.image, "https://example.de/presse.jpg", "the default still leads with the press photo");
  assert.equal(plain!.image_rights, "unverified");
  assert.equal(plain!.image_author, "Museum");

  const [free] = listOutings(db, HOUSEHOLD_USER_ID, { freeImagesOnly: true });
  assert.equal(free!.image, "https://upload.wikimedia.org/frei.jpg");
  assert.equal(free!.image_rights, "free");
  assert.equal(free!.image_tier, "wikimedia");
  assert.equal(free!.image_licence, "CC BY 4.0");
  assert.equal(free!.image_author, "Harke");
  assert.equal(free!.image_source_url, "https://commons.wikimedia.org/wiki/File:Frei.jpg");

  const detail = getOuting(db, HOUSEHOLD_USER_ID, id, { freeImagesOnly: true })!;
  assert.equal(detail.image, "https://upload.wikimedia.org/frei.jpg");
  assert.deepEqual(detail.images.map((i) => i.rights), ["free"], "the gallery drops the unverified one");
  assert.equal(getOuting(db, HOUSEHOLD_USER_ID, id)!.images.length, 2);

  const list = createCollection(db, HOUSEHOLD_USER_ID, "Merken");
  addToCollection(db, HOUSEHOLD_USER_ID, list, id);
  assert.equal(collectionItems(db, HOUSEHOLD_USER_ID, list)[0]!.image, "https://example.de/presse.jpg");
  assert.equal(
    collectionItems(db, HOUSEHOLD_USER_ID, list, { freeImagesOnly: true })[0]!.image,
    "https://upload.wikimedia.org/frei.jpg",
  );
});

test("freeImagesOnly leaves a place with only unverified pictures without one", () => {
  // No picture is the right answer: falling back to the unverified row would show exactly what
  // this viewer may not see, and a credit from another row would misattribute it.
  const db = freshDb();
  const id = makeOuting(db, "Netzfund", ["aussicht"]);
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, source_url, created_at)
     VALUES (?, 'web', 'https://example.de/w.jpg', 'unverified', 'https://example.de/s', '2026-01-01T00:00:00Z')`,
  ).run(id);
  const [card] = listOutings(db, HOUSEHOLD_USER_ID, { freeImagesOnly: true });
  for (const k of ["image", "image_rights", "image_tier", "image_local", "image_attribution",
                   "image_licence", "image_author", "image_source_url"] as const) {
    assert.equal(card![k], null, k);
  }
  assert.deepEqual(getOuting(db, HOUSEHOLD_USER_ID, id, { freeImagesOnly: true })!.images, []);
  assert.equal(listOutings(db, HOUSEHOLD_USER_ID, {})[0]!.image, "https://example.de/w.jpg");
});

test("a community upload ranks right after the family's own photograph", (t) => {
  const db = freshDb();
  const id = makeOuting(db, "Spielplatz", ["aussicht"]);
  const insert = (imageId: number, tier: string, url: string): void => {
    db.prepare(
      `INSERT INTO image (id, outing_id, tier, url, rights, created_at)
       VALUES (?, ?, ?, ?, 'free', '2026-01-01T00:00:00Z')`,
    ).run(imageId, id, tier, url);
  };
  try {
    insert(-1, "community", "https://x/community.jpg");
  } catch (err) {
    // The tier's CHECK value arrives with migration 0032; until it is on this branch there is
    // nothing to rank.
    if (/CHECK constraint/.test(String(err))) return t.skip("tier 'community' needs migration 0032");
    throw err;
  }
  insert(1, "press", "https://x/press.jpg");
  assert.equal(listOutings(db, HOUSEHOLD_USER_ID, {})[0]!.image, "https://x/community.jpg");
  insert(2, "family", "https://x/family.jpg");
  assert.deepEqual(
    getOuting(db, HOUSEHOLD_USER_ID, id)!.images.map((i) => i.tier),
    ["family", "community", "press"],
  );
});

test("excludeIds leaves out exactly those outings, and ignores what is not an id", () => {
  const db = freshDb();
  const a = makeOuting(db, "Aaa");
  const b = makeOuting(db, "Bbb");
  const c = makeOuting(db, "Ccc");
  const ids = (filter: Parameters<typeof listOutings>[2]): number[] =>
    listOutings(db, HOUSEHOLD_USER_ID, filter).map((o) => o.id).sort((x, y) => x - y);

  assert.deepEqual(ids({ excludeIds: [a, c] }), [b]);
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { excludeIds: [a, c] }), 1, "the count agrees");
  assert.deepEqual(ids({ excludeIds: [] }), [a, b, c]);
  assert.deepEqual(ids({ excludeIds: [1.5, Number.NaN, "2" as unknown as number, b] }), [a, c]);
  // Past the cap the rest are ignored rather than refused.
  const many = Array.from({ length: 2000 }, (_, i) => 100000 + i);
  assert.deepEqual(ids({ excludeIds: [...many, a] }), [a, b, c]);
  assert.deepEqual(ids({ excludeIds: [a, ...many] }), [b, c]);
});

// ── one account's answers are not another's ───────────────────────────────────────

/** A second signed-in account: the test account this whole change exists for. */
function otherUser(db: DatabaseSync): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO app_user (google_sub, email, display_name, is_owner,
                               created_at, last_login_at)
         VALUES ('108000000000000000002', 'test@example.invalid', 'Testkonto', 0,
                 '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  createHouseholdOfOne(db, id, "Testkonto", "2026-09-02T00:00:00Z");
  return id;
}

test("a second account sees none of the household's visits, ratings or snoozes", () => {
  const db = freshDb();
  const other = otherUser(db);
  const id = makeOuting(db, "Nebelhoehle", ["hoehle"]);

  addVisit(db, HOUSEHOLD_USER_ID, { outingId: id, rating: 5 });
  snooze(db, HOUSEHOLD_USER_ID, id, 30, "Regen");

  const mine = listOutings(db, HOUSEHOLD_USER_ID, { includeSnoozed: true })[0]!;
  assert.equal(mine.visits, 1);
  assert.equal(mine.avg_rating, 5);
  assert.ok(mine.snoozed_until !== null);
  assert.equal(getOuting(db, HOUSEHOLD_USER_ID, id)!.visitLog.length, 1);

  const theirs = listOutings(db, other, { includeSnoozed: true })[0]!;
  assert.equal(theirs.visits, 0, "they have never been");
  assert.equal(theirs.avg_rating, null, "and have no opinion to average");
  assert.equal(theirs.snoozed_until, null);
  assert.equal(getOuting(db, other, id)!.visitLog.length, 0);

  // The two filters that read those tables answer for the account that asked, too.
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { unvisitedOnly: true }), 0);
  assert.equal(countOutings(db, other, { unvisitedOnly: true }), 1);
  assert.equal(listOutings(db, HOUSEHOLD_USER_ID, {}).length, 0, "snoozed, so out of the deck");
  assert.equal(listOutings(db, other, {}).length, 1, "and not out of theirs");
});

test("a list belongs to one account, and another can neither read nor add to it", () => {
  const db = freshDb();
  const other = otherUser(db);
  const id = makeOuting(db, "Nebelhoehle", ["hoehle"]);

  const ours = createCollection(db, HOUSEHOLD_USER_ID, "Regentage");
  assert.equal(addToCollection(db, HOUSEHOLD_USER_ID, ours, id), true);

  assert.equal(listCollections(db, HOUSEHOLD_USER_ID).length, 1);
  assert.equal(collectionItems(db, HOUSEHOLD_USER_ID, ours).length, 1);

  assert.deepEqual(listCollections(db, other), [], "not even the name of it");
  assert.deepEqual(collectionItems(db, other, ours), []);
  assert.equal(addToCollection(db, other, ours, id), false, "and nothing can be put in it");

  removeFromCollection(db, other, ours, id);
  assert.equal(collectionItems(db, HOUSEHOLD_USER_ID, ours).length, 1, "nor taken out of it");

  // The same name is not a conflict: the slug is unique per account, not globally.
  assert.notEqual(createCollection(db, other, "Regentage"), ours);
});

test("a pipeline exclusion still hides the place from everybody", () => {
  const db = freshDb();
  const other = otherUser(db);
  const id = makeOuting(db, "Wasserfall", ["wasser"]);

  // What `cluster:repair` and `vanished:repair` do: an unowned exclusion, and the corpus row
  // retired. If this were per account, a second account would be shown every dud the pipeline
  // has already killed — and would pay to re-find every one of them.
  discard(db, { outingId: id, lat: 48.47, lon: 9.23, name: "Wasserfall" }, "not_an_outing", {
    decidedBy: "pipeline",
  });
  db.prepare("UPDATE outing SET status = 'rejected' WHERE id = ?").run(id);

  assert.equal(listOutings(db, HOUSEHOLD_USER_ID, {}).length, 0);
  assert.equal(listOutings(db, other, {}).length, 0);
  assert.equal(isExcluded(db, [{ kind: "outing_id", key: String(id) }]), true);
});

test("a test account's own discard hides the card for it and for nobody else", () => {
  const db = freshDb();
  const other = otherUser(db);
  const id = makeOuting(db, "Wasserfall", ["wasser"]);

  discard(db, { outingId: id, lat: 48.47, lon: 9.23, name: "Wasserfall" }, "dull_for_kids", {
    decidedBy: "human",
    userId: other,
  });

  assert.equal(listOutings(db, other, {}).length, 0, "gone from theirs");
  assert.equal(listOutings(db, HOUSEHOLD_USER_ID, {}).length, 1, "still in the family's");
  assert.equal(
    (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status,
    "published",
    "and the corpus row was never touched",
  );
  // The pipeline reads the corpus's exclusions only, so a test account cannot make the next
  // harvest skip a place, nor reopen one.
  assert.equal(isExcluded(db, [{ kind: "outing_id", key: String(id) }]), false);

  assert.deepEqual(
    listDiscarded(db, other).map((d) => d.name),
    ["Wasserfall"],
    "they can still see what they ruled out, and why",
  );
  assert.equal(listDiscarded(db, other)[0]?.reason, "dull_for_kids");
  assert.deepEqual(listDiscarded(db, HOUSEHOLD_USER_ID), []);
});

/**
 * The deck's status predicate and the semantic ranker's have to be the same one.
 *
 * They are two statements in two files and there is no type that binds them, so this reads
 * both. `semanticSearch` computes the relative cutoff (`best - 0.05`) and the 120-id cap over
 * the rows it scores, and `listOutings` then filters what comes back — so if the ranker's
 * window is WIDER, a top hit the deck drops raises the floor over the rows that survive and
 * the search comes back near-empty while still reporting itself as semantic. The file that
 * gets edited is usually the other one, which is why this lives here.
 *
 * `buildIndex` in the same file is deliberately wider and is not checked: embedding a
 * candidate before it is promoted is the point, so that a re-promoted row is already indexed.
 */
test("the semantic ranker scores exactly the states the deck shows", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const deck = readFileSync(join(here, "outings.ts"), "utf8");
  const ranker = readFileSync(join(here, "semantic.ts"), "utf8");

  assert.match(
    deck,
    /const where: string\[\] = \["o\.status = 'published'"\]/,
    "buildWhere's status predicate has moved — update this test AND semanticSearch's window",
  );
  assert.match(
    ranker,
    /FROM outing_embedding e[\s\S]*?AND o\.status = 'published'/,
    "semanticSearch ranks over a different set than the deck shows; see the comment above",
  );
});

// ── text search without the model, and the town filter ─────────────────────────────

/** A published place with the columns the text search and the town filter read. */
function place(
  db: DatabaseSync,
  name: string,
  opts: { tags?: string[]; municipality?: string; summary?: string; drive?: number } = {},
): number {
  const id = makeOuting(db, name, opts.tags ?? []);
  db.prepare(
    "UPDATE outing SET municipality = ?, summary = ?, drive_minutes = ?, name_norm = ? WHERE id = ?",
  ).run(opts.municipality ?? null, opts.summary ?? null, opts.drive ?? 20, normalizeName(name), id);
  return id;
}

const found = (db: DatabaseSync, filter: Parameters<typeof listOutings>[2]): string[] =>
  listOutings(db, HOUSEHOLD_USER_ID, filter).map((o) => o.name);

test("everyday words find the tagged place when the model is off", () => {
  const db = freshDb();
  place(db, "Gehege am Wald", { tags: ["tiere"] });
  place(db, "Freibad Ost", { tags: ["wasser"] });
  place(db, "Nebelhöhle", { tags: ["hoehle"] });
  place(db, "Achalm", { tags: ["burg"] });
  place(db, "Rossberg", { tags: ["aussicht"] });
  place(db, "Talrutsche", { tags: ["rutschen"] });
  place(db, "Lagerstelle", { tags: ["feuer"] });
  place(db, "Waldplatz", { tags: ["grillstelle"] });
  place(db, "Bolzwiese", { tags: ["spielplatz"] });

  const cases: Array<[string, string[]]> = [
    ["Zoo", ["Gehege am Wald"]],
    ["Tierpark", ["Gehege am Wald"]],
    ["Wildpark", ["Gehege am Wald"]],
    ["Tiere", ["Gehege am Wald"]],
    ["Streichelzoo", []] /* a deer pen is not one */,
    ["baden", ["Freibad Ost"]],
    ["schwimmen", ["Freibad Ost"]],
    ["planschen", ["Freibad Ost"]],
    ["Wasserspielplatz", []] /* nor is a pool */,
    ["Höhle", ["Nebelhöhle"]],
    ["Burg", ["Achalm"]],
    ["Ruine", ["Achalm"]],
    ["Aussicht", ["Rossberg"]],
    ["Turm", []], /* a view is not a tower */
    ["Rutsche", ["Talrutsche"]],
    ["grillen", ["Lagerstelle", "Waldplatz"]],
    ["Grillplatz", ["Lagerstelle", "Waldplatz"]],
    ["Feuerstelle", ["Lagerstelle", "Waldplatz"]],
    ["Spielplatz", ["Bolzwiese"]],
  ];
  for (const [q, want] of cases) {
    assert.deepEqual(found(db, { q }).sort(), want, q);
    assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { q }), want.length, `${q}: the count agrees`);
  }
});

test("a name match comes first, then a text match, then an everyday word, each by drive time", () => {
  const db = freshDb();
  place(db, "Erwähnt", { summary: "Kleiner Zoo hinter der Scheune", drive: 5 });
  place(db, "Gehege fern", { tags: ["tiere"], drive: 30 });
  place(db, "Gehege nah", { tags: ["tiere"], drive: 10 });
  place(db, "Zoo Weit", { drive: 50 });
  assert.deepEqual(found(db, { q: "Zoo" }), ["Zoo Weit", "Erwähnt", "Gehege nah", "Gehege fern"]);
});

test("the summary match ignores case, and a wildcard in the words is just a character", () => {
  const db = freshDb();
  place(db, "Mühle", { summary: "Alte Höhle unter dem Mühlrad" });
  place(db, "Anderes", { summary: "Nichts dergleichen" });
  assert.deepEqual(found(db, { q: "höhle" }), ["Mühle"]);
  assert.deepEqual(found(db, { q: "%" }), [], "a percent sign is not 'everything'");
});

test("a wish of several words matches a place that has every meaningful word somewhere", () => {
  const db = freshDb();
  place(db, "Nebelhöhle", { tags: ["hoehle", "klettern"], drive: 20 });
  place(db, "Bärenhöhle", { tags: ["hoehle"], drive: 10 });
  place(db, "Kletterwald", { tags: ["klettern"], drive: 5 });
  place(db, "Waldspielplatz Reutlingen", { municipality: "Reutlingen", tags: ["spielplatz"], drive: 15 });
  place(db, "Spielplatz Tübingen", { municipality: "Tübingen", tags: ["spielplatz"], drive: 15 });

  assert.deepEqual(found(db, { q: "Höhle klettern" }), ["Nebelhöhle"]);
  assert.deepEqual(found(db, { q: "Höhle, wo die Kinder klettern können" }), ["Nebelhöhle"], "filler words are dropped");
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { q: "Höhle klettern" }), 1, "the count agrees");
  assert.deepEqual(found(db, { q: "Spielplatz Reutlingen" }), ["Waldspielplatz Reutlingen"]);
  assert.deepEqual(found(db, { q: "Höhle Atlantis" }), [], "a word nothing matches still narrows to nothing");
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Höhle klettern" }), "text");
});

test("the words worth matching drop filler and very short words", () => {
  assert.deepEqual(queryWords("Höhle, wo die Kinder klettern können"), ["höhle", "klettern"]);
  assert.deepEqual(queryWords("Burg Hohenzollern"), ["burg", "hohenzollern"]);
  assert.deepEqual(queryWords("zu"), []);
});

test("the search mode says 'name' only when nothing but names matched", () => {
  const db = freshDb();
  place(db, "Zoo Weit");
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Zoo" }), "name");
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Nichts" }), "name");
  place(db, "Hof", { summary: "Ein kleiner Zoo" });
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Zoo" }), "text");
  place(db, "Gehege", { tags: ["tiere"] });
  assert.equal(textSearchMode(db, HOUSEHOLD_USER_ID, { q: "Zoo" }), "synonym");
});

test("town narrows to one municipality, with or without umlauts", () => {
  const db = freshDb();
  place(db, "Botanischer Garten", { municipality: "Tübingen", tags: ["wiese"] });
  place(db, "Echazquelle", { municipality: "Lichtenstein", tags: ["wasser"] });
  place(db, "Wasserspielplatz Eningen", { municipality: "Eningen unter Achalm", tags: ["wasser"] });
  place(db, "Freibad Reutlingen", { municipality: "Reutlingen", tags: ["wasser"] });

  assert.deepEqual(found(db, { town: "Tübingen" }), ["Botanischer Garten"]);
  assert.deepEqual(found(db, { town: "tuebingen" }), ["Botanischer Garten"]);
  assert.deepEqual(found(db, { town: "TÜBINGEN" }), ["Botanischer Garten"]);
  assert.deepEqual(found(db, { town: "Eningen" }), ["Wasserspielplatz Eningen"], "a whole word of the name");
  assert.deepEqual(found(db, { town: "lingen" }), [], "a fragment of a word is not a town");
  assert.deepEqual(found(db, { town: "Atlantis" }), [], "an unknown town is an empty list");
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { town: "Atlantis" }), 0);
});

test("town combines with payoff, q and the rest", () => {
  const db = freshDb();
  place(db, "Freibad Reutlingen", { municipality: "Reutlingen", tags: ["wasser"], drive: 15 });
  place(db, "Tierpark Reutlingen", { municipality: "Reutlingen", tags: ["tiere"], drive: 15 });
  place(db, "Gehege Pfullingen", { municipality: "Pfullingen", tags: ["tiere"], drive: 15 });
  place(db, "Wildgehege fern", { municipality: "Reutlingen", tags: ["tiere"], drive: 50 });

  assert.deepEqual(found(db, { town: "Reutlingen", payoff: ["tiere"] }).sort(), ["Tierpark Reutlingen", "Wildgehege fern"]);
  assert.deepEqual(found(db, { town: "Reutlingen", q: "Zoo" }).sort(), ["Tierpark Reutlingen", "Wildgehege fern"]);
  assert.deepEqual(found(db, { town: "Reutlingen", payoff: ["tiere"], maxDriveMinutes: 30 }), ["Tierpark Reutlingen"]);
  assert.equal(countOutings(db, HOUSEHOLD_USER_ID, { town: "Reutlingen", payoff: ["tiere"] }), 2);
  assert.deepEqual(found(db, { town: "Reutlingen", limit: 1, offset: 1 }).length, 1);
});
