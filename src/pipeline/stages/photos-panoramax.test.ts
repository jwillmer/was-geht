import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { haversineM } from "../../lib/geo.ts";
import { urlHash } from "../../lib/http.ts";
import {
  angleBetween,
  bearingDeg,
  harvestPanoramaxPhotos,
  judgePicture,
  REFUSED_PICTURES,
  normaliseLicence,
  orderForVariety,
  producerName,
  searchUrl,
  type PanoramaxFeature,
} from "./photos-panoramax.ts";
import { MAX_IMAGES_PER_OUTING } from "./photos.ts";

/**
 * The Panoramax gate, and the writer behind it, against pictures the meta-catalogue really
 * returned.
 *
 * Every feature below is a trimmed copy of a search answer from the probe run (exif cut to the
 * one key the gate reads, links and tile matrices dropped). The outing points are then placed
 * relative to each camera, so every distance and heading case is an exact construction on a
 * real picture rather than a hand-invented one. Nothing here touches the network: searches are
 * answered from `fetch_cache`, and `fetch` itself is a stub that fails the test if a seeded
 * search is ever asked for again.
 */

/** A 360° road panorama, Villa Moser, Stuttgart. The kind 15 of 17 hit outings got only. */
const PANO: PanoramaxFeature = {
  id: "ace5d2c5-563a-46f3-99e8-3fb7d17fd2da",
  collection: "9840413c-0b0e-438a-ae30-6c605345a16a",
  geometry: { type: "Point", coordinates: [9.18667791, 48.80730059] },
  providers: [{ name: "Martin Rust", roles: ["producer"] }],
  assets: {
    hd: { href: "https://panoramax.openstreetmap.fr/images/ac/e5/d2/c5/563a-46f3-99e8-3fb7d17fd2da.jpg", type: "image/jpeg" },
    sd: { href: "https://panoramax.openstreetmap.fr/derivates/ac/e5/d2/c5/563a-46f3-99e8-3fb7d17fd2da/sd.jpg", type: "image/jpeg" },
  },
  properties: {
    license: "CC-BY-SA-4.0",
    "view:azimuth": 337,
    "pers:interior_orientation": { field_of_view: 360 },
    exif: { "Xmp.GPano.ProjectionType": "equirectangular" },
  },
};

/** A flat 102° frame, Unterer Schlossgarten. */
const ENSCHA: PanoramaxFeature = {
  id: "27587e77-4413-4285-b5f6-e80550ce3d9b",
  collection: "04aab2a5-aecd-488c-a7ca-f8b2f3ae224d",
  geometry: { type: "Point", coordinates: [9.1974793, 48.7932491] },
  providers: [{ name: "enscha", roles: ["producer"] }],
  assets: {
    hd: { href: "https://panoramax.openstreetmap.fr/images/27/58/7e/77/4413-4285-b5f6-e80550ce3d9b.jpg", type: "image/jpeg" },
    sd: { href: "https://panoramax.openstreetmap.fr/derivates/27/58/7e/77/4413-4285-b5f6-e80550ce3d9b/sd.jpg", type: "image/jpeg" },
  },
  properties: {
    license: "CC-BY-SA-4.0",
    "view:azimuth": 60,
    "pers:interior_orientation": { field_of_view: 102 },
  },
};

/**
 * Two 72° frames from ONE sequence, Spielplatz Bahnhofstraße, both heading 20°. They are 36 m
 * apart along the heading, so no single point is within 30 m of both — the gate tests use them
 * as found, and the variety tests use `SEQ_A1_NEXT`, the walk's next frame three metres on.
 */
