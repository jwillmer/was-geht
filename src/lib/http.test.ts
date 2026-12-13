/**
 * The fetch cache, and the question Overpass has to ask it before it sleeps.
 *
 * `isCached` exists only so `runQuery` can tell a free call from a network one BEFORE
 * making it. That makes agreement with `cachedFetch` the whole point of the thing: a probe
 * that said "fresh" where the fetch said "stale" would skip a politeness gap we owe a free
 * public service, and one that said "stale" where the fetch said "fresh" would put the nine
 * minutes of pointless sleeping straight back. Both directions are tested.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { cachedFetch, isCached, urlHash } from "./http.ts";
import type { Db } from "../db/index.ts";

const URL = "https://overpass-api.de/api/interpreter";

/** A database holding just `fetch_cache`, so no migration has to run for this. */
function scratchDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE fetch_cache (
    url_hash TEXT PRIMARY KEY, url TEXT NOT NULL, fetched_at TEXT NOT NULL,
    status INTEGER NOT NULL, body TEXT NOT NULL)`);
  return db as unknown as Db;
}

function seed(db: Db, url: string, body: string, fetchedAt: string, reqBody = ""): void {
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body) VALUES (?, ?, ?, ?, ?)`,
  ).run(urlHash(url, reqBody), url, fetchedAt, 200, body);
}

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

test("an empty cache is not a hit", () => {
  assert.equal(isCached(scratchDb(), URL), false);
});

test("a fresh row is a hit, and cachedFetch agrees without touching the network", async () => {
  const db = scratchDb();
  seed(db, URL, "elements", ago(DAY));
  assert.equal(isCached(db, URL), true);
  const res = await cachedFetch(db, URL);
  assert.equal(res.cached, true);
  assert.equal(res.body, "elements");
});

test("a row past its max age is not a hit", () => {
  const db = scratchDb();
  seed(db, URL, "old", ago(40 * DAY));
  assert.equal(isCached(db, URL), false);
});

test("the probe honours a caller's own maxAgeMs, in both directions", () => {
  const db = scratchDb();
  seed(db, URL, "x", ago(2 * DAY));
  assert.equal(isCached(db, URL, { maxAgeMs: DAY }), false);
  assert.equal(isCached(db, URL, { maxAgeMs: 10 * DAY }), true);
});

test("force is never a hit — it is the flag that means go and ask", () => {
  const db = scratchDb();
  seed(db, URL, "x", ago(DAY));
  assert.equal(isCached(db, URL), true);
  assert.equal(isCached(db, URL, { force: true }), false);
});

test("the POST body is part of the identity, so two queries do not share an answer", () => {
  const db = scratchDb();
  seed(db, URL, "a", ago(DAY), "data=one");
  assert.equal(isCached(db, URL, { body: "data=one" }), true);
  assert.equal(isCached(db, URL, { body: "data=two" }), false);
  // And a body-less probe is a third thing again, not a wildcard over the two above.
  assert.equal(isCached(db, URL), false);
});

test("a cached non-200 still counts as cached — cachedFetch would return it too", async () => {
  const db = scratchDb();
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body) VALUES (?, ?, ?, ?, ?)`,
  ).run(urlHash(URL, ""), URL, ago(DAY), 504, "overloaded");
  assert.equal(isCached(db, URL), true);
  const res = await cachedFetch(db, URL);
  assert.equal(res.cached, true);
  assert.equal(res.status, 504);
});

test("an unreadable fetched_at is a miss, not a permanent hit", () => {
  // The inline code this replaced got this from `NaN < maxAge` being false. The sign flipped
  // when it moved into `freshRow`, and `NaN >= maxAge` is false too — which would have made
  // an undatable row fresh forever.
  const db = scratchDb();
  seed(db, URL, "x", "not a date");
  assert.equal(isCached(db, URL), false);
});
