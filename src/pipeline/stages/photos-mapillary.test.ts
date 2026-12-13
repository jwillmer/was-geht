import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import {
  bearingDeg,
  gateImage,
  harvestMapillaryPhotos,
  headingDiff,
  mapillaryPageUrl,
  type MapillaryImage,
  pickCandidates,
} from "./photos-mapillary.ts";

/**
 * The Mapillary stage against an in-memory database and a stubbed `fetch`.
 *
 * Every response body below is shaped as the API answers: `{ "data": [ … ] }` for a search
 * (https://www.mapillary.com/developer/api-documentation), GeoJSON `[lon, lat]` points, and
 * the error bodies as Mapillary actually sent them when probed on 2026-12-11 — an unparseable
 * token is HTTP 401 `OAuthException` code 190, an outage is HTTP 500 code 2 `is_transient`.
 * The 429 body is the one the docs print for "Application request limit reached". A mock that
 * answered a bad token with an empty `data` array would be kinder than the service, and would
 * let a refused token pass for a place with no pictures.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

const TOKEN = "MLY|1234|test-token-not-real";
const PLACE = { lat: 48.4831, lon: 9.2522 };

let db: Db;
let nextId = 1;
let calls: Array<{ url: string; auth: string | null }> = [];
let answer: (url: string) => Response = () => {
  throw new Error("no answer set");
};

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const tokenBefore = process.env.MAPILLARY_ACCESS_TOKEN;

beforeEach(() => {
  db = new DatabaseSync(":memory:") as unknown as Db;
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  nextId = 1;
  calls = [];
  process.env.MAPILLARY_ACCESS_TOKEN = TOKEN;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization") });
    return answer(url);
  }) as typeof fetch;
  // The polite gap and `cachedFetch`'s retry back-off are real waits in production. Here they
  // run at once, so no test depends on how fast the runner is or pays 28 s for a 500.
  globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  if (tokenBefore === undefined) delete process.env.MAPILLARY_ACCESS_TOKEN;
  else process.env.MAPILLARY_ACCESS_TOKEN = tokenBefore;
});

function makeOuting(opts: { lat?: number; lon?: number; freeImages?: number } = {}): number {
  const id = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, municipality, status,
                         discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'u0v9xyz', 'Eningen unter Achalm', 'published', 'anchor', 10,
             '2026-01-01', '2026-01-01')`,
  ).run(id, `outing-${id}`, `Testplatz ${id}`, `testplatz ${id}`, opts.lat ?? PLACE.lat, opts.lon ?? PLACE.lon);
  for (let i = 0; i < (opts.freeImages ?? 0); i++) {
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, rights, created_at)
       VALUES (?, 'wikimedia', ?, 'free', '2026-01-01')`,
    ).run(id, `https://upload.wikimedia.org/x/${id}-${i}.jpg`);
  }
  return id;
}

/**
 * A camera `distanceM` from the place, standing on compass side `side` of it (0 = north of
 * the place), facing `facing` degrees. Facing the place straight on is `(side + 180) % 360`.
 */
/**
 * Overrides for one fixture. `undefined` is allowed on purpose: the API OMITS a field it does not
 * have, and a test writes `creator: undefined` to mean exactly that absence.
 */
type Overrides = { [K in keyof MapillaryImage]?: MapillaryImage[K] | undefined };

function camera(distanceM: number, side: number, facing: number, extra: Overrides = {}): MapillaryImage {
  const rad = (side * Math.PI) / 180;
  const lat = PLACE.lat + (distanceM * Math.cos(rad)) / 111_320;
  const lon = PLACE.lon + (distanceM * Math.sin(rad)) / (111_320 * Math.cos((PLACE.lat * Math.PI) / 180));
  const id = extra.id ?? String(1_000_000_000_000 + Math.floor(Math.random() * 1e9));
  return {
    id,
    thumb_1024_url: `https://scontent-fra5-1.xx.fbcdn.net/m1/v/t6/An_${id}?stp=s1024x768&ccb=10-5&oh=00_x&oe=69A1B2C3&_nc_sid=201bca`,
    computed_geometry: { type: "Point", coordinates: [lon, lat] },
    geometry: { type: "Point", coordinates: [lon, lat] },
    computed_compass_angle: facing,
    compass_angle: facing,
    camera_type: "perspective",
    is_pano: false,
    creator: { username: "strassenfoto", id: "102938475610" },
    captured_at: 1_690_000_000_000,
    sequence: `seq-${id}`,
    width: 4032,
    height: 3024,
    ...extra,
  } as MapillaryImage;
}

const facingPlace = (distanceM: number, side: number, extra: Overrides = {}): MapillaryImage =>
  camera(distanceM, side, (side + 180) % 360, extra);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const search = (images: MapillaryImage[]): Response => json(200, { data: images });