const SEQ_A1: PanoramaxFeature = {
  id: "f7d0bad8-579e-459d-99d7-274df93a0b7f",
  collection: "56620c08-03c5-453d-b51f-bf28e20ab061",
  geometry: { type: "Point", coordinates: [9.2381892, 48.6771366] },
  providers: [{ name: "5R-MFT", roles: ["producer"] }],
  assets: {
    hd: { href: "https://panoramax.openstreetmap.fr/images/f7/d0/ba/d8/579e-459d-99d7-274df93a0b7f.jpg", type: "image/jpeg" },
    sd: { href: "https://panoramax.openstreetmap.fr/derivates/f7/d0/ba/d8/579e-459d-99d7-274df93a0b7f/sd.jpg", type: "image/jpeg" },
  },
  properties: {
    license: "CC-BY-SA-4.0",
    "view:azimuth": 20,
    "pers:interior_orientation": { field_of_view: 72 },
  },
};
const SEQ_A2: PanoramaxFeature = {
  id: "336392bb-af1d-4b62-9654-7cc8ae3c65ed",
  collection: "56620c08-03c5-453d-b51f-bf28e20ab061",
  geometry: { type: "Point", coordinates: [9.2380098, 48.6768349] },
  providers: [{ name: "5R-MFT", roles: ["producer"] }],
  assets: {
    hd: { href: "https://panoramax.openstreetmap.fr/images/33/63/92/bb/af1d-4b62-9654-7cc8ae3c65ed.jpg", type: "image/jpeg" },
    sd: { href: "https://panoramax.openstreetmap.fr/derivates/33/63/92/bb/af1d-4b62-9654-7cc8ae3c65ed/sd.jpg", type: "image/jpeg" },
  },
  properties: {
    license: "CC-BY-SA-4.0",
    "view:azimuth": 20,
    "pers:interior_orientation": { field_of_view: 72 },
  },
};

/** Uploaded through MapComplete: the app first, the person last. */
const VIA_APP: PanoramaxFeature = {
  id: "d466d3c8-a561-4811-bac2-1b5d229a04d8",
  collection: "a7cf963f-8d1c-4bac-9717-e3149f5f9fff",
  geometry: { type: "Point", coordinates: [8.8718139, 48.7544061] },
  providers: [
    { name: "mapcomplete", roles: ["producer"] },
    { name: "5R-MFT", roles: ["producer"] },
  ],
  assets: {
    hd: { href: "https://panoramax.mapcomplete.org/permanent/d4/66/d3/c8/a561-4811-bac2-1b5d229a04d8.jpg", type: "image/jpeg" },
    sd: { href: "https://panoramax.mapcomplete.org/derivatives/d4/66/d3/c8/a561-4811-bac2-1b5d229a04d8/sd.jpg", type: "image/jpeg" },
  },
  properties: {
    license: "CC-BY-SA-4.0",
    "view:azimuth": 79,
    "pers:interior_orientation": { field_of_view: 72 },
  },
};

const camera = (f: PanoramaxFeature) => ({
  lon: f.geometry!.coordinates![0]!,
  lat: f.geometry!.coordinates![1]!,
});

/** The point `distanceM` metres from `from` along `bearing` (spherical destination formula). */
function pointFrom(
  from: { lat: number; lon: number },
  distanceM: number,
  bearing: number,
): { lat: number; lon: number } {
  const R = 6_371_000;
  const δ = distanceM / R;
  const θ = (bearing * Math.PI) / 180;
  const φ1 = (from.lat * Math.PI) / 180;
  const λ1 = (from.lon * Math.PI) / 180;
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 =
    λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: (φ2 * 180) / Math.PI, lon: (λ2 * 180) / Math.PI };
}

/** A place straight ahead of this camera, `distanceM` away. */
const ahead = (f: PanoramaxFeature, distanceM = 15, offDeg = 0) =>
  pointFrom(camera(f), distanceM, f.properties!["view:azimuth"]! + offDeg);

const withProps = (
  f: PanoramaxFeature,
  props: Partial<NonNullable<PanoramaxFeature["properties"]>>,
): PanoramaxFeature => ({ ...f, properties: { ...f.properties, ...props } });

