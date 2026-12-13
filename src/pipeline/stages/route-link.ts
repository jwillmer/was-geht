import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { haversineM, normalizeName } from "../../lib/geo.ts";
import { searchName } from "./photos.ts";
import { addSourceRef } from "../poi-repo.ts";
import { runQuery } from "../sources/overpass.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * How long the walk is, from the waymarked route that says so — and from its own geometry.
 *
 * `walk_km` has been NULL on every row since the schema was written, and `approach.ts` says
 * why: the public OSRM server answers `/route/v1/foot/` with the driving profile, so there
 * is no pedestrian router and a routed number would be a car's route presented as a walk.
 * That is still true. This stage does not route anything. It reads a number a mapper
 * WROTE DOWN — the `distance` tag on an OSM `type=route` relation — which is an asserted
 * fact with a named source rather than a computed one (ADR 0002, clause 2).
 *
 * 305 of those relations are already in `poi`, harvested by the name sweep and never read
 * by anything. 81 state a distance.
 *
 * **The name is the gate, and the coordinate is only a sanity bound.** A route relation is
 * stored at its bounding-box CENTRE — `out center` — which for a 16 km loop is a point in a
 * field that nobody walks to. So proximity cannot decide identity here and is not asked to:
 * it exists to keep the homonym 150 km away out (`docs/findings.md`, the two other Burg
 * Mühlhausens), and the corpus holds both `Pfullinger Sagenweg` and `Gernsbacher Sagenweg`,
 * so that collision is local as well as theoretical. Two relations of the same name inside
 * the radius are DECLINED rather than resolved by distance — there are two, `Obstlehrpfad`
 * 658 m apart, and picking the nearer one would be a guess.
 *
 * **Whether the tag may be stored is decided by the route's GEOMETRY, not by its
 * `roundtrip` tag.** `walk_km` means a round trip. A closed circuit's stated length is one;
 * a linear route's is half of one. `roundtrip` looks like the answer and is wrong in both
 * directions, measured over 15 relations fetched with `out geom`:
 *
 * ```
 * name                          tag    gap_m  traced   dist    ratio
 * Pfullinger Sagenweg           —         37    5.23   5.3      0.99  accept
 * Planetenweg                   —          0    5.67   5.5      1.03  accept
 * Traufgang Felsenmeersteig     yes        0   16.73   16       1.05  accept
 * Johannes-Kepler-Planetenweg   no       inf   15.53   10.1 km  1.54  decline
 * Schwarzwaldbahn - Oberer      no      1260    3.28   6        0.55  decline
 * Planetenweg Oberkochen        —       1650    5.83   6        0.97  decline
 * Rundweg Kolbinger Höhle       yes      415    1.64   4.4      0.37  decline
 * Schwarzwaldbahn - Unterer     yes      inf    6.33   6.8      0.93  decline
 * ```
 *
 * Both halves are load-bearing and neither alone is enough:
 *
 *  - **Closure** — the gap between the two odd-degree ends of the traced members, or
 *    infinity where more than two are left loose or the members do not form one connected
 *    piece and the relation is therefore not a single walk. It is
 *    the only thing that rejects `Planetenweg Oberkochen`, which carries no `roundtrip` tag
 *    and a ratio of 0.97 and is nonetheless LINEAR: a family walking it and back does
 *    11.7 km, not the 6 the tag states.
 *  - **Ratio** — traced length over the stated `distance`. It is the only thing that rejects
 *    `Rundweg Kolbinger Höhle`, tagged `roundtrip=yes` and mapped as 1.64 km of a 4.4 km
 *    trail: the relation is incomplete, so the tag describes something the geometry does not
 *    contain and we cannot check the claim at all.
 *
 * Two of the eight refusals above carry `roundtrip=yes` and two of the accepted carry no
 * `roundtrip` at all, so the tag is not consulted anywhere in this file. What is consulted
 * is whether the mapped route comes back to where it started and is as long as it says.
 *
 * **A fetch that fails is not a refusal.** overpass-api.de rate-limits and answers with an
 * HTML error page rather than JSON; read as "no geometry" that would silently withdraw every
 * number in the table. `runQuery` treats a non-JSON body as a failure and rotates mirrors,
 * and a relation whose geometry did not arrive is counted, left exactly as it is, and
 * re-asked next run — never declined and never retracted.
 *
 * **What the number is, and what it is not.** `outing.walk_km` is described in the schema as
 * "round trip from the car park", and what this stage stores is the ROUTE's own length. Those
 * differ by the approach leg: all 27 accepted outings have a `parking_distance_m`, up to
 * 749 m, so published `Märchenpfad` reads "Weg 1 km" with the car park 240 m off. Adding
 * twice that straight line is not the fix — it is a computed guess bolted onto an asserted
 * fact, and it double-counts every loop that starts at the car park, which is most of them.
 * The card already prints `Parkplatz 240 m` on its own row directly beneath, exactly as
 * `parking_distance_m` is "straight-line and named as what it is" in `approach.ts`. So the
 * number is the trail's, honestly, and the walk to the trailhead is the row below it.
 *
 * **A claim made here can be withdrawn here.** A mapper removes `distance`, or re-draws the
 * route so it no longer closes. Without a retraction pass the outing would simply be declined
 * at an earlier gate and keep a stale number that `field_layers` still calls `harvested`. So
 * the source_ref this stage writes is also its record of authorship, and every run re-checks
 * the ones it left behind — which is why an already-answered outing is still measured.
 *
 * Measured on 1 150 published and 4 079 candidate outings, against the live Overpass: 183
 * outings have an exact-name route relation within the radius; 2 are ambiguous, 7 are not on
 * foot and 122 state no distance, all of which decline before a request is spent. Of the 46
 * relations then fetched, 19 do not close and 6 disagree with their own tag, and **27 outings
 * are accepted — 6 published, 21 candidates**, with 4 relations newly linked (the rest are
 * already an anchor or a payoff of their outing). Two `out geom` calls, 9–22 s cold and
 * nothing at all for the next thirty days.
 *
 * Three of the refusals sit within two per cent of a threshold and are named here so the next
 * person does not think they were never looked at: `Naturerlebnispfad Magstadt` closes at 0 m
 * with a ratio of 1.18, `Biotoplehrpfad` agrees exactly on length and closes at 166 m, and
 * `Weinlehrpfad am Klosterberg` closes at 0 m with a ratio of 0.896. A band has edges
 * wherever it is drawn; these are the rows that would move if it were redrawn.
 */

