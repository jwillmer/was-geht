import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { addVisit } from "../core/outings.ts";
import { createPerson } from "../core/people.ts";
import { PUBLIC_KEYS_EVENT, PUBLIC_KEYS_PLACE } from "../core/public-types.ts";
import { handlePublic, openReadOnlyDb } from "./public.ts";

/**
 * `/api/public/v1/*`, driven over real HTTP with `handlePublic` mounted the way `app.ts`
 * is to mount it: first, and answering 404 itself for what it does not know under the prefix. The
 * database is a file seeded through a writable handle and served through `openReadOnlyDb`.
 */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const root = mkdtempSync(join(tmpdir(), "wg-public-api-"));
const dbPath = join(root, "was-geht.db");
const dumpsDir = join(root, "dumps");
const emptyDumps = join(root, "no-dumps");
const NOW = new Date("2026-09-12T10:00:00Z");
const ORIGIN = "https://was-geht.example";

let placeId = 0;
let eventId = 0;

function seed(): void {
  const db = new DatabaseSync(dbPath);
  installSeal(db);
  // A throwaway file: no reason to wait on fsync for every migration.
  db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  const insertPlace = db.prepare(
    `INSERT INTO outing (slug, name, name_norm, summary, lat, lon, geohash7, status, discovery,
                         drive_minutes, field_layers, extras, created_at, updated_at)
     VALUES (?, ?, ?, 'Ein Wasserfall', ?, ?, 'u0v9abc', ?, 'anchor', 20, '{"summary":"human"}', '{}',
             '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
  );
  placeId = Number(insertPlace.run("wasserfall", "Wasserfall", "wasserfall", 48.47, 9.23, "published").lastInsertRowid);
  insertPlace.run("abgelehnt", "Abgelehnt", "abgelehnt", 48.48, 9.24, "rejected");

  const image = db.prepare(
    `INSERT INTO image (outing_id, tier, url, local_path, licence, attribution, author, source_url, rights, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
  );
  image.run(placeId, "web", "https://netfund.example/secret.jpg", "deadbeefdeadbeef", null, null,
    "Geheimer Fotograf", "https://netfund.example/page", "unverified");
  image.run(placeId, "wikimedia", "https://commons.example/ok.jpg", null, "CC BY-SA 4.0", "Foto: Freie Autorin",
    "Freie Autorin", null, "free");

  addVisit(db, HOUSEHOLD_USER_ID, { outingId: placeId, rating: 5, note: "Theodora war begeistert", weather: "Nieselregen" });
  createPerson(db, HOUSEHOLD_USER_ID, { name: "Wilhelmine", role: "kid", bornYear: 2021 });

  eventId = Number(
    db
      .prepare(
        `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary,
                            starts_at, lat, lon, coord_precision, drive_minutes, outing_id,
                            family_ok, family_verdict, first_seen_at, last_seen_at)
         VALUES ('jsonld', 'b1', 'Eningen unter Achalm', 'Bastelnachmittag', 'bastelnachmittag',
                 'Basteln für Kinder', '2026-09-13T14:00:00+02:00', 48.49, 9.26, 'municipality', 8, ?,
                 1, 'names children: Kinder', '2026-09-01', '2026-09-01')`,
      )
      .run(placeId).lastInsertRowid,
  );
  db.close();
}

const placesGz = gzipSync(Buffer.from(JSON.stringify({ type: "FeatureCollection", features: [] })));
const placesSha = createHash("sha256").update(placesGz).digest("hex");

function seedDumps(): void {
  rmSync(dumpsDir, { recursive: true, force: true });
  mkdirSync(dumpsDir, { recursive: true });
  // One level up, where a traversal through the manifest would reach.
  writeFileSync(join(root, "secret.txt"), "not for you");
  writeFileSync(join(dumpsDir, "places-2026-09-12.geojson.gz"), placesGz);
  writeFileSync(
    join(dumpsDir, "manifest.json"),
    JSON.stringify({
      generated_at: "2026-09-12T03:00:00Z",
      licence: { id: "ODbL-1.0" },
      files: [
        { name: "places-2026-09-12.geojson.gz", kind: "places", date: "2026-09-12", bytes: placesGz.length,
          sha256: placesSha, features: 0 },
        // Named in the manifest but never written.
        { name: "events-2026-09-12.geojson.gz", kind: "events", date: "2026-09-12", bytes: 1,
          sha256: "0".repeat(64), features: 0 },
      ],
      latest: { places: "places-2026-09-12.geojson.gz", events: "events-2026-09-12.geojson.gz" },
    }),
  );
}

let server: Server;
let served: DatabaseSync;
let base = "";
let dumps = dumpsDir;

before(async () => {
  seed();
  seedDumps();
  served = openReadOnlyDb(dbPath);
  server = createServer((req, res) => {
    if (handlePublic(req, res, { db: served, origin: ORIGIN, dumpsDir: dumps, now: NOW })) return;
    res.writeHead(418);
    res.end("not public");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  served.close();
  rmSync(root, { recursive: true, force: true });
});

const get = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, init);

function assertLicenceHeaders(res: Response): void {
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  assert.equal(res.headers.get("link"), `<${ORIGIN}/daten>; rel="license"`);
  assert.equal(res.headers.get("x-license"), "ODbL-1.0");
  // fetch reads header bytes as Latin-1, which is how they were written.
  assert.equal(res.headers.get("x-attribution"), "(c) OpenStreetMap-Mitwirkende, was-geht");
}

test("every route answers with the licence headers and the {licence, data} envelope", async () => {
  for (const path of ["", "/licence", "/places", `/places/${placeId}`, "/places/wasserfall", "/events",
    `/events/${eventId}`, "/hosts", "/tags", "/dumps"]) {
    const res = await get(`/api/public/v1${path}`);
    assert.equal(res.status, 200, path);
    assertLicenceHeaders(res);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    const body = (await res.json()) as { licence: { id: string }; data: unknown };
    assert.equal(body.licence.id, "ODbL-1.0", path);
    assert.ok(body.data !== undefined, path);
  }
});

test("lists are pages of the allow-listed shapes", async () => {
  const places = (await (await get("/api/public/v1/places")).json()) as {
    data: { total: number; limit: number; offset: number; items: Array<Record<string, unknown>> };
  };
  assert.equal(places.data.total, 1);
  assert.equal(places.data.offset, 0);
  assert.deepEqual(Object.keys(places.data.items[0]!).sort(), [...PUBLIC_KEYS_PLACE].sort());
  assert.equal(places.data.items[0]!.app_url, `${ORIGIN}/ort/wasserfall`);

  const capped = (await (await get("/api/public/v1/places?limit=100000")).json()) as { data: { limit: number } };
  assert.equal(capped.data.limit, 500);

  const events = (await (await get("/api/public/v1/events")).json()) as {
    data: { total: number; items: Array<Record<string, unknown>> };
  };
  assert.equal(events.data.total, 1);
  assert.deepEqual(Object.keys(events.data.items[0]!).sort(), [...PUBLIC_KEYS_EVENT].sort());
  assert.equal(events.data.items[0]!.app_url, `${ORIGIN}/termine/${eventId}`);
});

test("format=geojson is a bare FeatureCollection with the licence as foreign members", async () => {
  const res = await get("/api/public/v1/places?format=geojson");
  assert.equal(res.status, 200);
  assertLicenceHeaders(res);
  assert.match(res.headers.get("content-type") ?? "", /^application\/geo\+json/);
  const fc = (await res.json()) as {
    type: string;
    license: string;
    attribution: string;
    total: number;
    features: Array<{ type: string; geometry: { type: string; coordinates: number[] }; properties: object }>;
  };
  assert.equal(fc.type, "FeatureCollection");
  assert.equal(fc.license, "ODbL-1.0");
  assert.equal(fc.attribution, "© OpenStreetMap-Mitwirkende, was-geht");
  assert.equal(fc.total, 1);
  assert.equal(fc.features[0]!.type, "Feature");
  assert.deepEqual(fc.features[0]!.geometry, { type: "Point", coordinates: [9.23, 48.47] });
  assert.ok(!("licence" in fc) && !("data" in fc), "no envelope around GeoJSON");

  // A Termin at the town centre is not pinned there.
  const events = (await (await get("/api/public/v1/events?format=geojson")).json()) as {
    features: Array<{ geometry: unknown }>;
  };
  assert.equal(events.features[0]!.geometry, null);
});

test("unknown ids, rejected places and unknown paths are 404 JSON; the prefix is ours, nothing else is", async () => {
  for (const path of ["/api/public/v1/places/99999", "/api/public/v1/places/abgelehnt", "/api/public/v1/events/99999",
    "/api/public/v1/events/abc", "/api/public/v1/nope", "/api/public/v2/places", "/api/public/v1x", "/api/public",
    "/api/public/v1/places/%E0%A4%A"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assertLicenceHeaders(res);
    const body = (await res.json()) as { error: string };
    assert.ok(body.error, path);
  }
  const elsewhere = await get("/api/outings");
  assert.equal(elsewhere.status, 418, "outside the prefix the handler declines");
});

test("a malformed query is 400 with the reason", async () => {
  for (const path of ["/places?bbox=1,2,3", "/places?bbox=a,b,c,d", "/places?bbox=10,0,9,1", "/places?limit=-1",
    "/places?limit=ten", "/places?offset=99999999999999999999", "/places?format=xml", "/events?from=2026-09-12", "/events?from=x&to=y"]) {
    const res = await get(`/api/public/v1${path}`);
    assert.equal(res.status, 400, path);
    assertLicenceHeaders(res);
    assert.ok(((await res.json()) as { error: string }).error, path);
  }
  const ok = await get("/api/public/v1/places?bbox=9,48,10,49");
  assert.equal(ok.status, 200);
  const outside = (await (await get("/api/public/v1/places?bbox=0,0,1,1")).json()) as { data: { total: number } };
  assert.equal(outside.data.total, 0);
});

test("no household row and no unverified picture leaves, on any route", async () => {
  const bodies: string[] = [];
  for (const path of ["/places", "/places?format=geojson", `/places/${placeId}`, "/events", "/events?format=geojson",
    `/events/${eventId}`, "/hosts", "/tags"]) {
    bodies.push(await (await get(`/api/public/v1${path}`)).text());
  }
  const all = bodies.join("\n");
  for (const trace of ["Theodora", "Nieselregen", "Wilhelmine", "netfund", "Geheimer Fotograf", "deadbeef",
    "names children", "field_layers", "human"]) {
    assert.ok(!all.includes(trace), `found ${trace}`);
  }
  assert.ok(all.includes("commons.example/ok.jpg"), "the free picture is published");
});

test("only GET and HEAD: other methods are 405 with Allow; OPTIONS is a CORS 204", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await get("/api/public/v1/places", method === "DELETE" ? { method } : { method, body: "{}" });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS");
    assertLicenceHeaders(res);
  }
  const head = await get("/api/public/v1/places", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get("content-length")) > 0);
  assert.equal(await head.text(), "");

  const pre = await get("/api/public/v1/places", { method: "OPTIONS" });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  assert.match(pre.headers.get("access-control-allow-methods") ?? "", /GET/);
});