/** The frame after SEQ_A1 on the same walk: same sequence, three metres further along. */
const SEQ_A1_NEXT: PanoramaxFeature = (() => {
  const at = pointFrom(camera(SEQ_A1), 3, 20);
  return {
    ...SEQ_A1,
    id: "f7d0bad8-0000-4000-8000-000000000002",
    geometry: { type: "Point", coordinates: [at.lon, at.lat] },
    assets: { sd: { href: "https://panoramax.openstreetmap.fr/derivates/next/sd.jpg", type: "image/jpeg" } },
  };
})();

test("two frames of one walk 36 m apart cannot both face one point within 30 m", () => {
  // As found in the probe: the place 10 m ahead of the first frame is 45 m from the second.
  assert.ok(judgePicture(SEQ_A1, ahead(SEQ_A1, 10)).ok);
  assert.deepEqual(judgePicture(SEQ_A2, ahead(SEQ_A1, 10)), { ok: false, reason: "distance" });
});

// ── the gate ────────────────────────────────────────────────────────────────────────────────

test("a flat picture close by and facing the place is accepted, credited and normalised", () => {
  const v = judgePicture(ENSCHA, ahead(ENSCHA, 15));
  assert.ok(v.ok);
  assert.equal(v.picture.licence, "CC BY-SA 4.0");
  assert.equal(v.picture.author, "enscha");
  assert.equal(v.picture.url, ENSCHA.assets!["sd"]!.href, "the 2048-px derivative, not the original");
  assert.equal(v.picture.sourceUrl, `https://api.panoramax.xyz/#focus=pic&pic=${ENSCHA.id}`);
  assert.ok(Math.abs(v.picture.distanceM - 15) < 0.5);
});

test("a 360° picture is refused even standing on the place, facing it", () => {
  // The API skips its heading check for these, which is the whole reason this gate exists.
  assert.deepEqual(judgePicture(PANO, ahead(PANO, 5)), { ok: false, reason: "panorama" });
  // Either sign is enough: the projection alone, with a field of view that claims flat …
  const projOnly = withProps(PANO, { "pers:interior_orientation": { field_of_view: 72 } });
  assert.deepEqual(judgePicture(projOnly, ahead(projOnly, 5)), { ok: false, reason: "panorama" });
  // … a half-horizon stitch with no projection written …
  const wide = withProps(ENSCHA, { "pers:interior_orientation": { field_of_view: 200 } });
  assert.deepEqual(judgePicture(wide, ahead(wide, 5)), { ok: false, reason: "panorama" });
  // … and no stated field of view at all, which we cannot tell from a panorama.
  const unknown = withProps(ENSCHA, { "pers:interior_orientation": {} });
  assert.deepEqual(judgePicture(unknown, ahead(unknown, 5)), { ok: false, reason: "panorama" });
});

test("31 m away is refused, 29 m is not", () => {
  assert.deepEqual(judgePicture(ENSCHA, ahead(ENSCHA, 31)), { ok: false, reason: "distance" });
  assert.ok(judgePicture(ENSCHA, ahead(ENSCHA, 29)).ok);
});

test("a camera looking 40° past the place is refused, 25° is not", () => {
  assert.deepEqual(judgePicture(ENSCHA, ahead(ENSCHA, 15, 40)), { ok: false, reason: "heading" });
  assert.deepEqual(judgePicture(ENSCHA, ahead(ENSCHA, 15, -40)), { ok: false, reason: "heading" });
  assert.ok(judgePicture(ENSCHA, ahead(ENSCHA, 15, 25)).ok);
  // Its back to the place: the street, not the place.
  assert.deepEqual(judgePicture(ENSCHA, ahead(ENSCHA, 15, 180)), { ok: false, reason: "heading" });
  // Standing on the point: the bearing is GPS noise, so the heading proves nothing either way.
  assert.deepEqual(judgePicture(ENSCHA, ahead(ENSCHA, 2)), { ok: false, reason: "heading" });
  assert.ok(judgePicture(ENSCHA, ahead(ENSCHA, 4)).ok);
  // No heading at all proves nothing about what is in frame.
  const blind = withProps(ENSCHA, { "view:azimuth": undefined });
  assert.deepEqual(judgePicture(blind, ahead(ENSCHA, 15)), { ok: false, reason: "heading" });
});