/**
 * How far the relation's bbox centre may sit from the outing.
 *
 * Not a "is this the same place" test — see above. Three kilometres is the radius at which
 * a genuine match can still be far away: `Traufgang Felsenmeersteig` is a 16 km loop whose
 * centre lands 1 414 m from the outing, and it is correct. Nothing in the accepted set sits
 * between 1 414 m and the radius, so the number is not load-bearing at the top end; what it
 * bounds is the other direction, where a same-named route in another valley would otherwise
 * hand this outing its length.
 */
const MATCH_RADIUS_M = 3_000;

/**
 * How far apart the two ends of the traced route may be and still count as a circuit.
 *
 * Read off the measurement rather than chosen: the accepted routes close at 0 m and 37 m,
 * and the nearest linear one is `Rundweg Kolbinger Höhle` at 415 m, with the rest at 1 260 m,
 * 1 650 m and infinity. 150 m sits in a gap of a factor of eleven. The slack above zero is
 * for the real thing it forgives — a Rundweg whose two ends are mapped as separate nodes a
 * few metres apart at the same car park, which is `Pfullinger Sagenweg`.
 */
const MAX_CLOSURE_GAP_M = 150;

/**
 * How far the traced length may sit from the stated one.
 *
 * Asymmetric on purpose: the traced line is a polyline through mapped nodes, so it is
 * slightly LONGER than a signposted round figure more often than shorter — the accepted
 * ratios run 0.98 to 1.06. Outside this band the relation and its tag are describing
 * different things and neither is evidence about the other: 1.54 is a route mapped half
 * again as long as it claims, 0.37 is a trail with two thirds of it missing.
 */