const imageRows = (outingId: number) =>
  db
    .prepare(
      `SELECT tier, url, width, height, licence, attribution, author, source_url, distance_m, rights
         FROM image WHERE outing_id = ? AND tier = 'mapillary' ORDER BY id`,
    )
    .all(outingId) as Array<Record<string, unknown>>;

// ---------------------------------------------------------------------------------------
// The gate, on its own.

test("the bearing and the wrap-around are computed, not assumed", () => {
  assert.ok(Math.abs(bearingDeg({ lat: 48, lon: 9 }, { lat: 48.001, lon: 9 }) - 0) < 0.01);
  assert.ok(Math.abs(bearingDeg({ lat: 48, lon: 9 }, { lat: 48, lon: 9.001 }) - 90) < 0.1);
  assert.ok(Math.abs(bearingDeg({ lat: 48.001, lon: 9 }, { lat: 48, lon: 9 }) - 180) < 0.01);
  assert.equal(headingDiff(350, 10), 20);
  assert.equal(headingDiff(10, 350), 20);
  assert.equal(headingDiff(0, 180), 180);
  assert.equal(headingDiff(725, 5), 0);
});

test("a camera 15 m away facing the place passes, with the row's numbers", () => {
  const v = gateImage(facingPlace(15, 200), PLACE);
  assert.ok(v.ok);
  assert.ok(Math.abs(v.candidate.distanceM - 15) < 0.5);
  assert.equal(v.candidate.author, "strassenfoto");
  assert.equal(v.candidate.width, 1024);
  assert.equal(v.candidate.height, 768);
});

test("a 360° picture is refused, whichever way the API says so", () => {
  for (const extra of [
    { camera_type: "equirectangular" },
    { camera_type: "spherical" },
    { is_pano: true },
    { camera_type: undefined },
    { camera_type: "cylindrical" },
  ]) {
    const v = gateImage(facingPlace(10, 0, extra), PLACE);
    assert.deepEqual(v, { ok: false, reason: "pano" }, JSON.stringify(extra));
  }
  // Fisheye is a flat projection with a view axis, and is accepted.
  assert.ok(gateImage(facingPlace(10, 0, { camera_type: "fisheye" }), PLACE).ok);
});

test("31 m is refused, and so is standing on the point", () => {
  assert.deepEqual(gateImage(facingPlace(31, 90), PLACE), { ok: false, reason: "distance" });
  assert.ok(gateImage(facingPlace(29, 90), PLACE).ok);
  assert.deepEqual(gateImage(facingPlace(1, 90), PLACE), { ok: false, reason: "distance" });
});

test("a camera pointing 40° off the place is refused, 25° is not", () => {
  // Camera south of the place: bearing to it is 0°.
  assert.deepEqual(gateImage(camera(15, 180, 40), PLACE), { ok: false, reason: "heading" });
  assert.deepEqual(gateImage(camera(15, 180, 320), PLACE), { ok: false, reason: "heading" });
  assert.ok(gateImage(camera(15, 180, 25), PLACE).ok);
});

test("350° against a 10° bearing is 20° off, across north, and accepted", () => {
  // Camera on the 190° side: the place lies at a bearing of 10° from it.
  const img = camera(15, 190, 350);
  const [lon, lat] = img.computed_geometry!.coordinates;
  assert.ok(Math.abs(bearingDeg({ lat, lon }, PLACE) - 10) < 0.5);
  assert.ok(gateImage(img, PLACE).ok);
});

test("no named author, no picture", () => {
  for (const creator of [undefined, { id: "1" }, { id: "1", username: "  " }]) {
    assert.deepEqual(gateImage(facingPlace(10, 0, { creator }), PLACE), { ok: false, reason: "author" });
  }
});

test("only the processed heading counts; the raw magnetometer is not a fallback", () => {
  const img = facingPlace(10, 0);
  delete img.computed_compass_angle;
  assert.deepEqual(gateImage(img, PLACE), { ok: false, reason: "incomplete" });
  // The position may fall back to the raw GPS fix.
  const raw = facingPlace(10, 0);
  delete raw.computed_geometry;
  assert.ok(gateImage(raw, PLACE).ok);
});

test("different sequences are taken before a second frame of one pass", () => {
  const mk = (id: string, sequence: string | null, distanceM: number) => ({
    id, sequence, distanceM, thumbUrl: "https://x", author: "a", width: null, height: null,
  });
  const picked = pickCandidates([mk("a", "s1", 5), mk("b", "s1", 6), mk("c", "s2", 20)], 2);
  assert.deepEqual(picked.map((c) => c.id), ["a", "c"]);
  // With only one pass, its second frame is still better than nothing.
  assert.deepEqual(pickCandidates([mk("a", "s1", 5), mk("b", "s1", 6)], 2).map((c) => c.id), ["a", "b"]);
});

