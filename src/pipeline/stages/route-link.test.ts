import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { geohash, normalizeName } from "../../lib/geo.ts";
import { urlHash } from "../../lib/http.ts";
import { ENDPOINTS } from "../sources/overpass.ts";
import {
  geometryQuery,
  linkRouteRelations,
  measureRoute,
  parseRouteKm,
  shapeSupportsDistance,
  type OverpassRunner,
  type RouteMember,
} from "./route-link.ts";

/**
 * Every relation named below is a real row from the live `poi` table, and the geometry
 * verdicts are the ones measured over 15 real `out geom` payloads. That is the only reason
 * to trust the refusals: each is a number this stage could have put on a card.
 */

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
beforeEach(() => {
  db = freshDb();
});

const NOW = "2026-09-02T00:00:00.000Z";

// ── geometry fixtures ─────────────────────────────────────────────────────────────
//
// Segments run north-south so their length is arithmetic rather than guesswork: one degree
// of latitude is 111 195 m on the sphere `haversineM` uses, so 0.01° is 1 111.95 m.

const DEG_LAT_M = 111_194.93;
const mToDeg = (m: number): number => m / DEG_LAT_M;

const way = (...pts: Array<[number, number]>): RouteMember => ({
  type: "way",
  geometry: pts.map(([lat, lon]) => ({ lat, lon })),
});

/** Moves a whole way somewhere else, so two fixtures cannot accidentally share a node. */
const shifted =
  (dLat: number, dLon: number) =>
  (m: RouteMember): RouteMember =>
    way(
      ...(m.geometry ?? []).map(
        (pt) => [pt.lat + dLat, pt.lon + dLon] as [number, number],
      ),
    );

/** A square-ish circuit that returns to within `gapM` of where it started. */
function circuit(gapM = 0): RouteMember[] {
  const s = 0.01;
  const [lat, lon] = [48.0, 9.0];
  return [
    way([lat, lon], [lat + s, lon]),
    way([lat + s, lon], [lat + s, lon + s]),
    way([lat + s, lon + s], [lat, lon + s]),
    way([lat, lon + s], [lat + mToDeg(gapM), lon]),
  ];
}

/**
 * A closed square whose traced length is `km`.
 *
 * The east-west sides are widened by 1/cos(lat) because a degree of longitude at 48 N is
 * two thirds of a degree of latitude; a square in degrees is a rectangle in metres, and
 * building one would put the fixtures at a ratio of 0.84 and test the band against a bug
 * in the fixture rather than against the gate.
 */
const circuitOf = (km: number): RouteMember[] => {
  const [lat, lon] = [48.0, 9.0];
  const s = mToDeg((km * 1000) / 4);
  const e = s / Math.cos((lat * Math.PI) / 180);
  return [
    way([lat, lon], [lat + s, lon]),
    way([lat + s, lon], [lat + s, lon + e]),
    way([lat + s, lon + e], [lat, lon + e]),
    way([lat, lon + e], [lat, lon]),
  ];
};

/** Two ways end to end: a line, whose ends are `apartM` apart. */
function line(apartM: number): RouteMember[] {
  const half = mToDeg(apartM / 2);
  return [
    way([48.0, 9.0], [48.0 + half, 9.0]),
    way([48.0 + half, 9.0], [48.0 + 2 * half, 9.0]),
  ];
}

// ── the tag reader ────────────────────────────────────────────────────────────────

test("distance is read in the forms the corpus actually writes", () => {
  assert.equal(parseRouteKm("5.3"), 5.3); // Pfullinger Sagenweg
  assert.equal(parseRouteKm("6"), 6); // Schwarzwaldbahn - Oberer Bahnerlebnispfad
  assert.equal(parseRouteKm("10.1 km"), 10.1); // Johannes-Kepler-Planetenweg, unit suffix
  assert.equal(parseRouteKm("1,8"), 1.8); // Walderlebnisweg Hechingen, German comma
  assert.equal(parseRouteKm("2.24"), 2.24); // Trimm-dich-Pfad Lorch
  assert.equal(parseRouteKm(" 4.4 KM "), 4.4);
});

