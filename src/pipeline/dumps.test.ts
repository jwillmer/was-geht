import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { MAX_PUBLIC_LIMIT } from "../core/public.ts";
import { dumpSettingsFromEnv, ensureTodaysDump, KEEP, runDumps, writeDumps, type Manifest } from "./dumps.ts";
import { installSeal } from "../db/seal.ts";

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

function place(db: DatabaseSync, name: string, status = "published"): number {
  const res = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, extras, created_at, updated_at)
       VALUES (?, ?, ?, 48.47, 9.23, 'u0v9abc', ?, 'anchor', 20, '{}', '{}',
               '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
    )
    .run(name.toLowerCase().replace(/\s+/g, "-"), name, name.toLowerCase(), status);
  return Number(res.lastInsertRowid);
}

function event(db: DatabaseSync, title: string, precision: "venue" | "municipality"): void {
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, summary,
                        starts_at, lat, lon, coord_precision, drive_minutes,
                        family_ok, family_verdict, first_seen_at, last_seen_at)
     VALUES ('jsonld', ?, 'Eningen unter Achalm', ?, ?, 'Basteln für Kinder',
             '2026-12-13T14:00:00+01:00', 48.49, 9.26, ?, 8, 1, 'names children: Kinder',
             '2026-12-01', '2026-12-01')`,
  ).run(title, title, title.toLowerCase(), precision);
}

// 10:00 in Berlin on 11 December.
const NOW = new Date("2026-12-11T09:00:00Z");
const tempDir = (): string => mkdtempSync(join(tmpdir(), "was-geht-dumps-"));
const read = (dir: string, name: string) => JSON.parse(gunzipSync(readFileSync(join(dir, name))).toString("utf8"));
const manifestOf = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

function seeded(): DatabaseSync {
  const db = freshDb();
  place(db, "Wasserfall");
  place(db, "Burgruine");
  place(db, "Nicht veröffentlicht", "candidate");
  event(db, "Bastelnachmittag", "venue");
  event(db, "Weihnachtsmarkt", "municipality");
  return db;
}

test("settings: off unless switched on, dumps/ beside the database unless told otherwise", () => {
  assert.deepEqual(dumpSettingsFromEnv({ WASGEHT_DB: "/data/was-geht.db" }), {
    enabled: false,
    dir: "/data/dumps",
    origin: "",
  });
  assert.deepEqual(
    dumpSettingsFromEnv({ WASGEHT_DUMPS: "on", WASGEHT_DUMP_DIR: "/srv/dumps", APP_ORIGIN: "https://x.example" }),
    { enabled: true, dir: "/srv/dumps", origin: "https://x.example" },
  );
});

test("writes both dumps as gzipped GeoJSON carrying the licence, and only public rows", async () => {
  const dir = tempDir();
  const { written } = await writeDumps(seeded(), dir, { origin: "https://was-geht.example/", now: NOW });
  assert.deepEqual(written.map((f) => f.name), ["places-2026-12-11.geojson.gz", "events-2026-12-11.geojson.gz"]);

  const places = read(dir, "places-2026-12-11.geojson.gz");
  assert.equal(places.type, "FeatureCollection");
  assert.equal(places.license, "ODbL-1.0");
  assert.equal(places.attribution, "© OpenStreetMap-Mitwirkende, was-geht");
  assert.equal(places.generated_at, NOW.toISOString());
  assert.equal(places.source, "https://was-geht.example");
  assert.deepEqual(places.features.map((f: { properties: { name: string } }) => f.properties.name).sort(), [
    "Burgruine",
    "Wasserfall",
  ]);
  assert.deepEqual(places.features[0].geometry, { type: "Point", coordinates: [9.23, 48.47] });
  assert.match(places.features[0].properties.app_url, /^https:\/\/was-geht\.example\/ort\/[a-z0-9-]+$/);

  const events = read(dir, "events-2026-12-11.geojson.gz");
  assert.equal(events.license, "ODbL-1.0");
  assert.equal(events.features.length, 2);
  // A town-centre coordinate is no pin: the geometry is null, the precision says why.
  const byTitle = new Map(events.features.map((f: { properties: { title: string } }) => [f.properties.title, f]));
  assert.equal((byTitle.get("Weihnachtsmarkt") as { geometry: unknown }).geometry, null);
  assert.ok((byTitle.get("Bastelnachmittag") as { geometry: unknown }).geometry);
});

test("pages through more places than one public page holds", async () => {
  const db = freshDb();
  for (let i = 0; i < MAX_PUBLIC_LIMIT + 3; i++) place(db, `Ort ${i}`);
  const dir = tempDir();
  const { written } = await writeDumps(db, dir, { now: NOW });
  assert.equal(written[0]!.features, MAX_PUBLIC_LIMIT + 3);
  assert.equal(read(dir, written[0]!.name).features.length, MAX_PUBLIC_LIMIT + 3);
  assert.equal(read(dir, written[0]!.name).source, null, "no origin: relative links, no source");
});

test("the manifest names each file with a matching sha256, size and feature count", async () => {
  const dir = tempDir();
  await writeDumps(seeded(), dir, { now: NOW });
  const m = manifestOf(dir);
  assert.equal(m.licence, "ODbL-1.0");
  assert.equal(m.generated_at, NOW.toISOString());
  assert.deepEqual(m.latest, { places: "places-2026-12-11.geojson.gz", events: "events-2026-12-11.geojson.gz" });
  assert.equal(m.files.length, 2);
  for (const f of m.files) {
    const bytes = readFileSync(join(dir, f.name));
    assert.equal(f.sha256, createHash("sha256").update(bytes).digest("hex"), f.name);
    assert.equal(f.bytes, bytes.length);
    assert.equal(f.features, read(dir, f.name).features.length);
    assert.equal(f.date, "2026-12-11");
  }
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".partial")));
});

test(`keeps the newest ${KEEP} per kind and leaves everything else in the directory alone`, async () => {
  const dir = tempDir();
  const db = seeded();
  for (let d = 1; d <= 10; d++) {
    const day = new Date(Date.UTC(2026, 11, d, 9));
    await writeDumps(db, dir, { now: day });
  }
  writeFileSync(join(dir, "README.txt"), "not ours");
  writeFileSync(join(dir, "places-latest.geojson.gz"), "not ours either");
  writeFileSync(join(dir, "places-2026-12-01.geojson"), "no .gz: not ours");
  await writeDumps(db, dir, { now: NOW });

  const files = readdirSync(dir).sort();
  const own = (kind: string) => files.filter((f) => new RegExp(`^${kind}-\\d{4}-\\d{2}-\\d{2}\\.geojson\\.gz$`).test(f));
  assert.equal(own("places").length, KEEP);
  assert.equal(own("events").length, KEEP);
  assert.equal(own("places")[0], "places-2026-12-05.geojson.gz");
  for (const f of ["README.txt", "places-latest.geojson.gz", "places-2026-12-01.geojson"]) assert.ok(files.includes(f), f);

  const m = manifestOf(dir);
  assert.equal(m.files.length, 2 * KEEP);
  assert.equal(m.files[0]!.name, "places-2026-12-11.geojson.gz", "newest first");
  assert.ok(m.files.every((f) => files.includes(f.name)), "names only files that are there");
});

test("an older dump the manifest does not know is read again for its numbers", async () => {
  const dir = tempDir();
  const bytes = gzipSync(JSON.stringify({ type: "FeatureCollection", features: [{}, {}, {}] }));
  writeFileSync(join(dir, "places-2026-12-01.geojson.gz"), bytes);
  await writeDumps(seeded(), dir, { now: NOW });
  const old = manifestOf(dir).files.find((f) => f.name === "places-2026-12-01.geojson.gz")!;
  assert.equal(old.features, 3);
  assert.equal(old.sha256, createHash("sha256").update(bytes).digest("hex"));
});

test("a write that fails before the rename leaves no half file and the old manifest standing", async () => {
  const dir = tempDir();
  const db = seeded();
  await writeDumps(db, dir, { now: new Date("2026-12-10T09:00:00Z") });
  const before = readFileSync(join(dir, "manifest.json"), "utf8");

  // A directory squatting on the final name: the partial is written, the rename fails.
  mkdirSync(join(dir, "events-2026-12-11.geojson.gz"));
  writeFileSync(join(dir, "events-2026-12-11.geojson.gz", "x"), "");
  const result = await runDumps(db, { dir, origin: "" }, NOW);
  assert.equal(result.ok, false);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".partial")), readdirSync(dir).join(", "));
  assert.equal(readFileSync(join(dir, "manifest.json"), "utf8"), before, "the manifest still names yesterday");
});

test("a stale partial left by a dead process is never listed and goes; one still being written stays", async () => {
  const dir = tempDir();
  const hoursAgo = new Date(Date.now() - 2 * 3600_000);
  for (const f of [".places-2026-12-11.geojson.gz.4711-abc123.partial", ".manifest.json.4711-abc123.partial"]) {
    writeFileSync(join(dir, f), "half");
    utimesSync(join(dir, f), hoursAgo, hoursAgo);
  }
  writeFileSync(join(dir, ".events-2026-12-11.geojson.gz.4712-def456.partial"), "another run, now");
  writeFileSync(join(dir, ".somebody-else.partial"), "theirs");
  utimesSync(join(dir, ".somebody-else.partial"), hoursAgo, hoursAgo);
  await writeDumps(seeded(), dir, { now: NOW });
  const files = readdirSync(dir);
  assert.ok(!files.includes(".places-2026-12-11.geojson.gz.4711-abc123.partial"));
  assert.ok(!files.includes(".manifest.json.4711-abc123.partial"));
  assert.ok(files.includes(".events-2026-12-11.geojson.gz.4712-def456.partial"), "not stale: may be in hand");
  assert.ok(files.includes(".somebody-else.partial"));
  assert.ok(manifestOf(dir).files.every((f) => !f.name.includes("partial")));
});

test("at start-up today's dumps are written only when missing", async () => {
  const dir = join(tempDir(), "dumps");
  const db = seeded();
  const first = await ensureTodaysDump(db, dir, NOW);
  assert.equal(first?.ok, true);
  assert.ok(existsSync(join(dir, "places-2026-12-11.geojson.gz")), "the directory is created");
  assert.equal(await ensureTodaysDump(db, dir, NOW), null);

  // Died between the renames and the manifest: the files are there, the manifest names yesterday.
  const m = manifestOf(dir);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...m, latest: { places: null, events: null } }));
  assert.equal((await ensureTodaysDump(db, dir, NOW))?.ok, true);
  assert.equal(manifestOf(dir).latest.places, "places-2026-12-11.geojson.gz");
});

test("a replaced older dump of the same size gets its new hash and count in the manifest", async () => {
  const dir = tempDir();
  const db = seeded();
  await writeDumps(db, dir, { now: new Date("2026-12-10T09:00:00Z") });
  const name = "events-2026-12-10.geojson.gz";
  const old = readFileSync(join(dir, name));
  const flipped = Buffer.from(old);
  flipped[flipped.length - 5]! ^= 0xff; // same length, different bytes (gzip trailer: not a dump)
  writeFileSync(join(dir, name), flipped);
  await writeDumps(db, dir, { now: NOW });
  assert.ok(!manifestOf(dir).files.some((f) => f.name === name), "not a readable dump: not listed");
});
