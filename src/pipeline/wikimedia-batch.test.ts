import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { urlHash } from "../lib/http.ts";
import { commonsFilesFromTitles } from "./stages/photos.ts";
import { articlePhotoTitles, parseArticle, parseArticles } from "./stages/wikipedia-geo.ts";

/**
 * Asking Wikimedia about fifty things at once, and getting the right answer back for each.
 *
 * These stages used to ask about one file, or one article, per request — 2 501 single-item
 * lookups in the fetch cache — and the API has always accepted fifty. Batching is a pure
 * saving on round trips ONLY while every answer comes back attached to the thing it is an
 * answer about, and MediaWiki makes that harder than it looks:
 *
 *   - the response is keyed by PAGE and arrives in whatever order the API pleases, never in
 *     the order the batch was asked in;
 *   - titles are silently rewritten to a canonical spelling, reported separately;
 *   - `imlimit` caps images across the whole REQUEST, not per page;
 *   - a page can simply be absent from a response that answered for its neighbours.
 *
 * Every one of those, got wrong, puts one place's photograph on another place's card — which
 * on a swipe card IS the claim, and is the exact failure ADR 0002 exists to prevent. So the
 * mapping is pinned here rather than trusted.
 *
 * The network is unplugged for the whole file. Every response below is seeded into
 * `fetch_cache` by URL, so a request that does not come back as a cache hit fails loudly
 * instead of quietly reaching Wikimedia and passing for the wrong reason.
 */

globalThis.fetch = (async () => {
  throw new Error("these tests are offline; every response is seeded into fetch_cache");
}) as typeof fetch;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

/**
 * The URL `fileMetaByTitles` builds, rebuilt here.
 *
 * A second copy of a rule is normally the bug this repository writes essays about, and it is
 * safe in this one place only because the copy cannot rot silently: if it ever stops matching
 * what the stage asks for, the seeded row is not found, the stubbed `fetch` throws, and every
 * test below fails.
 */
const commonsTitlesUrl = (titles: string[]): string =>
  `https://commons.wikimedia.org/w/api.php?action=query&titles=` +
  `${encodeURIComponent(titles.join("|"))}` +
  `&prop=imageinfo&iiprop=url%7Csize%7Cextmetadata&iiurlwidth=960` +
  `&format=json&formatversion=2`;

const seed = (db: DatabaseSync, url: string, body: unknown): void => {
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body)
     VALUES (?, ?, ?, 200, ?)`,
  ).run(urlHash(url), url, new Date().toISOString(), JSON.stringify(body));
};

/** A request that came back and was no use. `cachedFetch` replays a status as faithfully as a body. */
const seedStatus = (db: DatabaseSync, url: string, status: number): void => {
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body)
     VALUES (?, ?, ?, ?, '')`,
  ).run(urlHash(url), url, new Date().toISOString(), status);
};