// ---------------------------------------------------------------------------------------
// The stage, end to end.

test("without MAPILLARY_ACCESS_TOKEN it asks nobody, writes nothing, and says so", async () => {
  delete process.env.MAPILLARY_ACCESS_TOKEN;
  const id = makeOuting();
  answer = () => {
    throw new Error("must not be called");
  };
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(calls.length, 0);
  assert.equal(stats.considered, 1);
  assert.equal(stats.skippedNoToken, 1);
  assert.equal(stats.stored, 0);
  assert.equal(imageRows(id).length, 0);
  const run = db.prepare("SELECT status FROM pipeline_run WHERE stage = 'photos-mapillary'").get() as { status: string };
  assert.equal(run.status, "ok");
});

test("the token travels in the OAuth header and never in the URL or the cache", async () => {
  makeOuting();
  answer = () => search([]);
  await harvestMapillaryPhotos(db);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.auth, `OAuth ${TOKEN}`);
  assert.ok(!calls[0]!.url.includes("test-token"));
  assert.ok(!calls[0]!.url.includes("access_token"));
  assert.match(calls[0]!.url, /^https:\/\/graph\.mapillary\.com\/images\?bbox=[\d.,-]+&fields=/);
  const cached = db.prepare("SELECT count(*) AS n FROM fetch_cache WHERE url LIKE '%test-token%' OR body LIKE '%test-token%'").get() as { n: number };
  assert.equal(Number(cached.n), 0);
});

test("a good picture is stored as a credited, free Mapillary row", async () => {
  const id = makeOuting();
  const good = facingPlace(12, 45, { id: "4242424242" });
  answer = () => search([good]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.stored, 1);
  assert.equal(stats.improved, 1);
  const [row] = imageRows(id);
  assert.deepEqual({ ...row }, {
    tier: "mapillary",
    url: good.thumb_1024_url,
    width: 1024,
    height: 768,
    licence: "CC BY-SA 4.0",
    attribution: "© strassenfoto · Mapillary",
    author: "strassenfoto",
    source_url: "https://www.mapillary.com/app/?pKey=4242424242",
    distance_m: 12,
    rights: "free",
  });
});

test("every refusal is counted and nothing refused is written", async () => {
  const id = makeOuting();
  answer = () =>
    search([
      facingPlace(10, 0, { camera_type: "equirectangular" }),
      facingPlace(31, 90),
      camera(15, 180, 40),
      facingPlace(10, 270, { creator: undefined }),
    ]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.stored, 0);
  assert.equal(stats.noneAccepted, 1);
  assert.equal(stats.rejectedPano, 1);
  assert.equal(stats.rejectedDistance, 1);
  assert.equal(stats.rejectedHeading, 1);
  assert.equal(stats.rejectedAuthor, 1);
  assert.equal(imageRows(id).length, 0);
});

test("an empty box is a clean no, not a failure", async () => {
  makeOuting();
  answer = () => search([]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.noCandidate, 1);
  assert.equal(stats.failed, 0);
});

test("at most two per outing, from different passes where there are any", async () => {
  const id = makeOuting();
  answer = () =>
    search([
      facingPlace(5, 0, { id: "1", sequence: "A" }),
      facingPlace(6, 10, { id: "2", sequence: "A" }),
      facingPlace(9, 90, { id: "3", sequence: "B" }),
      facingPlace(12, 180, { id: "4", sequence: "C" }),
    ]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.stored, 2);
  assert.deepEqual(
    imageRows(id).map((r) => r.source_url),
    [mapillaryPageUrl("1"), mapillaryPageUrl("3")],
  );
});

test("MAX is never passed and a card already at MIN free pictures is not asked about", async () => {
  // MIN (3) < MAX (8) − the tier's cap (2), so for a card that qualifies the tier cap is the
  // binding limit; the MAX bound is asserted on the result rather than assumed.
  const full = makeOuting({ freeImages: 3 });
  const short = makeOuting({ freeImages: 2 });
  answer = () => search([facingPlace(5, 0, { sequence: "A" }), facingPlace(8, 90, { sequence: "B" }), facingPlace(9, 180, { sequence: "C" })]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.considered, 1);
  assert.equal(calls.length, 1);
  assert.equal(imageRows(full).length, 0);
  const total = db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = ?").get(short) as { n: number };
  assert.ok(Number(total.n) <= 8);
  assert.equal(Number(total.n), 4);
});