test("cookies and a bearer change nothing: the same bytes, and no cookie set", async () => {
  for (const path of ["/places", `/places/${placeId}`, "/events"]) {
    const plain = await get(`/api/public/v1${path}`);
    const signedIn = await get(`/api/public/v1${path}`, {
      headers: { cookie: "wg_session=abc; wg_device=def", authorization: "Bearer not-a-real-token" },
    });
    assert.equal(signedIn.status, plain.status);
    assert.equal(await signedIn.text(), await plain.text(), path);
    assert.equal(signedIn.headers.get("set-cookie"), null);
  }
});

test("openapi.json is OpenAPI 3.1 and describes every published key", async () => {
  const res = await get("/api/public/v1/openapi.json");
  assert.equal(res.status, 200);
  assertLicenceHeaders(res);
  const doc = (await res.json()) as {
    openapi: string;
    servers: Array<{ url: string }>;
    paths: Record<string, { get: { operationId?: string } }>;
    components: { schemas: Record<string, { properties: Record<string, unknown> }> };
  };
  assert.equal(doc.openapi, "3.1.0");
  assert.equal(doc.servers[0]!.url, `${ORIGIN}/api/public/v1`);
  assert.deepEqual(Object.keys(doc.components.schemas.PublicPlace!.properties).sort(), [...PUBLIC_KEYS_PLACE].sort());
  assert.deepEqual(Object.keys(doc.components.schemas.PublicEvent!.properties).sort(), [...PUBLIC_KEYS_EVENT].sort());
  for (const p of ["/places", "/places/{idOrSlug}", "/events", "/events/{id}", "/hosts", "/tags", "/dumps",
    "/dumps/places-latest.geojson.gz", "/dumps/events-latest.geojson.gz", "/licence"]) {
    assert.ok(doc.paths[p], p);
  }
  // A tool generator names its functions after these.
  const operations = Object.values(doc.paths).map((p) => p.get.operationId);
  assert.ok(operations.every((id) => id), "every path has an operationId");
  assert.equal(new Set(operations).size, operations.length);
  assert.doesNotMatch(JSON.stringify(doc), /usually free/);
});