test("headings either side of north are 20° apart, not 340°", () => {
  assert.equal(angleBetween(350, 10), 20);
  assert.equal(angleBetween(10, 350), 20);
  assert.equal(angleBetween(0, 180), 180);
  assert.equal(angleBetween(359, 0), 1);
  // On a real picture: heading 350°, the place due north-east-ish at 10°.
  const north = withProps(ENSCHA, { "view:azimuth": 350 });
  assert.ok(judgePicture(north, pointFrom(camera(north), 15, 10)).ok);
  const northEast = withProps(ENSCHA, { "view:azimuth": 10 });
  assert.ok(judgePicture(northEast, pointFrom(camera(northEast), 15, 350)).ok);
  // And the bearing itself agrees with a constructed point.
  assert.ok(angleBetween(bearingDeg(camera(ENSCHA), pointFrom(camera(ENSCHA), 20, 355)), 355) < 0.01);
});

test("only licences that allow reuse pass, NC and unknown ids do not", () => {
  assert.equal(normaliseLicence("CC-BY-SA-4.0"), "CC BY-SA 4.0");
  assert.equal(normaliseLicence("CC-BY-4.0"), "CC BY 4.0");
  assert.equal(normaliseLicence("CC0"), "CC0");
  assert.equal(normaliseLicence("CC0-1.0"), "CC0");
  assert.equal(normaliseLicence("etalab-2.0"), "Licence Ouverte 2.0");
  for (const bad of ["CC-BY-NC-SA-4.0", "CC-BY-NC-4.0", "CC-BY-ND-4.0", "proprietary", "", undefined]) {
    assert.equal(normaliseLicence(bad), null, String(bad));
  }
  const nc = withProps(ENSCHA, { license: "CC-BY-NC-SA-4.0" });
  assert.deepEqual(judgePicture(nc, ahead(nc)), { ok: false, reason: "licence" });
  const none = withProps(ENSCHA, { license: undefined });
  assert.deepEqual(judgePicture(none, ahead(none)), { ok: false, reason: "licence" });
});

test("no named author, no picture — and the app that uploaded it is not the author", () => {
  const anon = { ...ENSCHA, providers: [] };
  assert.deepEqual(judgePicture(anon, ahead(ENSCHA)), { ok: false, reason: "author" });
  const blank = { ...ENSCHA, providers: [{ name: "  ", roles: ["producer"] }] };
  assert.deepEqual(judgePicture(blank, ahead(ENSCHA)), { ok: false, reason: "author" });
  const hostOnly = { ...ENSCHA, providers: [{ name: "OSM-FR", roles: ["host"] }] };
  assert.deepEqual(judgePicture(hostOnly, ahead(ENSCHA)), { ok: false, reason: "author" });
  const appOnly = { ...ENSCHA, providers: [{ name: "mapcomplete", roles: ["producer"] }] };
  assert.deepEqual(judgePicture(appOnly, ahead(ENSCHA)), { ok: false, reason: "author" });
  // The real MapComplete shape: the person is the last producer.
  assert.equal(producerName(VIA_APP), "5R-MFT");
});

test("a picture missing its id, coordinate or JPEG is refused as incomplete", () => {
  assert.deepEqual(judgePicture({ ...ENSCHA, id: undefined }, ahead(ENSCHA)), { ok: false, reason: "incomplete" });
  assert.deepEqual(judgePicture({ ...ENSCHA, geometry: undefined }, ahead(ENSCHA)), { ok: false, reason: "incomplete" });
  assert.deepEqual(judgePicture({ ...ENSCHA, assets: {} }, ahead(ENSCHA)), { ok: false, reason: "incomplete" });
});