const RATIO_MIN = 0.9;
const RATIO_MAX = 1.15;

/** Ids per `relation(id:...)` request. Two calls covers the whole candidate set. */
const GEOMETRY_BATCH = 25;

/** The one query this stage sends. Exported so a test asserts the shape rather than guessing it. */
export const geometryQuery = (ids: readonly number[]): string =>
  `[out:json][timeout:180];relation(id:${ids.join(",")});out geom;`;

/**
 * How the Overpass call is made, so the gate can be driven from fixtures.
 *
 * Defaults to `runQuery` and is overridden only by tests. The seam is the TRANSPORT rather
 * than the whole geometry step on purpose: batching, the empty-response rule and the
 * measurement are all real code under test, and the only thing standing in is the mirror
 * rotation that `sources/overpass.ts` already owns.
 */
export type OverpassRunner = (db: Db, query: string, force: boolean) => Promise<unknown[]>;

/**
 * The route modes that are people on foot, because `walk_km` is a WALK.
 *
 * A whitelist rather than a blacklist, on the same reasoning as `POOL_CATEGORY_KIND`: the
 * twelve modes in the corpus include `bus`, `power`, `raceway` and `art`, and an unfamiliar
 * one yields nothing rather than a number. It costs one row today and it is the right one:
 * outing `Höhlen Tour` matches a `route=bicycle` relation of 26 km, and "Weg 26 km" on a
 * card for a one-, a three- and a six-year-old is a bike tour wearing a walk's label.
 */
const ON_FOOT = new Set([
  "hiking",
  "foot",
  "walking",
  "fitness_trail",
  "nordic_walking",
  "natural_trail",
  "educational_trail",
]);

export type RouteLinkStats = {
  /** Named `type=route` relations in `poi` — the population, before any gate. */
  relations: number;
  /** Outings with at least one exact-name relation inside the radius. */
  nameMatched: number;
  ambiguous: number;
  notOnFoot: number;
  /** The relation says nothing about how long it is — including an empty `distance`. */
  noDistance: number;
  /** It said something and `parseRouteKm` refused it, out-of-range values included. */
  unparseable: number;
  /** RELATIONS whose geometry came back and was measured. */
  geometryFetched: number;
  /**
   * OUTINGS whose relation's geometry did not arrive — Overpass refused, or answered without
   * it. Left exactly as they are and re-asked next run, never declined and never retracted.
   * Counted per outing rather than per relation because that is what was left undecided.
   */
  geometryUnavailable: number;
  notClosed: number;
  lengthDisagrees: number;
  linked: number;
  walkKmWritten: number;
  /** The family answered this one; the pipeline may not touch it. */
  humanHeld: number;
  /** Already answered by an earlier run, and `--force` was not asked for. */
  alreadyAnswered: number;
  /** A number an earlier run wrote that the relation no longer supports, taken back. */
  retracted: number;
};

type RelationRow = {
  id: number;
  external_id: string;
  name_norm: string;
  lat: number;
  lon: number;
  tags: string;
  licence: string;
  attribution: string;
};

type OutingRow = {
  id: number;
  /** The display name, qualifier and all; `searchName` takes ours back off for the join. */
  name: string;
  municipality: string | null;
  name_norm: string;
  lat: number;
  lon: number;
  walk_km: number | null;
  field_layers: string;
};

type Candidate = {
  outing: OutingRow;
  relation: RelationRow;
  osmId: number;
  km: number;
  tags: Record<string, unknown>;
};

/** One point of a way member's traced line, as `out geom` returns it. */
export type GeomPoint = { lat: number; lon: number };

/** A relation as `out geom` returns it: members carrying their own coordinates. */
export type RouteMember = { type: string; role?: string; geometry?: GeomPoint[] };

export type RouteShape = {
  /** Length of every traced way member, in km. */
  tracedKm: number;
  /**
   * Distance between the route's two loose ends: 0 when it closes, `Infinity` when the
   * members do not form a single line at all.
   */
  closureGapM: number;
};