test("a distance that cannot be read is NULL, not a repaired guess", () => {
  for (const raw of [
    "",
    "  ",
    "ca. 5",
    "5-7",
    "5 miles",
    "3,5 Stunden",
    "0",
    "-2",
    "250", // a long-distance trail somebody attached to a playground
    "1.2.3",
    null,
    undefined,
    5.3,
  ]) {
    assert.equal(parseRouteKm(raw), null, JSON.stringify(raw));
  }
});

// ── the geometry ──────────────────────────────────────────────────────────────────

test("a circuit closes at zero, and a near-miss is measured rather than rounded away", () => {
  assert.equal(measureRoute(circuit(0)).closureGapM, 0);
  // Pfullinger Sagenweg: two ends mapped 37 m apart at the same car park.
  assert.ok(Math.abs(measureRoute(circuit(37)).closureGapM - 37) < 1);
  // Rundweg Kolbinger Höhle closes at 415 m, and that is not a circuit.
  assert.ok(Math.abs(measureRoute(circuit(415)).closureGapM - 415) < 2);
});

test("a line's gap is the distance between its two ends", () => {
  // Schwarzwaldbahn - Oberer Bahnerlebnispfad, 1 260 m end to end.
  const shape = measureRoute(line(1260));
  assert.ok(Math.abs(shape.closureGapM - 1260) < 2);
  assert.ok(Math.abs(shape.tracedKm - 1.26) < 0.01);
});

test("a relation in pieces has no gap at all, so no number describes a walk through it", () => {
  // Schwarzwaldbahn - Unterer and Johannes-Kepler-Planetenweg both come back this way:
  // tagged, plausible-looking, and not one connected line.
  const scattered = [
    way([48.0, 9.0], [48.01, 9.0]),
    way([48.2, 9.2], [48.21, 9.2]),
    way([48.4, 9.4], [48.41, 9.4]),
  ];
  assert.equal(measureRoute(scattered).closureGapM, Infinity);
  assert.equal(measureRoute([]).closureGapM, 0); // nothing traced, and tracedKm says so
  assert.equal(measureRoute([]).tracedKm, 0);
});

test("parity cannot see disconnection, and the two shapes that exploit it are refused", () => {
  // TWO DISJOINT CLOSED LOOPS have no odd ends whatever, so parity alone calls this a
  // circuit and hands over the sum of two walks.
  const twoLoops = [...circuitOf(2), ...circuitOf(2).map(shifted(0.5, 0.5))];
  assert.equal(twoLoops.filter((m) => m.type === "way").length, 8);
  assert.equal(measureRoute(twoLoops).closureGapM, Infinity);

  // A CLOSED LOOP BESIDE A SHORT DISCONNECTED ARM has exactly two odd ends, a few metres
  // apart. This is `Eiszeitpfade: Laichinger Höhlentour` -- 70 ways, two pieces, ends 8 m
  // apart, 11.95 km summed against an 11.8 km tag, and it was on a published card.
  const loopPlusArm = [
    ...circuitOf(11.8),
    way([48.5, 9.5], [48.5 + mToDeg(20), 9.5], [48.5 + mToDeg(8), 9.5001]),
  ];
  const shape = measureRoute(loopPlusArm);
  assert.equal(shape.closureGapM, Infinity);
  assert.ok(!shapeSupportsDistance(shape, 11.8));
});