test("one frame per sequence comes before a second from any", () => {
  const place = ahead(SEQ_A1, 10);
  const picks = [SEQ_A1, SEQ_A1_NEXT, ENSCHA]
    .map((f) => {
      const v = judgePicture(f, f === ENSCHA ? ahead(ENSCHA, 25) : place);
      return v.ok ? v.picture : null;
    })
    .filter((p) => p !== null);
  assert.equal(picks.length, 3, "all three pass the gate on their own");
  const ordered = orderForVariety(picks).map((p) => p.id);
  // SEQ_A1_NEXT is nearest (7 m); ENSCHA, further away but another walk, is second; the
  // other frame of the first walk comes last.
  assert.deepEqual(ordered, [SEQ_A1_NEXT.id, ENSCHA.id, SEQ_A1.id]);
});

// ── the writer ──────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "../../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let db: Db;
let nextId = 1;
let fetchCalls: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  db = freshDb();
  fetchCalls = [];
  // Any search not seeded below reaches here. 404 answers at once and is not retried, so a
  // test that strays fails on its counts rather than hanging in `cachedFetch`'s backoff.
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls.push(String(input));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  db.close();
});

function addOuting(at: { lat: number; lon: number }, opts: { driveMinutes?: number; endorsement?: number } = {}): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, drive_minutes,
                         endorsement, discovery, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'u0v9xyz', 'published', ?, ?, 'anchor', '2026-01-01', '2026-01-01')`,
  ).run(id, `outing-${id}`, `Spielplatz ${id}`, `spielplatz ${id}`, at.lat, at.lon,
    opts.driveMinutes ?? 20, opts.endorsement ?? 0);
  return id;
}

function addImage(outingId: number, rights: "free" | "unverified", sourceUrl: string | null = null): void {
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, source_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(outingId, rights === "free" ? "wikimedia" : "web", `https://example.invalid/${Math.random()}.jpg`,
    rights, sourceUrl, nowIso());
}

/** Answer the search for this point from the cache, as a previous run would have stored it. */
function seedSearch(at: { lat: number; lon: number }, body: string, status = 200): void {
  const url = searchUrl(at.lat, at.lon);
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body) VALUES (?, ?, ?, ?, ?)`,
  ).run(urlHash(url), url, nowIso(), status, body);
}

const answer = (...features: PanoramaxFeature[]) => JSON.stringify({ features, links: [] });

type Row = {
  tier: string; rights: string; licence: string; author: string; attribution: string;
  url: string; source_url: string; distance_m: number;
};
const panoramaxRows = (outingId: number): Row[] =>
  db.prepare(
    `SELECT tier, rights, licence, author, attribution, url, source_url, distance_m
       FROM image WHERE outing_id = ? AND source_url LIKE 'https://api.panoramax.xyz/%'
      ORDER BY id`,
  ).all(outingId) as Row[];

test("writes at most two street-level rows, from different sequences, credited", async () => {
  const place = ahead(SEQ_A1, 10);
  const id = addOuting(place);
  // ENSCHA is nowhere near this place; re-centre it so it faces the same point from 25 m.
  const enschaHere = {
    ...ENSCHA,
    geometry: { type: "Point", coordinates: [pointFrom(place, 25, 240).lon, pointFrom(place, 25, 240).lat] },
    properties: { ...ENSCHA.properties, "view:azimuth": 60 },
  };
  seedSearch(place, answer(PANO, SEQ_A1, SEQ_A1_NEXT, enschaHere, SEQ_A2));

  const stats = await harvestPanoramaxPhotos(db);
  assert.equal(fetchCalls.length, 0, "answered from the cache");
  assert.equal(stats.considered, 1);
  assert.equal(stats.stored, 2, "capped at two although three passed");
  assert.equal(stats.improved, 1);
  assert.equal(stats.rejectedPanorama, 1);
  assert.equal(stats.rejectedDistance, 1, "SEQ_A2, 45 m off");
  assert.equal(stats.failed, 0);

  const rows = panoramaxRows(id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.source_url), [
    `https://api.panoramax.xyz/#focus=pic&pic=${SEQ_A1_NEXT.id}`,
    `https://api.panoramax.xyz/#focus=pic&pic=${ENSCHA.id}`,
  ], "the second pick is the other walk, not the next frame of the first");
  for (const r of rows) {
    assert.equal(r.tier, "mapillary");
    assert.equal(r.rights, "free");
    assert.equal(r.licence, "CC BY-SA 4.0");
    assert.equal(r.attribution, `© ${r.author} · Panoramax`);
  }
  assert.equal(rows[0]!.author, "5R-MFT");
  assert.equal(rows[0]!.url, SEQ_A1_NEXT.assets!["sd"]!.href);
  assert.equal(rows[0]!.distance_m, 7);
});

