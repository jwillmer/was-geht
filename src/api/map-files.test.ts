import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ensureMapFiles, mapFilesDue, mapFilesSettingsFromEnv, REFRESH_DAYS } from "./map-files.ts";

const DAY = 24 * 60 * 60 * 1000;
const touch = (dir: string, rel: string, at = Date.now()) => {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, "x");
  utimesSync(p, at / 1000, at / 1000);
};
const fullSet = (dir: string, tilesAt = Date.now()) => {
  for (const f of ["Regular", "Medium", "Italic"]) touch(dir, `fonts/Noto Sans ${f}/0-255.pbf`);
  touch(dir, "sprites/v4/light.json");
  touch(dir, "sprites/v4/light.png");
  touch(dir, "region.pmtiles", tilesAt);
};

test("an empty volume needs both; a complete fresh one needs nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  assert.deepEqual(mapFilesDue(dir, Date.now()), { assets: true, tiles: true });
  fullSet(dir);
  assert.deepEqual(mapFilesDue(dir, Date.now()), { assets: false, tiles: false });
});

test("tiles older than the refresh age are cut again; fonts are not refetched", () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  const now = Date.now();
  fullSet(dir, now - (REFRESH_DAYS + 1) * DAY);
  assert.deepEqual(mapFilesDue(dir, now), { assets: false, tiles: true });
});

test("one missing font face fetches the asset set again", () => {
  const now = Date.now();
  const dir2 = mkdtempSync(join(tmpdir(), "map-"));
  for (const f of ["Regular", "Medium"]) touch(dir2, `fonts/Noto Sans ${f}/0-255.pbf`);
  touch(dir2, "sprites/v4/light.json");
  touch(dir2, "sprites/v4/light.png");
  touch(dir2, "region.pmtiles");
  assert.deepEqual(mapFilesDue(dir2, now), { assets: true, tiles: false });
});

test("ensureMapFiles runs only what is due, assets first, and reports failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  const ran: string[] = [];
  const result = await ensureMapFiles(dir, async (s) => { ran.push(s); return s === "tiles.sh" ? 1 : 0; });
  assert.deepEqual(ran, ["map-assets.sh", "tiles.sh"]);
  assert.deepEqual(result, { assets: true, tiles: false });

  fullSet(dir);
  ran.length = 0;
  assert.deepEqual(await ensureMapFiles(dir, async (s) => { ran.push(s); return 0; }), {});
  assert.deepEqual(ran, []);
});

test("the setting is off unless it says on, and a typo is reported", () => {
  assert.equal(mapFilesSettingsFromEnv({}).settings.enabled, false);
  assert.equal(mapFilesSettingsFromEnv({ WASGEHT_MAP_DOWNLOAD: "on" }).settings.enabled, true);
  const bad = mapFilesSettingsFromEnv({ WASGEHT_MAP_DOWNLOAD: "yes" });
  assert.equal(bad.settings.enabled, false);
  assert.match(bad.error ?? "", /expected on or off/);
});