test("unverified pictures count against MAX too: a card holding MAX of them gets nothing", async () => {
  // Still short of MIN *free* pictures, so it is asked about; but the card has no room left.
  const id = makeOuting();
  for (let i = 0; i < 8; i++) {
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, rights, created_at)
       VALUES (?, 'web', ?, 'unverified', '2026-01-01')`,
    ).run(id, `https://example.org/${id}-${i}.jpg`);
  }
  answer = () => search([facingPlace(5, 0, { sequence: "A" }), facingPlace(8, 90, { sequence: "B" })]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.stored, 0);
  assert.equal(imageRows(id).length, 0);
  const total = db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = ?").get(id) as { n: number };
  assert.equal(Number(total.n), 8);
});

test("Panoramax rows share the tier but not Mapillary's cap", async () => {
  // `photos:panoramax` writes tier 'mapillary' as well; its rows are told apart by source_url.
  const id = makeOuting();
  for (const pic of ["p1", "p2"]) {
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, rights, source_url, created_at)
       VALUES (?, 'mapillary', ?, 'free', ?, '2026-01-01')`,
    ).run(id, `https://panoramax.example/${pic}.jpg`, `https://api.panoramax.xyz/#focus=pic&pic=${pic}`);
  }
  answer = () => search([facingPlace(5, 0, { id: "1", sequence: "A" }), facingPlace(9, 90, { id: "2", sequence: "B" })]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.stored, 2);
  assert.equal(stats.skippedFull, 0);
});

test("a picture already held is not inserted again, and the next one takes its place", async () => {
  const id = makeOuting();
  const first = facingPlace(5, 0, { id: "77", sequence: "A" });
  const second = facingPlace(9, 90, { id: "78", sequence: "B" });
  // A previous run stored picture 77 under an older signed thumb URL.
  db.prepare(
    `INSERT INTO image (outing_id, tier, url, licence, attribution, author, source_url, rights, created_at)
     VALUES (?, 'mapillary', 'https://scontent.example/old-signature', 'CC BY-SA 4.0', 'x', 'x', ?, 'free', '2026-01-01')`,
  ).run(id, mapillaryPageUrl("77"));
  answer = () => search([first, second]);
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.alreadyHeld, 1);
  assert.equal(stats.stored, 1);
  assert.deepEqual(imageRows(id).map((r) => r.source_url), [mapillaryPageUrl("77"), mapillaryPageUrl("78")]);

  // A second run finds the tier's cap reached and does not even ask.
  calls = [];
  const again = await harvestMapillaryPhotos(db);
  assert.equal(calls.length, 0);
  assert.equal(again.skippedFull, 1);
  assert.equal(imageRows(id).length, 2);
});

for (const [status, body] of [
  [401, { error: { message: "Invalid OAuth access token - Cannot parse access token", type: "OAuthException", code: 190, fbtrace_id: "AYP1V1au1KlycMqoa9NVHYO" } }],
  [429, { error: { message: "Application request limit reached", type: "OAuthException", is_transient: true, code: 4, fbtrace_id: "Ar1" } }],
  [500, { error: { message: "Service temporarily unavailable", type: "MLYApiException", is_transient: true, code: 2, fbtrace_id: "A1_OR5J2jwMqe9EIo1waT9I" } }],
] as const) {
  test(`HTTP ${status} is a failure, never "no pictures", and is not replayed from the cache`, async () => {
    const id = makeOuting();
    answer = () => json(status, body);
    const stats = await harvestMapillaryPhotos(db);
    assert.equal(stats.failed, 1);
    assert.equal(stats.noCandidate, 0);
    assert.equal(stats.stored, 0);
    assert.equal(imageRows(id).length, 0);
    const cached = db.prepare("SELECT count(*) AS n FROM fetch_cache").get() as { n: number };
    assert.equal(Number(cached.n), 0);
  });
}

test("a body without the documented data array is a failure", async () => {
  makeOuting();
  answer = () => json(200, { images: [] });
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.failed, 1);
  assert.equal(stats.noCandidate, 0);
  const cached = db.prepare("SELECT count(*) AS n FROM fetch_cache").get() as { n: number };
  assert.equal(Number(cached.n), 0);
});

test("five failures in a row stop the run instead of asking six hundred times", async () => {
  for (let i = 0; i < 7; i++) makeOuting({ lat: PLACE.lat + i * 0.01 });
  answer = () => json(401, { error: { message: "Invalid OAuth access token - Cannot parse access token", type: "OAuthException", code: 190 } });
  const stats = await harvestMapillaryPhotos(db);
  assert.equal(stats.failed, 5);
  assert.equal(calls.length, 5);
  const run = db.prepare("SELECT status FROM pipeline_run WHERE stage = 'photos-mapillary'").get() as { status: string };
  assert.equal(run.status, "failed");
});
