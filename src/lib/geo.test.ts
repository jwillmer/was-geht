import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ENINGEN,
  bboxAround,
  geohash,
  geohashNameKey,
  haversineM,
  normalizeName,
  proximityRing,
  slugify,
} from "./geo.ts";

test("haversine matches a known distance", () => {
  // Eningen unter Achalm to Bad Urach is about 12 km as the crow flies.
  const badUrach = { lat: 48.4913, lon: 9.4102 };
  const d = haversineM(ENINGEN, badUrach);
  assert.ok(d > 11_000 && d < 13_000, `expected ~12 km, got ${Math.round(d)} m`);
});

test("haversine is zero for the same point", () => {
  assert.equal(Math.round(haversineM(ENINGEN, ENINGEN)), 0);
});

test("geohash7 cells are stable and neighbours differ", () => {
  const a = geohash(ENINGEN.lat, ENINGEN.lon);
  assert.equal(a.length, 7);
  assert.equal(a, geohash(ENINGEN.lat, ENINGEN.lon));
  // ~2 km away must land in a different cell
  assert.notEqual(a, geohash(ENINGEN.lat + 0.02, ENINGEN.lon));
});

test("geohash7 tolerates a coordinate nudged a few metres", () => {
  // The point of the geohash key: a re-tagged coordinate must still match (ADR 0004).
  const a = geohash(48.48306, 9.25222);
  const b = geohash(48.48307, 9.25223);
  assert.equal(a, b);
});

test("normalizeName expands umlauts the way Germans type them", () => {
  assert.equal(normalizeName("Burgruine Hohenwittlingen"), "burgruine hohenwittlingen");
  assert.equal(normalizeName("Kalktuff-Lehrpfad (Wiesaztal)"), "kalktuff lehrpfad wiesaztal");
  assert.equal(normalizeName("Gönninger Seen"), "goenninger seen");
  assert.equal(normalizeName("Höhle"), "hoehle");
  assert.equal(normalizeName("Weiße Straße"), "weisse strasse");
});

test("normalizeName is idempotent", () => {
  const once = normalizeName("Schloß Lichtenstein");
  assert.equal(normalizeName(once), once);
});

test("geohashNameKey combines place and name, and survives a null name", () => {
  const key = geohashNameKey(48.4831, 9.2522, "Gönninger Seen");
  assert.match(key, /^[0-9a-z]{7}:goenninger seen$/);
  assert.match(geohashNameKey(48.4831, 9.2522, null), /^[0-9a-z]{7}:$/);
});

test("proximityRing buckets on the upper bound", () => {
  assert.equal(proximityRing(0), 10);
  assert.equal(proximityRing(10), 10);
  assert.equal(proximityRing(11), 20);
  assert.equal(proximityRing(20), 20);
  assert.equal(proximityRing(34), 40);
  assert.equal(proximityRing(60), 60);
  assert.equal(proximityRing(120), 60);
});

test("bboxAround contains its centre and widens with radius", () => {
  const small = bboxAround(ENINGEN, 10);
  const big = bboxAround(ENINGEN, 75);
  assert.ok(small.south < ENINGEN.lat && small.north > ENINGEN.lat);
  assert.ok(small.west < ENINGEN.lon && small.east > ENINGEN.lon);
  assert.ok(big.north > small.north && big.south < small.south);
});

test("slugify produces url-safe names", () => {
  assert.equal(slugify("Gönninger Seen"), "goenninger-seen");
  assert.equal(slugify("Burg Hohenzollern (Ruine)"), "burg-hohenzollern-ruine");
});