/**
 * Reads a `distance` tag as kilometres, or refuses.
 *
 * The tag is documented as a number in kilometres and is mostly written that way; 6 of the
 * 81 in the corpus append `km`, and one writes `1,8` with the German decimal comma. Anything
 * else — a range, a mile suffix, a sentence — is NULL, which is the correct value rather
 * than a repaired guess (ADR 0002). The upper bound is a sanity check, not a preference: a
 * three-digit walk is a long-distance trail somebody attached to a playground, and it is not
 * this family's afternoon.
 */
export function parseRouteKm(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*([0-9]+(?:[.,][0-9]+)?)\s*(?:km)?\s*$/i.exec(raw);
  if (!m) return null;
  const km = Number(m[1]!.replace(",", "."));
  if (!Number.isFinite(km) || km <= 0 || km >= 200) return null;
  return km;
}

/**
 * Traces the relation's way members and asks whether they come back to where they started.
 *
 * Every way member counts, whatever its role. `forward`, `backward` and `alternative` arms
 * would each distort the traced length, and the measurement above was calibrated with all of
 * them in — the eight refusals and seven acceptances it separates are the answer, and
 * dropping roles by hand would be tuning against a set of fifteen.
 *
 * Closure is degree counting rather than an attempt to walk the route in order, because a
 * relation's members are frequently out of order and sometimes reversed, and a traversal
 * that gives up on the first gap cannot tell "drawn out of order" from "not a loop". Each
 * way contributes its two endpoints; a junction where two ways meet appears twice and is
 * even. What is left odd is where the line ends. None odd is a circuit; exactly two odd is a
 * line whose ends are those two points; more than two means the relation is in pieces.
 *
 * Parity alone is not enough, and the two cases it cannot see are why every geometry point is
 * also unioned into components: two DISJOINT closed loops have no odd ends whatever, and a
 * closed loop beside a short disconnected arm has exactly two a few metres apart. Both would
 * read as a circuit, with a `tracedKm` that is the sum of pieces no family can walk in one
 * go. So anything in more than one piece has no gap at all, whatever its parity says.
 */
export function measureRoute(members: readonly RouteMember[]): RouteShape {
  let metres = 0;
  const seen = new Map<string, GeomPoint>();
  const odd = new Set<string>();
  const parent = new Map<string, string>();

  const key = (p: GeomPoint): string => `${p.lat.toFixed(7)},${p.lon.toFixed(7)}`;
  const find = (k: string): string => {
    let root = k;
    while (parent.get(root) !== root) root = parent.get(root)!;
    // Path compression, so a long route does not walk the chain once per point.
    let walk = k;
    while (parent.get(walk) !== root) {
      const next = parent.get(walk)!;
      parent.set(walk, root);
      walk = next;
    }
    return root;
  };
  const node = (p: GeomPoint): string => {
    const k = key(p);
    if (!parent.has(k)) parent.set(k, k);
    return k;
  };
  const join = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const m of members) {
    if (m.type !== "way") continue;
    const line = m.geometry;
    if (!line || line.length < 2) continue;
    for (let i = 1; i < line.length; i++) {
      metres += haversineM(line[i - 1]!, line[i]!);
      // EVERY consecutive pair, not just the way's two ends. Connectivity has to be the real
      // one: a way that ends in the MIDDLE of another way is a junction on the ground and a
      // routine thing to map, and joining endpoints only reads it as two routes. Measured
      // over the 46 relations this stage fetches, endpoint-only connectivity splits
      // `Planetenweg Aichwald` — 27 ways, a genuine 4.5 km circuit — into two pieces.
      join(node(line[i - 1]!), node(line[i]!));
    }
    for (const p of [line[0]!, line[line.length - 1]!]) {
      const k = node(p);
      seen.set(k, p);
      if (odd.has(k)) odd.delete(k);
      else odd.add(k);
    }
  }

  // Two disjoint closed loops have NO odd ends at all, and a loop beside a short
  // disconnected arm has exactly two — so parity alone reads both as walkable circuits and
  // hands over a `tracedKm` that is the sum of pieces nobody can walk in one go. That is not
  // hypothetical: `Eiszeitpfade: Laichinger Höhlentour` is 70 ways in two pieces whose loose
  // ends are 8 m apart and whose lengths sum to 11.95 against an 11.8 tag, so parity and
  // ratio both wave it through. It is the only one of the 46, and it was on a published card.
  const components = new Set([...parent.keys()].map(find)).size;
  const ends = [...odd];
  const closureGapM =
    components > 1
      ? Infinity
      : ends.length === 0
        ? 0
        : ends.length === 2
          ? haversineM(seen.get(ends[0]!)!, seen.get(ends[1]!)!)
          : Infinity;

  return { tracedKm: metres / 1000, closureGapM };
}