test("a way ending in the middle of another is a junction, not a second route", () => {
  // Three ways, and the third touches the others ONLY at B — a point in the interior of the
  // first, not one of its endpoints. That is a junction on the ground and a routine thing to
  // map: `Planetenweg Aichwald` is 27 ways of it and a genuine 4.5 km circuit, and unioning
  // way ENDPOINTS alone splits it in two. Over all 46 relations this stage fetches, that is
  // the only disagreement between the two graphs, and endpoint-only gives the wrong answer.
  const A: [number, number] = [48.0, 9.0];
  const B: [number, number] = [48.0 + mToDeg(400), 9.0];
  const C: [number, number] = [48.0 + mToDeg(800), 9.0];
  const D: [number, number] = [48.0 + mToDeg(800), 9.0 + mToDeg(600)];
  const E: [number, number] = [48.0 + mToDeg(400), 9.0 - mToDeg(200)];

  const withJunction = [
    way(A, B, C), // B is interior
    way(C, D, A), // closes the circuit: every endpoint is now even
    way(B, E, B), // a spur off B and back, touching nothing else
  ];
  // Every endpoint has even degree, so parity says "circuit"; the verdict therefore rests
  // entirely on whether B counts as connecting the spur to the rest.
  assert.equal(measureRoute(withJunction).closureGapM, 0);

  // Move that spur so it touches nothing at all, and it is two routes again.
  const detached = [way(A, B, C), way(C, D, A), ...[way(B, E, B)].map(shifted(0.5, 0.5))];
  assert.equal(measureRoute(detached).closureGapM, Infinity);
});

test("members that are not traced ways are ignored, in order and in reverse", () => {
  // Route relations carry guidepost nodes and the odd member with no geometry at all.
  const withNoise: RouteMember[] = [
    { type: "node", role: "guidepost", geometry: [{ lat: 48.0, lon: 9.0 }] },
    { type: "way", role: "", geometry: [{ lat: 48.0, lon: 9.0 }] }, // one point, no length
    ...circuit(0),
    { type: "way", role: "forward" },
  ];
  const shape = measureRoute(withNoise);
  assert.equal(shape.closureGapM, 0);
  assert.ok(Math.abs(shape.tracedKm - measureRoute(circuit(0)).tracedKm) < 1e-9);

  // Members arrive out of order and reversed far more often than not, and degree counting
  // does not care, which is the whole reason it is used instead of walking the route.
  const shuffled = [...circuit(0)].reverse();
  assert.equal(measureRoute(shuffled).closureGapM, 0);
});

test("the length band is where the relation and its own tag have to agree", () => {
  const shape = measureRoute(circuit(0));
  const traced = shape.tracedKm;

  assert.ok(shapeSupportsDistance(shape, traced));
  assert.ok(shapeSupportsDistance(shape, traced / 1.05)); // Traufgang Felsenmeersteig
  assert.ok(shapeSupportsDistance(shape, traced / 0.98)); // Baumartenlehrpfad
  // Johannes-Kepler-Planetenweg at 1.54, Schwarzwaldbahn - Oberer at 0.55, Rundweg
  // Kolbinger Höhle at 0.37 — the relation and the tag describe different things.
  for (const ratio of [1.54, 0.55, 0.37, 1.2, 0.85]) {
    assert.ok(!shapeSupportsDistance(shape, traced / ratio), `ratio ${ratio}`);
  }
  // A length that agrees perfectly cannot rescue a route that does not close.
  const open = measureRoute(circuit(415));
  assert.ok(!shapeSupportsDistance(open, open.tracedKm));
});

test("the query asks for member geometry, batched by id", () => {
  assert.equal(geometryQuery([1, 2, 3]), "[out:json][timeout:180];relation(id:1,2,3);out geom;");
});

// ── the stage ─────────────────────────────────────────────────────────────────────

function addRelation(
  externalId: string,
  name: string,
  lat: number,
  lon: number,
  tags: Record<string, string>,
): number {
  const row = db
    .prepare(
      `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                        is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
       VALUES ('osm', ?, ?, ?, ?, ?, ?, 'named_feature', 1, ?, 'ODbL',
               '© OpenStreetMap contributors', ?, ?)
       RETURNING id`,
    )
    .get(
      externalId,
      name,
      normalizeName(name),
      lat,
      lon,
      geohash(lat, lon),
      JSON.stringify({ type: "route", route: "hiking", name, ...tags }),
      NOW,
      NOW,
    ) as { id: number };
  return row.id;
}

