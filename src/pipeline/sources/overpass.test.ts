import { test } from "node:test";
import assert from "node:assert/strict";
import { ENDPOINTS, tiles, harvestBbox } from "./overpass.ts";

/**
 * Regional Overpass instances answer a query outside their extract with HTTP 200 and an
 * empty element list, which is indistinguishable from a successful harvest that found
 * nothing — and `cachedFetch` then holds that emptiness for thirty days. The failure is
 * silent and expensive, and the mirrors are genuinely tempting because they are fast and
 * up when the main instance is not.
 *
 * So the ones we have actually caught doing it are named here. This is not a completeness
 * check; it is a tripwire for the specific hosts a future reader is most likely to reach
 * for, `overpass.osm.ch` above all — it was verified on 2026-08-31 to return 0 of the 198
 * `natural=peak` nodes in our own bbox that the main instance returns.
 */
const KNOWN_REGIONAL_EXTRACTS = [
  "overpass.osm.ch", // Switzerland only
  "overpass.osm.jp", // Japan only
  "overpass.nchc.org.tw", // Taiwan only
];

test("no known regional extract is in the mirror rotation", () => {
  for (const host of KNOWN_REGIONAL_EXTRACTS) {
    assert.ok(
      !ENDPOINTS.some((e) => new URL(e).hostname === host),
      `${host} serves a regional extract and answers a German bbox with an empty 200`,
    );
  }
});

test("the rotation has a spare, because the mirrors go down together", () => {
  // 2026-08-31: all three original mirrors refused at once. One backup is not enough.
  assert.ok(ENDPOINTS.length >= 3, "a single mirror means a single point of failure");
  assert.equal(new Set(ENDPOINTS).size, ENDPOINTS.length, "duplicate endpoint");
});

test("tiling covers the whole box exactly once", () => {
  const bbox = harvestBbox(75);
  const grid = tiles(bbox, 4);
  assert.equal(grid.length, 16);
  assert.equal(Math.min(...grid.map((t) => t.south)), bbox.south);
  assert.equal(Math.max(...grid.map((t) => t.north)), bbox.north);
  assert.equal(Math.min(...grid.map((t) => t.west)), bbox.west);
  assert.equal(Math.max(...grid.map((t) => t.east)), bbox.east);
  assert.deepEqual(tiles(bbox, 1), [bbox]);
});