test("a re-run stores nothing twice", async () => {
  const place = ahead(SEQ_A1, 10);
  const id = addOuting(place);
  seedSearch(place, answer(SEQ_A1));

  assert.equal((await harvestPanoramaxPhotos(db)).stored, 1);
  const again = await harvestPanoramaxPhotos(db);
  assert.equal(again.stored, 0);
  assert.equal(again.alreadyHeld, 1);
  assert.equal(panoramaxRows(id).length, 1);
});

/** A street-level row a previous run stored, by its viewer page. */
function addStreetRow(outingId: number, sourceUrl: string): void {
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, rights, source_url, created_at)
     VALUES (?, 'mapillary', ?, 'free', ?, ?)`,
  ).run(outingId, `https://example.invalid/${Math.random()}.jpg`, sourceUrl, nowIso());
}

test("two per outing holds across runs, not per run", async () => {
  // Two Panoramax rows from an earlier run, still under three free pictures.
  const place = ahead(SEQ_A1, 10);
  const id = addOuting(place);
  addStreetRow(id, "https://api.panoramax.xyz/#focus=pic&pic=earlier-1");
  addStreetRow(id, "https://api.panoramax.xyz/#focus=pic&pic=earlier-2");
  seedSearch(place, answer(SEQ_A1));

  const stats = await harvestPanoramaxPhotos(db);
  assert.equal(stats.considered, 0, "no room left for this stage, so not even considered");
  assert.equal(stats.stored, 0);
  assert.equal(panoramaxRows(id).length, 2);
});

test("Mapillary rows share the tier but not Panoramax's two", async () => {
  const place = ahead(SEQ_A1, 10);
  const id = addOuting(place);
  addStreetRow(id, "https://www.mapillary.com/app/?pKey=1");
  addStreetRow(id, "https://www.mapillary.com/app/?pKey=2");
  seedSearch(place, answer(SEQ_A1));

  assert.equal((await harvestPanoramaxPhotos(db)).stored, 1);
  assert.equal(panoramaxRows(id).length, 1);
});