function addOuting(
  name: string,
  lat: number,
  lon: number,
  extra: { walkKm?: number | null; layers?: Record<string, string>; status?: string } = {},
): number {
  const row = db
    .prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, walk_km, status,
                           discovery, field_layers, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'anchor', ?, ?, ?)
       RETURNING id`,
    )
    .get(
      `${normalizeName(name).replace(/ /g, "-")}-${String(lat)}`,
      name,
      normalizeName(name),
      lat,
      lon,
      geohash(lat, lon),
      extra.walkKm ?? null,
      extra.status ?? "published",
      JSON.stringify(extra.layers ?? { name: "harvested" }),
      NOW,
      NOW,
    ) as { id: number };
  return row.id;
}

/** Answers `relation(id:...)` from fixtures, so no test waits on Overpass or its gap. */
function serving(byId: Record<number, RouteMember[]>): OverpassRunner {
  return async (_db, query) => {
    const ids = /relation\(id:([\d,]+)\)/.exec(query)?.[1]?.split(",").map(Number) ?? [];
    return ids
      .filter((id) => byId[id] !== undefined)
      .map((id) => ({ type: "relation", id, members: byId[id] }));
  };
}

const refusing = (message: string): OverpassRunner => {
  return async () => {
    throw new Error(message);
  };
};

const walkKmOf = (id: number): number | null =>
  (db.prepare("SELECT walk_km FROM outing WHERE id = ?").get(id) as { walk_km: number | null })
    .walk_km;

const layersOf = (id: number): Record<string, string> =>
  JSON.parse(
    (db.prepare("SELECT field_layers FROM outing WHERE id = ?").get(id) as {
      field_layers: string;
    }).field_layers,
  ) as Record<string, string>;

const linksOf = (id: number): Array<{ poi_id: number; role: string }> =>
  (
    db.prepare("SELECT poi_id, role FROM outing_poi WHERE outing_id = ?").all(id) as Array<{
      poi_id: number;
      role: string;
    }>
  ).map((r) => ({ poi_id: r.poi_id, role: r.role }));

const routeRefs = (id: number): number =>
  (
    db
      .prepare(
        `SELECT count(*) n FROM source_ref
          WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'osm-route'`,
      )
      .get(id) as { n: number }
  ).n;

test("a route whose geometry closes and agrees hands over its length, and says where from", () => {
  // Pfullinger Sagenweg carries NO roundtrip tag and is accepted on its geometry alone —
  // the case the tag would have refused.
  const rel = addRelation("relation/3950511", "Pfullinger Sagenweg", 48.4624638, 9.241212, {
    distance: "5.3",
    network: "lwn",
    operator: "Stadt Pfullingen",
  });
  const outing = addOuting("Pfullinger Sagenweg", 48.46561, 9.2312882);

  return linkRouteRelations(db, { overpass: serving({ 3950511: circuitOf(5.3) }) }).then(
    (stats) => {
      assert.equal(stats.geometryFetched, 1);
      assert.equal(stats.walkKmWritten, 1);
      assert.equal(walkKmOf(outing), 5.3);
      assert.equal(layersOf(outing)["walk_km"], "harvested"); // copied, not derived
      assert.deepEqual(linksOf(outing), [{ poi_id: rel, role: "supporting" }]);

      const ref = db
        .prepare(
          `SELECT external_id, url, raw FROM source_ref
            WHERE subject_kind = 'outing' AND subject_id = ?`,
        )
        .get(outing) as { external_id: string; url: string; raw: string };
      assert.equal(ref.external_id, "relation/3950511");
      assert.equal(ref.url, "https://www.openstreetmap.org/relation/3950511");
      const raw = JSON.parse(ref.raw) as { distance: string; closureGapM: number };
      assert.equal(raw.distance, "5.3");
      // The evidence that let the tag through is stored beside it.
      assert.equal(raw.closureGapM, 0);
    },
  );
});

test("a route that does not close is refused however it is tagged", async () => {
  // Planetenweg Oberkochen: no roundtrip tag, ratio 0.97, and 1 650 m between its ends. A
  // family walking it and back does 11.7 km, not the 6 the tag states.
  addRelation("relation/17498809", "Planetenweg Oberkochen", 48.79, 10.1, { distance: "6" });
  const outing = addOuting("Planetenweg Oberkochen", 48.79, 10.1);

  const stats = await linkRouteRelations(db, {
    overpass: serving({ 17498809: [...line(1650)] }),
  });

  assert.equal(stats.notClosed, 1);
  assert.equal(stats.walkKmWritten, 0);
  assert.equal(walkKmOf(outing), null);
  assert.deepEqual(linksOf(outing), []);
});

test("roundtrip=yes does not save a relation that is only a third of its trail", async () => {
  // Rundweg Kolbinger Höhle: tagged yes, mapped as 1.64 km of a stated 4.4 km.
  addRelation("relation/6566981", "Rundweg Kolbinger Höhle", 48.05, 8.95, {
    distance: "4.4",
    roundtrip: "yes",
    route: "foot",
  });
  const outing = addOuting("Rundweg Kolbinger Höhle", 48.05, 8.95);

  const stats = await linkRouteRelations(db, { overpass: serving({ 6566981: circuitOf(1.64) }) });

  assert.equal(stats.notClosed, 0); // it closes
  assert.equal(stats.lengthDisagrees, 1); // and says it is nearly three times as long
  assert.equal(walkKmOf(outing), null);
});

test("a geometry that never arrives is not an answer, and withdraws nothing", async () => {
  const rel = addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, {
    distance: "7.1",
    route: "foot",
  });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662);

  const good = serving({ 9045667: circuitOf(7.1) });
  assert.equal((await linkRouteRelations(db, { overpass: good })).walkKmWritten, 1);
  assert.equal(walkKmOf(outing), 7.1);

  // overpass-api.de rate-limits and answers with an HTML page; `runQuery` turns that into a
  // throw. Reading it as "no geometry" would wipe the table.
  const rateLimited = await linkRouteRelations(db, { overpass: refusing("overpass 429") });
  assert.equal(rateLimited.geometryUnavailable, 1);
  assert.equal(rateLimited.retracted, 0);
  assert.equal(walkKmOf(outing), 7.1);
  assert.equal(routeRefs(outing), 1);

  // A mirror serving a different extract answers 200 with an empty element list. Same rule.
  const emptyMirror = await linkRouteRelations(db, { overpass: serving({}) });
  assert.equal(emptyMirror.geometryUnavailable, 1);
  assert.equal(emptyMirror.retracted, 0);
  assert.equal(walkKmOf(outing), 7.1);
  assert.deepEqual(linksOf(outing), [{ poi_id: rel, role: "supporting" }]);
});

test("a claim this stage made is withdrawn when the route stops supporting it", async () => {
  addRelation("relation/3256133", "Traufgang Felsenmeersteig", 48.28, 9.06, { distance: "16" });
  const outing = addOuting("Traufgang Felsenmeersteig", 48.28, 9.06);
  await linkRouteRelations(db, { overpass: serving({ 3256133: circuitOf(16) }) });
  assert.equal(walkKmOf(outing), 16);

  // The route is re-drawn and no longer comes back to where it started.
  const stats = await linkRouteRelations(db, { overpass: serving({ 3256133: line(1650) }) });

  assert.equal(stats.notClosed, 1);
  assert.equal(stats.retracted, 1);
  assert.equal(walkKmOf(outing), null);
  // The layer entry goes with the value — a NULL stamped `harvested` claims a source for an
  // absence.
  assert.equal("walk_km" in layersOf(outing), false);
  assert.equal(routeRefs(outing), 0);
  // The relation is still standing where it stands, so the companion link stays.
  assert.equal(linksOf(outing).length, 1);
});

test("a claim still supported is not withdrawn by the pass that could withdraw it", async () => {
  addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, { distance: "7.1" });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662);
  const geom = serving({ 9045667: circuitOf(7.1) });
  await linkRouteRelations(db, { overpass: geom });

  const second = await linkRouteRelations(db, { overpass: geom });
  assert.equal(second.retracted, 0);
  assert.equal(second.alreadyAnswered, 1);
  assert.equal(second.walkKmWritten, 0);
  assert.equal(second.linked, 0);
  assert.equal(walkKmOf(outing), 7.1);

  const forced = await linkRouteRelations(db, { overpass: geom, force: true });
  assert.equal(forced.walkKmWritten, 1);
  assert.equal(forced.linked, 0);
  assert.equal(walkKmOf(outing), 7.1);
});

test("a walk the family measured is never overwritten, and costs no request", async () => {
  addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, { distance: "7.1" });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662, {
    walkKm: 4.2,
    layers: { name: "harvested", walk_km: "human" },
  });

  // A human-held row never reaches the fetch at all, so a refusing transport is not a
  // problem for it.
  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called"), force: true });

  assert.equal(stats.humanHeld, 1);
  assert.equal(stats.geometryUnavailable, 0);
  assert.equal(stats.walkKmWritten, 0);
  assert.equal(stats.retracted, 0);
  assert.equal(walkKmOf(outing), 4.2);
  assert.equal(layersOf(outing)["walk_km"], "human");
});

test("a walk the family took over is left alone, value and provenance both", async () => {
  const rel = addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, {
    distance: "7.1",
  });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662);
  await linkRouteRelations(db, { overpass: serving({ 9045667: circuitOf(7.1) }) });

  // The family walks it and measures 6.4, then the relation loses its distance entirely.
  db.prepare(
    `UPDATE outing SET walk_km = 6.4,
            field_layers = json_set(field_layers, '$.walk_km', 'human') WHERE id = ?`,
  ).run(outing);
  db.prepare("UPDATE poi SET tags = json_remove(tags, '$.distance') WHERE id = ?").run(rel);

  const stats = await linkRouteRelations(db, { overpass: serving({}), force: true });

  assert.equal(stats.retracted, 0);
  assert.equal(walkKmOf(outing), 6.4);
  assert.equal(layersOf(outing)["walk_km"], "human");
});

// ── the gates that decline before a request is spent ──────────────────────────────

test("the homonym in the next valley cannot reach us", async () => {
  addRelation("relation/3587317", "Gernsbacher Sagenweg", 48.7539592, 8.3395571, {
    distance: "4.0",
  });
  addRelation("relation/9999", "Pfullinger Sagenweg", 49.82, 9.2522, { distance: "9.9" });
  const near = addOuting("Pfullinger Sagenweg", 48.46561, 9.2312882);

  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called") });

  assert.equal(stats.nameMatched, 0);
  assert.equal(walkKmOf(near), null);
});

test("a route beside the outing with a different name is not the outing's walk", async () => {
  // Outing `Waldlehrpfad` with relation `Weinerlebnispfad` 2.9 km attached beside it.
  addRelation("relation/370510", "Weinerlebnispfad", 48.4831, 9.2522, { distance: "2.9" });
  const outing = addOuting("Waldlehrpfad", 48.4831, 9.2522);

  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called") });

  assert.equal(stats.nameMatched, 0);
  assert.equal(walkKmOf(outing), null);
});

test("two routes of one name inside the radius are declined, not resolved by distance", async () => {
  // Both `Obstlehrpfad`, 658 m apart, and the live corpus has exactly this pair.
  addRelation("relation/1736540", "Obstlehrpfad", 48.4831, 9.2522, { distance: "3.0" });
  addRelation("relation/11907425", "Obstlehrpfad", 48.4798, 9.2522, { distance: "5.0" });
  const outing = addOuting("Obstlehrpfad", 48.4831, 9.2522);

  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called") });

  assert.equal(stats.ambiguous, 1);
  assert.equal(walkKmOf(outing), null);
});

test("the radius is a real edge, and it can be narrowed", async () => {
  // 0.0269° of latitude is ~2 990 m, 0.0287° is ~3 190 m.
  addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, { distance: "7.1" });
  const near = addOuting("Lauchert-Höhlen-Weg", 48.2109 + 0.0269, 9.2662);
  const far = addOuting("Lauchert-Höhlen-Weg", 48.2109 + 0.0287, 9.2662);
  const geom = serving({ 9045667: circuitOf(7.1) });

  assert.equal((await linkRouteRelations(db, { overpass: geom })).walkKmWritten, 1);
  assert.equal(walkKmOf(near), 7.1);
  assert.equal(walkKmOf(far), null);

  const tight = await linkRouteRelations(db, { overpass: geom, force: true, maxMetres: 500 });
  assert.equal(tight.nameMatched, 0);
  assert.equal(tight.walkKmWritten, 0);
});

test("a route you ride is not a walk, whatever its length says", async () => {
  // Outing `Höhlen Tour` really does match `relation/1778263`, a 26 km cycling loop.
  addRelation("relation/1778263", "Höhlen Tour", 48.5, 9.7, {
    distance: "26",
    roundtrip: "yes",
    route: "bicycle",
  });
  const outing = addOuting("Höhlen Tour", 48.5, 9.7);

  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called") });

  assert.equal(stats.notOnFoot, 1);
  assert.equal(walkKmOf(outing), null);
  assert.deepEqual(linksOf(outing), []);
});

test("a blank distance is the mapper saying nothing, not something we failed to read", async () => {
  addRelation("relation/2", "Obstlehrpfad", 48.4831, 9.2522, { distance: "  " });
  addRelation("relation/3", "Beispielweg", 48.4831, 9.2522, { distance: "ca. 5 bis 7" });
  const blank = addOuting("Obstlehrpfad", 48.4831, 9.2522);
  const unreadable = addOuting("Beispielweg", 48.4831, 9.2522);

  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called") });

  assert.equal(stats.noDistance, 1);
  assert.equal(stats.unparseable, 1);
  assert.equal(walkKmOf(blank), null);
  assert.equal(walkKmOf(unreadable), null);
});

test("clustering owns the role: an existing anchor link is never downgraded", async () => {
  const rel = addRelation("relation/8335149", "Eiszeitpfade: Laichinger Höhlentour", 48.49, 9.69, {
    distance: "11.8",
  });
  const outing = addOuting("Eiszeitpfade: Laichinger Höhlentour", 48.49, 9.69);
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(outing, rel);

  const stats = await linkRouteRelations(db, { overpass: serving({ 8335149: circuitOf(11.8) }) });

  assert.equal(stats.walkKmWritten, 1);
  assert.equal(stats.linked, 0);
  assert.deepEqual(linksOf(outing), [{ poi_id: rel, role: "anchor" }]);
});

test("a rejected outing is not touched, and a candidate is", async () => {
  addRelation("relation/13236613", "Vermessungslehrpfad", 48.6, 9.6, { distance: "14" });
  const candidate = addOuting("Vermessungslehrpfad", 48.6, 9.6, { status: "candidate" });
  const rejected = addOuting("Vermessungslehrpfad", 48.6001, 9.6, { status: "rejected" });

  const stats = await linkRouteRelations(db, { overpass: serving({ 13236613: circuitOf(14) }) });

  assert.equal(stats.walkKmWritten, 1);
  assert.equal(walkKmOf(candidate), 14);
  assert.equal(walkKmOf(rejected), null);
});

test("a relation that is not a route is invisible, whatever it is called", async () => {
  // 308 of the 613 relations in `poi` carry no `route` tag at all — boundaries,
  // multipolygons, site relations. `type=route` is what makes a distance mean a walk.
  db.prepare(
    `INSERT INTO poi (source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES ('osm', 'relation/4242', 'Waldlehrpfad', 'waldlehrpfad', 48.4831, 9.2522, ?,
             'named_feature', 1, ?, 'ODbL', '© OpenStreetMap contributors', ?, ?)`,
  ).run(
    geohash(48.4831, 9.2522),
    JSON.stringify({ type: "multipolygon", name: "Waldlehrpfad", distance: "3" }),
    NOW,
    NOW,
  );
  const outing = addOuting("Waldlehrpfad", 48.4831, 9.2522);

  const stats = await linkRouteRelations(db, { overpass: refusing("must not be called") });

  assert.equal(stats.relations, 0);
  assert.equal(walkKmOf(outing), null);
});

test("rejecting an outing does not destroy a claim the evidence still supports", async () => {
  // `matchByName` reads candidate and published only, so a row `facts` or `cluster:repair`
  // rejected afterwards is absent from `upheld` for a reason that has nothing to do with the
  // relation. Retracting it would delete a correct number, print the WITHDRAWN alarm for the
  // wrong reason, and outlive the rejection — `facts-repair` restores such rows.
  addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, { distance: "7.1" });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662);
  const geom = serving({ 9045667: circuitOf(7.1) });
  await linkRouteRelations(db, { overpass: geom });

  db.prepare("UPDATE outing SET status = 'rejected' WHERE id = ?").run(outing);
  const stats = await linkRouteRelations(db, { overpass: geom });

  assert.equal(stats.retracted, 0);
  assert.equal(walkKmOf(outing), 7.1);
  assert.equal(routeRefs(outing), 1);
});

test("a relation returned with no members at all is unavailable, not a disagreement", async () => {
  // `members: []` is truthy, so a bare check measures it as a zero-length route, fails the
  // length gate and RETRACTS — for exactly the information that "absent from the response"
  // conveys, which is treated as unavailable.
  addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, { distance: "7.1" });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662);
  await linkRouteRelations(db, { overpass: serving({ 9045667: circuitOf(7.1) }) });

  const stats = await linkRouteRelations(db, { overpass: serving({ 9045667: [] }) });

  assert.equal(stats.geometryUnavailable, 1);
  assert.equal(stats.lengthDisagrees, 0);
  assert.equal(stats.retracted, 0);
  assert.equal(walkKmOf(outing), 7.1);
});

test("a relation renamed upstream does not leave its reference behind", async () => {
  // `addSourceRef` is keyed on external_id, so without the supersede the card would credit
  // two routes for one walk — and the retraction pass would then count that outing twice.
  const oldRel = addRelation("relation/111", "Wegle", 48.3, 9.3, { distance: "3" });
  const outing = addOuting("Wegle", 48.3, 9.3);
  await linkRouteRelations(db, { overpass: serving({ 111: circuitOf(3) }) });
  assert.equal(routeRefs(outing), 1);

  // The old relation is renamed away and a new one takes the name at the same spot.
  db.prepare("UPDATE poi SET name = 'Anderes Wegle', name_norm = 'anderes wegle' WHERE id = ?").run(
    oldRel,
  );
  addRelation("relation/222", "Wegle", 48.3, 9.3, { distance: "3" });

  const stats = await linkRouteRelations(db, {
    overpass: serving({ 222: circuitOf(3) }),
    force: true,
  });

  assert.equal(stats.walkKmWritten, 1);
  assert.equal(routeRefs(outing), 1);
  assert.equal(
    (
      db
        .prepare(
          `SELECT external_id FROM source_ref
            WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'osm-route'`,
        )
        .get(outing) as { external_id: string }
    ).external_id,
    "relation/222",
  );

  // And a retraction of that outing is counted once, not once per reference.
  const gone = await linkRouteRelations(db, { overpass: serving({ 222: line(1650) }) });
  assert.equal(gone.retracted, 1);
  assert.equal(walkKmOf(outing), null);
});

// ── the real transport, once ──────────────────────────────────────────────────────

test("the shipped Overpass path reads a cached out-geom response end to end", async () => {
  // The only test that goes through `runQuery`, so the query string, the POST body and the
  // response shape are all the real ones rather than a stub's idea of them.
  addRelation("relation/9045667", "Lauchert-Höhlen-Weg", 48.2109, 9.2662, { distance: "7.1" });
  const outing = addOuting("Lauchert-Höhlen-Weg", 48.2109, 9.2662);

  const query = geometryQuery([9045667]);
  const body = `data=${encodeURIComponent(query)}`;
  db.prepare(
    `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body) VALUES (?, ?, ?, 200, ?)`,
  ).run(
    urlHash(ENDPOINTS[0]!, body),
    ENDPOINTS[0]!,
    nowIso(),
    JSON.stringify({
      version: 0.6,
      elements: [{ type: "relation", id: 9045667, members: circuitOf(7.1) }],
    }),
  );

  const stats = await linkRouteRelations(db);

  assert.equal(stats.geometryFetched, 1);
  assert.equal(stats.walkKmWritten, 1);
  assert.equal(walkKmOf(outing), 7.1);
});