test("an answer is packed for whoever takes gzip, and an unchanged one is not sent again", async () => {
  const path = "/api/public/v1/openapi.json";
  const plain = await get(path, { headers: { "accept-encoding": "identity" } });
  const packed = await get(path, { headers: { "accept-encoding": "gzip" } });
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(packed.headers.get("content-encoding"), "gzip");
  assert.equal(packed.headers.get("vary"), "Accept-Encoding");
  assert.ok(Number(packed.headers.get("content-length")) < Number(plain.headers.get("content-length")) / 2);
  assert.deepEqual(await packed.json(), await plain.json());

  const etag = packed.headers.get("etag")!;
  assert.equal(plain.headers.get("etag"), etag);
  const again = await get(path, { headers: { "if-none-match": etag } });
  assert.equal(again.status, 304);
  assertLicenceHeaders(again);
  assert.equal(again.headers.get("etag"), etag);
  assert.equal((await again.arrayBuffer()).byteLength, 0);

  // Another answer, another mark; a refusal has none.
  assert.notEqual((await get("/api/public/v1/places", { headers: { "if-none-match": etag } })).headers.get("etag"), etag);
  const missing = await get("/api/public/v1/places/0", { headers: { "if-none-match": "*" } });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("etag"), null);
});

test("dumps: the manifest in the envelope; the latest file as a download with its sha256 as ETag", async () => {
  const manifest = (await (await get("/api/public/v1/dumps")).json()) as {
    data: { latest: { places: string }; files: unknown[] };
  };
  assert.equal(manifest.data.latest.places, "places-2026-09-12.geojson.gz");

  const res = await get("/api/public/v1/dumps/places-latest.geojson.gz");
  assert.equal(res.status, 200);
  assertLicenceHeaders(res);
  assert.equal(res.headers.get("content-type"), "application/gzip");
  assert.equal(res.headers.get("content-encoding"), null, "a download, not a transfer encoding");
  assert.equal(res.headers.get("content-disposition"), 'attachment; filename="places-2026-09-12.geojson.gz"');
  assert.equal(res.headers.get("etag"), `"${placesSha}"`);
  const body = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(body, placesGz);
  assert.equal((JSON.parse(gunzipSync(body).toString()) as { type: string }).type, "FeatureCollection");

  const again = await get("/api/public/v1/dumps/places-latest.geojson.gz", {
    headers: { "if-none-match": `"${placesSha}"` },
  });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("etag"), `"${placesSha}"`);
  assert.equal((await again.arrayBuffer()).byteLength, 0);

  const stale = await get("/api/public/v1/dumps/places-latest.geojson.gz", { headers: { "if-none-match": '"old"' } });
  assert.equal(stale.status, 200);
  await stale.arrayBuffer();

  // Named in the manifest but not on disk.
  const missing = await get("/api/public/v1/dumps/events-latest.geojson.gz");
  assert.equal(missing.status, 404);
  assertLicenceHeaders(missing);
});

test("dumps: a manifest naming a path outside the directory is refused", async () => {
  const manifest = JSON.parse(readFileSync(join(dumpsDir, "manifest.json"), "utf8")) as {
    latest: Record<string, string>;
    files: Array<{ name: string; kind: string }>;
  };
  manifest.latest.places = "../secret.txt";
  manifest.files.push({ ...manifest.files[0]!, name: "../secret.txt" });
  writeFileSync(join(dumpsDir, "manifest.json"), JSON.stringify(manifest));
  try {
    const res = await get("/api/public/v1/dumps/places-latest.geojson.gz");
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes("not for you"));
  } finally {
    seedDumps();
  }
});

test("dumps: no manifest yet is 404 JSON, not an error", async () => {
  dumps = emptyDumps;
  try {
    for (const path of ["/dumps", "/dumps/places-latest.geojson.gz"]) {
      const res = await get(`/api/public/v1${path}`);
      assert.equal(res.status, 404, path);
      assertLicenceHeaders(res);
      assert.ok(((await res.json()) as { error: string }).error);
    }
  } finally {
    dumps = dumpsDir;
  }
});