/** A page Commons will hand over: freely licensed, with a named author. */
const usablePage = (title: string, author: string): Record<string, unknown> => ({
  pageid: Math.abs([...title].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % 1_000_000,
  ns: 6,
  title,
  imageinfo: [
    {
      thumburl: `https://upload.wikimedia.org/${encodeURIComponent(title.slice(5))}?x=1`,
      url: `https://upload.wikimedia.org/${encodeURIComponent(title.slice(5))}`,
      descriptionurl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(title)}`,
      thumbwidth: 960,
      thumbheight: 640,
      extmetadata: {
        LicenseShortName: { value: "CC BY-SA 4.0" },
        Artist: { value: `<a href="/wiki/User:X">${author}</a>` },
      },
    },
  ],
});

// ── the mapping: one answer, attached to the file it is an answer about ────────────────

test("a batched answer reaches the title it belongs to, whatever order it arrives in", async () => {
  // THE FAILURE THIS PINS: the response walked in parallel with the request. MediaWiki
  // returns pages in its own order, so a positional match hands Burg Teck's licence and
  // photographer to the Nebelhöhle's card — a credited, correctly licensed photograph of
  // somewhere else, which is indistinguishable from success in every count we keep.
  const db = freshDb();
  const asked = ["File:Burg Teck.jpg", "File:Nebelhoehle.jpg", "File:Wielandstein.jpg"];
  seed(db, commonsTitlesUrl(asked), {
    query: {
      pages: [
        usablePage("File:Wielandstein.jpg", "Dritter Fotograf"),
        usablePage("File:Burg Teck.jpg", "Erster Fotograf"),
        usablePage("File:Nebelhoehle.jpg", "Zweiter Fotograf"),
      ],
    },
  });

  const out = await commonsFilesFromTitles(db, asked, false);

  const author = (t: string): string | null | undefined => {
    const l = out.get(t);
    return l?.ok ? l.meta.author : undefined;
  };
  assert.equal(author("File:Burg Teck.jpg"), "Erster Fotograf");
  assert.equal(author("File:Nebelhoehle.jpg"), "Zweiter Fotograf");
  assert.equal(author("File:Wielandstein.jpg"), "Dritter Fotograf");
  // And the URL travels with the credit, because the two together are the claim.
  const teck = out.get("File:Burg Teck.jpg");
  assert.ok(teck?.ok && teck.meta.url.includes("Burg%20Teck.jpg"));
  // The tracking parameters Commons appends are not part of the file.
  assert.ok(teck?.ok && !teck.meta.url.includes("?"));
});

test("a title Commons rewrites is still answered under the name we asked by", async () => {
  // Commons canonicalises a title and reports the rewrite in `normalized`. Without following
  // it the answer lands under a key nobody asked for and the file reads as one Commons does
  // not hold — a photograph silently dropped rather than mis-attributed, but dropped.
  const db = freshDb();
  const asked = ["File:burg_teck.jpg"];
  seed(db, commonsTitlesUrl(asked), {
    query: {
      normalized: [{ from: "File:burg_teck.jpg", to: "File:Burg teck.jpg" }],
      pages: [usablePage("File:Burg teck.jpg", "Erster Fotograf")],
    },
  });

  const out = await commonsFilesFromTitles(db, asked, false);
  const lookup = out.get("File:burg_teck.jpg");
  assert.ok(lookup?.ok, "the rewritten title is matched back to the asked one");
  assert.equal(lookup.meta.author, "Erster Fotograf");
});

test("two spellings of one file both get the answer, rather than one of them losing it", async () => {
  // `Image:` is an alias of `File:` on Commons, so both asked titles normalise onto ONE page
  // and the response carries one page for the two of them. A response-first walk sets the
  // answer for whichever spelling `normalized` names and leaves the other looking missing.
  const db = freshDb();
  // Only the distinct titles are asked for — `Image:` and `File:` differ before Commons'
  // rewrite, so both go into the request.
  const asked = ["Image:Burg Teck.jpg", "File:Burg Teck.jpg"];
  seed(db, commonsTitlesUrl(asked), {
    query: {
      normalized: [{ from: "Image:Burg Teck.jpg", to: "File:Burg Teck.jpg" }],
      pages: [usablePage("File:Burg Teck.jpg", "Erster Fotograf")],
    },
  });

  const out = await commonsFilesFromTitles(db, asked, false);
  assert.ok(out.get("Image:Burg Teck.jpg")?.ok, "the alias spelling is answered");
  assert.ok(out.get("File:Burg Teck.jpg")?.ok, "and so is the canonical one");
});

test("one refused file in a batch refuses only itself", async () => {
  // The point of batching is that fifty decisions cost one request. It would not be worth
  // having if one bad file in the fifty could take the other forty-nine with it — and it
  // would be actively dangerous the other way round, if a refusal leaked onto a neighbour.
  const db = freshDb();
  const asked = [
    "File:Burg Teck.jpg",
    "File:Nicht auf Commons.jpg",
    "File:Kein Autor.jpg",
    "File:Unfreie Lizenz.jpg",
    "File:Wielandstein.jpg",
  ];
  const noAuthor = usablePage("File:Kein Autor.jpg", "x");
  (noAuthor["imageinfo"] as Array<Record<string, unknown>>)[0]!["extmetadata"] = {
    LicenseShortName: { value: "CC BY-SA 4.0" },
  };
  const notFree = usablePage("File:Unfreie Lizenz.jpg", "Vierter Fotograf");
  (notFree["imageinfo"] as Array<Record<string, unknown>>)[0]!["extmetadata"] = {
    LicenseShortName: { value: "CC BY-NC-SA 3.0" },
    Artist: { value: "Vierter Fotograf" },
  };
  seed(db, commonsTitlesUrl(asked), {
    query: {
      pages: [
        usablePage("File:Burg Teck.jpg", "Erster Fotograf"),
        { ns: 6, title: "File:Nicht auf Commons.jpg", missing: true },
        noAuthor,
        notFree,
        usablePage("File:Wielandstein.jpg", "Dritter Fotograf"),
      ],
    },
  });

  const out = await commonsFilesFromTitles(db, asked, false);
  assert.ok(out.get("File:Burg Teck.jpg")?.ok);
  assert.ok(out.get("File:Wielandstein.jpg")?.ok);
  assert.deepEqual(out.get("File:Nicht auf Commons.jpg"), { ok: false, reason: "missing" });
  assert.deepEqual(out.get("File:Kein Autor.jpg"), { ok: false, reason: "author" });
  assert.deepEqual(out.get("File:Unfreie Lizenz.jpg"), { ok: false, reason: "licence" });
});

test("a title the response never mentions is UNANSWERED, not refused", async () => {
  // The difference decides whether a caller reports a failure or a refusal, and the two mean
  // opposite things: "Commons has no such file" is a decision about this photograph, and "the
  // request came back short" is us not having been told. A short response quietly recorded as
  // fifty refusals would read, in the run summary, exactly like the gate working.
  const db = freshDb();
  const asked = ["File:Burg Teck.jpg", "File:Nie beantwortet.jpg"];
  seed(db, commonsTitlesUrl(asked), {
    query: { pages: [usablePage("File:Burg Teck.jpg", "Erster Fotograf")] },
  });

  const out = await commonsFilesFromTitles(db, asked, false);
  assert.ok(out.get("File:Burg Teck.jpg")?.ok);
  assert.equal(out.has("File:Nie beantwortet.jpg"), false, "absent, and not a refusal");
});

test("a dead request loses its own chunk and no other", async () => {
  // Fifty-one titles are two requests. The first comes back and the second comes back 503 —
  // which must cost exactly the titles that were in it. The alternative, an exception out of
  // the batch helper, would throw away fifty answers already paid for.
  const db = freshDb();
  const asked = Array.from({ length: 51 }, (_, i) => `File:Datei ${i}.jpg`);
  seed(db, commonsTitlesUrl(asked.slice(0, 50)), {
    query: { pages: asked.slice(0, 50).map((t) => usablePage(t, "Erster Fotograf")) },
  });
  seedStatus(db, commonsTitlesUrl(asked.slice(50)), 503);

  const out = await commonsFilesFromTitles(db, asked, false);
  assert.equal(out.size, 50, "the answered chunk stands");
  assert.ok(out.get("File:Datei 0.jpg")?.ok);
  assert.ok(out.get("File:Datei 49.jpg")?.ok);
  assert.equal(out.has("File:Datei 50.jpg"), false, "the dead chunk is unanswered, not refused");
});

test("asking twice for one file costs one slot in the batch", async () => {
  // Two routes can name the same file for one outing. Commons treats the two spellings as one
  // page, so sending both would spend a slot on an answer already in hand — and the seeded URL
  // here carries only the first spelling, which is what makes the saving observable.
  const db = freshDb();
  seed(db, commonsTitlesUrl(["File:Burg Teck.jpg"]), {
    query: { pages: [usablePage("File:Burg Teck.jpg", "Erster Fotograf")] },
  });

  const out = await commonsFilesFromTitles(
    db,
    ["File:Burg Teck.jpg", "File:Burg_Teck.jpg", "file:burg teck.jpg"],
    false,
  );
  assert.ok(out.get("File:Burg Teck.jpg")?.ok);
  assert.ok(out.get("File:Burg_Teck.jpg")?.ok, "the underscore spelling is the same file");
  assert.ok(out.get("file:burg teck.jpg")?.ok, "and so is the lower-case one");
});

// ── the article batch ─────────────────────────────────────────────────────────────────

const articlePage = (
  pageid: number,
  title: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  pageid,
  ns: 0,
  title,
  extract: `Die ${title} ist eine Burgruine auf der Schwäbischen Alb und einen Ausflug wert.`,
  ...extra,
});

test("an article is picked out of a batched body by ID, never by position", async () => {
  // One body now carries up to twenty articles and `pages` comes back in the API's order, not
  // ours. Reading position zero would give every outing in the chunk the FIRST article's
  // extract and the first article's photographs — twenty cards describing one castle.
  const body = JSON.stringify({
    query: {
      pages: [
        articlePage(300, "Ruine Wielandstein", { images: [{ title: "Datei:Wielandstein.jpg" }] }),
        articlePage(100, "Burg Teck", { images: [{ title: "Datei:Burg Teck.jpg" }] }),
        articlePage(200, "Nebelhöhle", { images: [{ title: "Datei:Nebelhoehle.jpg" }] }),
      ],
    },
  });

  assert.equal(parseArticle(body, 100)?.title, "Burg Teck");
  assert.equal(parseArticle(body, 200)?.title, "Nebelhöhle");
  assert.equal(parseArticle(body, 300)?.title, "Ruine Wielandstein");
  assert.deepEqual(parseArticle(body, 100)?.files, ["File:Burg Teck.jpg"]);
  assert.deepEqual(parseArticle(body, 300)?.files, ["File:Wielandstein.jpg"]);
  assert.equal(parseArticle(body, 999), null, "an id the body never answered for is nothing");
});

test("the repair reads every article in a body, not the first", () => {
  // `wikipedia:repair` audits the stage by replaying this parser over the bodies the stage
  // received. If it read one article per body it would report the other nineteen outings of
  // every chunk as "article not cached" — an audit excusing itself from most of its job.
  const body = JSON.stringify({
    query: {
      pages: [
        articlePage(100, "Burg Teck"),
        { ns: 0, title: "Gibt Es Nicht", missing: true },
        articlePage(200, "Nebelhöhle"),
      ],
    },
  });
  assert.deepEqual(
    parseArticles(body).map((a) => a.title),
    ["Burg Teck", "Nebelhöhle"],
    "a missing page is not an article, and does not stop the ones around it",
  );
});

test("a batched body still shows a page only its first twenty files", () => {
  // `imlimit` caps images across the whole REQUEST, so the batch has to ask for the maximum
  // and re-apply the per-page cap here. Without that, the twenty-first file of a long article
  // would reach the name gate where the one-page-at-a-time version never showed it — batching
  // changing WHICH photographs are considered, which is exactly what it must not do.
  const many = Array.from({ length: 30 }, (_, i) => ({
    title: `Datei:Burg Hohenneuffen ${String(i).padStart(2, "0")}.jpg`,
  }));
  const body = JSON.stringify({
    query: { pages: [articlePage(100, "Burg Hohenneuffen", { images: many })] },
  });

  const article = parseArticle(body, 100);
  assert.equal(article?.files.length, 20);
  assert.equal(article?.files.at(-1), "File:Burg Hohenneuffen 19.jpg");
  assert.equal(article?.hasLead, false, "no pageimage, so nothing in position zero is exempt");
  // And the gate downstream sees the same twenty and no more.
  assert.equal(articlePhotoTitles(article!).titles.length, 20);
});

test("the lead image is counted outside the per-page cap, as it always was", () => {
  // `piprop=original` is a different property from `prop=images` and was never subject to
  // `imlimit`. The lead plus twenty page files is what one request returned before batching.
  const many = Array.from({ length: 30 }, (_, i) => ({
    title: `Datei:Burg Hohenneuffen ${String(i).padStart(2, "0")}.jpg`,
  }));
  const body = JSON.stringify({
    query: {
      pages: [
        articlePage(100, "Burg Hohenneuffen", {
          original: { source: "https://upload.wikimedia.org/wikipedia/commons/3/3a/Teck.jpg" },
          images: many,
        }),
      ],
    },
  });

  const article = parseArticle(body, 100);
  assert.equal(article?.hasLead, true);
  assert.equal(article?.files[0], "File:Teck.jpg");
  assert.equal(article?.files.length, 21);
});