test("never takes a card past the maximum, and leaves full cards alone", async () => {
  const place = ahead(SEQ_A1, 10);
  // One slot left: two free pictures (under the floor of three) plus unverified stand-ins.
  const nearlyFull = addOuting(place);
  addImage(nearlyFull, "free");
  addImage(nearlyFull, "free");
  for (let i = 0; i < MAX_IMAGES_PER_OUTING - 3; i++) addImage(nearlyFull, "unverified");
  seedSearch(place, answer(SEQ_A1, SEQ_A1_NEXT));

  // Full, though short of free pictures: not even considered.
  const fullPlace = pointFrom(place, 5_000, 90);
  const full = addOuting(fullPlace);
  for (let i = 0; i < MAX_IMAGES_PER_OUTING; i++) addImage(full, "unverified");

  // Enough free pictures already: not this stage's business.
  const donePlace = pointFrom(place, 9_000, 90);
  const done = addOuting(donePlace);
  for (let i = 0; i < 3; i++) addImage(done, "free");

  const stats = await harvestPanoramaxPhotos(db);
  assert.equal(stats.considered, 1);
  assert.equal(stats.stored, 1);
  const count = (o: number) =>
    (db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = ?").get(o) as { n: number }).n;
  assert.equal(count(nearlyFull), MAX_IMAGES_PER_OUTING);
  assert.equal(count(full), MAX_IMAGES_PER_OUTING);
  assert.equal(fetchCalls.length, 0);
});

test("an HTTP failure is counted as a failure, never as 'Panoramax has nothing'", async () => {
  const empty = addOuting({ lat: 48.5, lon: 9.2 });
  seedSearch({ lat: 48.5, lon: 9.2 }, answer());
  const broken = addOuting({ lat: 48.6, lon: 9.3 });
  seedSearch({ lat: 48.6, lon: 9.3 }, "<html>bad gateway</html>");
  const live = addOuting({ lat: 48.7, lon: 9.4 }); // not seeded: goes to the stubbed network

  const stats = await harvestPanoramaxPhotos(db);
  assert.equal(stats.considered, 3);
  assert.equal(stats.noPicture, 1, "only the real empty answer");
  assert.equal(stats.failed, 2, "the unreadable body and the 404");
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0]!.startsWith("https://api.panoramax.xyz/api/search?place_position=9.4,48.7&"));
  assert.ok(fetchCalls[0]!.includes("filter=field_of_view%20%3C%20360"));
  for (const o of [empty, broken, live]) assert.equal(panoramaxRows(o).length, 0);
});

test("five failed searches in a row stop the run and mark it failed", async () => {
  // Not seeded: every one goes to the stubbed network and comes back 404.
  for (let i = 0; i < 6; i++) addOuting({ lat: 48.4 + i * 0.01, lon: 9.1 });
  await assert.rejects(harvestPanoramaxPhotos(db), /5 Panoramax searches in a row failed/);
  const run = db.prepare("SELECT status FROM pipeline_run ORDER BY id DESC LIMIT 1").get() as { status: string };
  assert.equal(run.status, "failed");
  assert.equal(fetchCalls.length, 5, "stopped at the fifth, the sixth never asked");
});

test("cached failures are counted but do not stop the run", async () => {
  // A 404 from an earlier run is replayed from the cache until --force. Five of those must not
  // stop every later run before it asks Panoramax anything.
  for (let i = 0; i < 6; i++) {
    const at = { lat: 48.4 + i * 0.01, lon: 9.1 };
    addOuting(at);
    seedSearch(at, "not found", 404);
  }
  const stats = await harvestPanoramaxPhotos(db);
  assert.equal(stats.failed, 6);
  assert.equal(stats.noPicture, 0);
  assert.equal(fetchCalls.length, 0);
});

test("the constructed points are where they claim to be", () => {
  // Guards the helper every case above leans on.
  const p = pointFrom(camera(ENSCHA), 30, 123);
  assert.ok(Math.abs(haversineM(camera(ENSCHA), p) - 30) < 0.01);
  assert.ok(angleBetween(bearingDeg(camera(ENSCHA), p), 123) < 0.01);
});

test("a picture a human refused is refused before any gate, even when it would pass", () => {
  const id = [...REFUSED_PICTURES][0]!;
  const same = { ...ENSCHA, id } as PanoramaxFeature;
  assert.ok(judgePicture(ENSCHA, ahead(ENSCHA, 10)).ok);
  assert.deepEqual(judgePicture(same, ahead(same, 10)), { ok: false, reason: "refused" });
});