/** Does the mapped route close, and is it as long as it says it is? */
export function shapeSupportsDistance(shape: RouteShape, statedKm: number): boolean {
  if (shape.tracedKm <= 0 || statedKm <= 0) return false;
  if (!(shape.closureGapM <= MAX_CLOSURE_GAP_M)) return false;
  const ratio = shape.tracedKm / statedKm;
  return ratio >= RATIO_MIN && ratio <= RATIO_MAX;
}

const isHuman = (layers: string, field: string): boolean => {
  try {
    return (JSON.parse(layers) as Record<string, string>)[field] === "human";
  } catch {
    return false;
  }
};

const osmIdOf = (externalId: string): number | null => {
  const n = Number(externalId.slice("relation/".length));
  return Number.isInteger(n) && n > 0 ? n : null;
};

export async function linkRouteRelations(
  db: Db,
  opts: { force?: boolean; maxMetres?: number; overpass?: OverpassRunner } = {},
): Promise<RouteLinkStats> {
  const stats: RouteLinkStats = {
    relations: 0,
    nameMatched: 0,
    ambiguous: 0,
    notOnFoot: 0,
    noDistance: 0,
    unparseable: 0,
    geometryFetched: 0,
    geometryUnavailable: 0,
    notClosed: 0,
    lengthDisagrees: 0,
    linked: 0,
    walkKmWritten: 0,
    humanHeld: 0,
    alreadyAnswered: 0,
    retracted: 0,
  };
  const runId = startRun(db, "route-link");
  const radius = opts.maxMetres ?? MATCH_RADIUS_M;

  try {
    // Outings whose evidence still supports a route distance, whether or not this run wrote
    // one. Anything NOT in here that carries a source_ref we wrote is a claim to withdraw —
    // so an outing we could not MEASURE this run belongs in here too.
    const upheld = new Set<number>();

    const candidates = matchByName(db, stats, upheld, radius);
    const shapes = await fetchShapes(
      db,
      candidates,
      stats,
      opts.force ?? false,
      opts.overpass ?? runQuery,
    );

    tx(db, () => {
      writeAccepted(db, candidates, shapes, stats, upheld, opts.force ?? false);
      stats.retracted = retractStaleClaims(db, upheld);
    });

    process.stdout.write(
      `  ${stats.relations} route relations, ${stats.nameMatched} outings matched by name\n` +
        `  declined before asking: ${stats.ambiguous} ambiguous, ${stats.notOnFoot} not on ` +
        `foot, ${stats.noDistance} state no distance, ${stats.unparseable} unreadable\n` +
        `  geometry: ${stats.geometryFetched} measured, ${stats.geometryUnavailable} not ` +
        `available; ${stats.notClosed} do not close, ${stats.lengthDisagrees} disagree with ` +
        `their own tag\n` +
        `  ${stats.walkKmWritten} walk_km written, ${stats.linked} relations newly linked` +
        `${stats.humanHeld > 0 ? `, ${stats.humanHeld} held by the family` : ""}` +
        `${stats.alreadyAnswered > 0 ? `, ${stats.alreadyAnswered} already answered` : ""}` +
        `${stats.retracted > 0 ? `, ${stats.retracted} WITHDRAWN` : ""}\n`,
    );

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

/**
 * Every (outing, relation) pair worth spending a request on, and the refusals that are free.
 *
 * Everything here is a local join, so all four of these decline before Overpass is asked at
 * all: fifty-odd relations get fetched instead of three hundred.
 */
function matchByName(
  db: Db,
  stats: RouteLinkStats,
  upheld: Set<number>,
  radius: number,
): Candidate[] {
  const relations = db
    .prepare(
      `SELECT id, external_id, name_norm, lat, lon, tags, licence, attribution
         FROM poi
        WHERE source_kind = 'osm'
          AND external_id LIKE 'relation/%'
          AND name_norm IS NOT NULL AND name_norm != ''
          AND json_extract(tags, '$.type') = 'route'`,
    )
    .all() as RelationRow[];
  stats.relations = relations.length;

  // Exact normalised name, so the index into the relations is the name itself: no grid, no
  // pairwise sweep over 305 x 5 000.
  const byName = new Map<string, RelationRow[]>();
  for (const r of relations) {
    const list = byName.get(r.name_norm);
    if (list) list.push(r);
    else byName.set(r.name_norm, [r]);
  }

  const outings = db
    .prepare(
      `SELECT id, name, municipality, name_norm, lat, lon, walk_km, field_layers
         FROM outing WHERE status IN ('candidate','published')`,
    )
    .all() as OutingRow[];

  const candidates: Candidate[] = [];

  for (const o of outings) {
    // The OUTING's name may carry a `(Gemeinde)` qualifier that `names:qualify` added so the
    // family can tell two `Maerchenpfad`s apart. The RELATION's cannot — it is
    // OpenStreetMap's own string. Comparing the two verbatim loses 13 of the 183 matches, and
    // precisely the ambiguous names this stage exists to serve.
    //
    // Derived from `name`, NOT from `name_norm`: normalisation drops the parentheses, so a
    // qualified row's `name_norm` is already `maerchenpfad hechingen` and there is no
    // qualifier left in it to strip. The base name has to come off the display string first
    // and be normalised after.
    const near = (byName.get(normalizeName(searchName(o.name, o.municipality))) ?? [])
      .filter((r) => haversineM(o, r) <= radius);
    if (near.length === 0) continue;
    stats.nameMatched++;

    if (near.length > 1) {
      // Two waymarked routes of the same name within three kilometres. Nothing here
      // separates them, and the nearer bbox centre is not evidence.
      stats.ambiguous++;
      continue;
    }

    const relation = near[0]!;
    const tags = JSON.parse(relation.tags) as Record<string, unknown>;

    const mode = tags["route"];
    if (typeof mode !== "string" || !ON_FOOT.has(mode.trim().toLowerCase())) {
      stats.notOnFoot++;
      continue;
    }

    const stated = tags["distance"];
    // A blank tag is the mapper saying nothing, not something we failed to read; keeping
    // the two apart is what makes the printed funnel worth auditing.
    if (stated === undefined || stated === null || String(stated).trim() === "") {
      stats.noDistance++;
      continue;
    }
    const km = parseRouteKm(stated);
    if (km === null) {
      stats.unparseable++;
      continue;
    }

    if (isHuman(o.field_layers, "walk_km")) {
      // The family's answer stands, and so does whatever provenance sits beside it: this
      // stage has no authority over the row at all any more, and no reason to fetch for it.
      upheld.add(o.id);
      stats.humanHeld++;
      continue;
    }

    const osmId = osmIdOf(relation.external_id);
    if (osmId === null) continue;
    candidates.push({ outing: o, relation, osmId, km, tags });
  }

  return candidates;
}

/**
 * `out geom` for every distinct candidate relation, batched.
 *
 * A batch that comes back EMPTY is treated as a failure rather than as an answer, and the
 * reason is written up beside `ENDPOINTS` in `sources/overpass.ts`: a regional mirror
 * answers a query outside its extract with HTTP 200 and no elements, which is
 * indistinguishable from "these relations do not exist" and would be cached for thirty days.
 * Here it would also withdraw every number this stage has ever written. Anything not in the
 * result is simply absent from the map, and its outing is left exactly as it is.
 */
async function fetchShapes(
  db: Db,
  candidates: readonly Candidate[],
  stats: RouteLinkStats,
  force: boolean,
  overpass: OverpassRunner,
): Promise<Map<number, RouteShape>> {
  const shapes = new Map<number, RouteShape>();
  const ids = [...new Set(candidates.map((c) => c.osmId))];
  if (ids.length === 0) return shapes;

  for (let i = 0; i < ids.length; i += GEOMETRY_BATCH) {
    const batch = ids.slice(i, i + GEOMETRY_BATCH);
    let elements: Array<{ type: string; id: number; members?: RouteMember[] }>;
    try {
      elements = (await overpass(db, geometryQuery(batch), force)) as Array<{
        type: string;
        id: number;
        members?: RouteMember[];
      }>;
    } catch (err) {
      process.stdout.write(
        `  geometry batch ${i / GEOMETRY_BATCH + 1} failed, left for the next run: ` +
          `${(err as Error).message}\n`,
      );
      continue;
    }
    if (elements.length === 0) {
      process.stdout.write(
        `  geometry batch ${i / GEOMETRY_BATCH + 1} came back empty for ${batch.length} ` +
          `relations — treated as a failure, not as an answer\n`,
      );
      continue;
    }
    for (const el of elements) {
      // `?.length`, not a bare truthiness check: `members: []` is truthy and would measure
      // as a zero-length route, which fails the length gate and RETRACTS. That is the same
      // information as the relation being absent from the response, and absence is treated
      // as unavailable — so an empty member list has to be too.
      if (el.type !== "relation" || !el.members?.length) continue;
      shapes.set(el.id, measureRoute(el.members));
    }
  }

  stats.geometryFetched = shapes.size;
  return shapes;
}

function writeAccepted(
  db: Db,
  candidates: readonly Candidate[],
  shapes: ReadonlyMap<number, RouteShape>,
  stats: RouteLinkStats,
  upheld: Set<number>,
  force: boolean,
): void {
  const link = db.prepare(
    // `DO NOTHING`, never an update: clustering may already hold this POI as the outing's
    // anchor or payoff, and those roles are its decision, not ours.
    //
    // `distance_m` is deliberately NULL. The relation's coordinate is the centre of the
    // route's bounding box, so a metre count to it is a distance to a point on no path;
    // the card renders an unmeasured companion without one, which is the truth.
    //
    // Blast radius of the new links, measured rather than assumed: `endorse` reads every
    // member, and all the newly linked outings already have two or more members and one
    // source_kind, and no route relation in the corpus carries `wikipedia` or `image` — so
    // no score moves. `facts` reads access, hours, fee and wheelchair from the ANCHOR only,
    // so `relation/3256133`'s `access=no` (`note=Traufgang temporär gesperrt`) cannot retire
    // the published outing it now sits beside.
    `INSERT INTO outing_poi (outing_id, poi_id, role, distance_m)
     VALUES (?, ?, 'supporting', NULL)
     ON CONFLICT(outing_id, poi_id) DO NOTHING`,
  );
  const supersede = db.prepare(
    `DELETE FROM source_ref
      WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'osm-route'
        AND external_id IS NOT ?`,
  );
  const setWalk = db.prepare(
    `UPDATE outing
        SET walk_km = ?,
            field_layers = json_set(field_layers, '$.walk_km', 'harvested'),
            updated_at = ?
      WHERE id = ?`,
  );

  for (const c of candidates) {
    const shape = shapes.get(c.osmId);
    if (!shape) {
      // Not measured, so nothing is known this run — in particular not that a number
      // written earlier has become wrong.
      upheld.add(c.outing.id);
      stats.geometryUnavailable++;
      continue;
    }
    if (!(shape.closureGapM <= MAX_CLOSURE_GAP_M)) {
      stats.notClosed++;
      continue;
    }
    if (!shapeSupportsDistance(shape, c.km)) {
      // Also where a relation with no traced way members at all lands: nothing is mapped, so
      // the geometry cannot agree with the tag, and there is no route to measure a walk on.
      stats.lengthDisagrees++;
      continue;
    }

    upheld.add(c.outing.id);

    if (c.outing.walk_km !== null && !force) {
      stats.alreadyAnswered++;
      continue;
    }

    stats.linked += Number(link.run(c.outing.id, c.relation.id).changes);
    // A relation renamed upstream, with a different one taking the name, would otherwise
    // leave its ref behind for ever: `addSourceRef` is keyed on `external_id`, so the new
    // row lands beside the old one and the card credits two routes for one walk.
    supersede.run(c.outing.id, c.relation.external_id);
    addSourceRef(db, {
      subjectKind: "outing",
      subjectId: c.outing.id,
      sourceKind: "osm-route",
      externalId: c.relation.external_id,
      url: `https://www.openstreetmap.org/${c.relation.external_id}`,
      title: (c.tags["name"] as string | undefined) ?? null,
      licence: c.relation.licence,
      attribution: c.relation.attribution,
      raw: {
        distance: c.tags["distance"],
        route: c.tags["route"],
        operator: c.tags["operator"],
        // The evidence that let the tag through, so the claim can be re-checked by hand.
        tracedKm: Number(shape.tracedKm.toFixed(3)),
        closureGapM: Math.round(shape.closureGapM),
      },
    });
    setWalk.run(c.km, nowIso(), c.outing.id);
    stats.walkKmWritten++;
  }
}

/**
 * Take back a `walk_km` whose evidence has gone.
 *
 * The claim is only ever withdrawn where THIS stage made it, and the `osm-route` source_ref is
 * how that is known — the same row that tells a reader on the card where the number came from
 * is what gives the pipeline standing to remove it. A `human` layer is never touched, and
 * neither is a value some other stage may have written: `field_layers.walk_km` must still say
 * `harvested`, so a hand-edit or a future router's `computed` value survives untouched.
 *
 * The `outing_poi` link is deliberately LEFT. The relation is genuinely still there and
 * clustering may by now own the role; removing a companion because its distance tag changed
 * would be this stage reaching past what it knows. Only the claim goes.
 */
function retractStaleClaims(db: Db, upheld: ReadonlySet<number>): number {
  const stale = db
    .prepare(
      // DISTINCT, and status-scoped to exactly the rows `matchByName` reads.
      //
      // Both halves were bugs. Without the status clause an outing that `facts` or
      // `cluster:repair` rejected after this stage wrote its number is absent from `upheld`
      // for a reason that has nothing to do with the evidence, and gets its walk, its layer
      // and its source_ref destroyed — with `WITHDRAWN` printed, which is the alarm that is
      // supposed to mean a mapper took the tag away. `facts-repair` restores such rows to
      // `candidate`, so the damage would outlive the rejection.
      //
      // Without DISTINCT an outing holding two `osm-route` refs — the matched relation was
      // renamed upstream and a new one took the name — is retracted twice and counted twice.
      `SELECT DISTINCT o.id FROM outing o
         JOIN source_ref sr ON sr.subject_kind = 'outing' AND sr.subject_id = o.id
                           AND sr.source_kind = 'osm-route'
        WHERE o.status IN ('candidate','published')
          AND json_extract(o.field_layers, '$.walk_km') = 'harvested'`,
    )
    .all() as Array<{ id: number }>;

  const clear = db.prepare(
    `UPDATE outing
        SET walk_km = NULL,
            field_layers = json_remove(field_layers, '$.walk_km'),
            updated_at = ?
      WHERE id = ?`,
  );
  const dropRef = db.prepare(
    `DELETE FROM source_ref
      WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = 'osm-route'`,
  );

  let retracted = 0;
  for (const row of stale) {
    if (upheld.has(row.id)) continue;
    clear.run(nowIso(), row.id);
    dropRef.run(row.id);
    retracted++;
  }
  return retracted;
}
