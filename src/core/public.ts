import type { Db } from "../db/index.ts";
import { ADMISSION_EVIDENCE_SQL, admissionOf } from "./admission.ts";
import {
  dayOf,
  eventRange,
  getEvent,
  listEvents,
  listHosts,
  MAX_RANGE_DAYS,
  timeLabel,
  type EventCard,
} from "./events.ts";
import { endOnClock, localDay } from "./time.ts";
import { namesTown, townValues } from "./town.ts";
import { countOutings, listOutings, matchingIds, textSearchMode, type OutingFilter } from "./outings.ts";
import { asksFor, memorialsOfViolence } from "./memorial.ts";
import { queryWords, readingsOf, type Reading, type SearchMode } from "./search.ts";
import { normalizeName } from "../lib/geo.ts";
import type {
  PublicEvent,
  PublicFacts,
  PublicHost,
  PublicPhoto,
  PublicPlace,
  PublicSource,
  PublicTag,
} from "./public-types.ts";

/**
 * The open data, read: places, Termine, organisers and tags as a stranger may see them.
 *
 * The API, the GeoJSON dumps and the public MCP all read through here and through nothing else,
 * so the rule "what leaves the house" is written once. Three rules shape every function:
 *
 *   - ONLY WHAT THE APP ITSELF SHOWS. Places are the deck's (`status = 'published'`), less
 *     anything the corpus discarded; Termine are the calendar's live window. The filters are
 *     the app's own functions, called rather than copied, so the open data cannot drift from
 *     the deck.
 *   - CORPUS ONLY. Nothing here reads a household table. The deck readers in `outings.ts` are
 *     called with `PUBLIC_VIEWER`, a user id no account has, so every household subquery in
 *     them resolves to NULL and matches nothing — and the fields published are then read again
 *     here from corpus tables, so not even an empty household value is passed through.
 *   - FIELD BY FIELD. Every object is built from named columns into the allow-listed shape in
 *     `public-types.ts`. No row is spread; a column added to `outing` is not published until
 *     somebody writes it down here.
 */

/**
 * The viewer the deck readers are asked on behalf of: nobody. `app_user` ids start at 1, so
 * `HOUSEHOLD_OF` for 0 is NULL and no visit, snooze, exclusion or answer of any household can
 * match it (`core/household.ts`).
 */
const PUBLIC_VIEWER = 0;

export const MAX_PUBLIC_LIMIT = 500;
const DEFAULT_PUBLIC_LIMIT = 100;
const DAY_MS = 86_400_000;

/**
 * The rendition width a published picture links to: the larger of the two `photos:store` writes
 * (`WIDTHS` in `pipeline/stages/photos-store.ts`, `MEDIA_WIDTHS` in `public/js/format.js`).
 * Spelled out because `core` does not import from `pipeline`.
 */
const PUBLIC_MEDIA_WIDTH = 1080;

/** Where links point: the app's public origin, or "" for relative links. */
export type PublicContext = { origin?: string; now?: Date };

/** A query the caller got wrong: the route answers 400 with the message. */
export class PublicInputError extends Error {}

/**
 * Which places a stranger may see, as one predicate on `outing o`.
 *
 * `o.status = 'published'` is the deck's own rule — `buildWhere` in `core/outings.ts`, which
 * `listOutings` below applies as well. The second half is what the deck reaches through the
 * viewer's household and a public reader has none: a CORPUS discard recorded against the row
 * itself (`exclusion.user_id IS NULL`, `key_kind = 'outing_id'`, written by `discard()` in
 * `pipeline/exclusions.ts` for the owner's hard reasons). On the 2026-12-11 seed no published
 * row carries one, and none matches a corpus exclusion by its durable keys (geohash+name, anchor
 * OSM id) either. Those older keys are NOT checked here: a corpus discard recorded only under
 * them relies on `status` having followed, as the deck does.
 */
const VISIBLE = `o.status = 'published'
  AND NOT EXISTS (SELECT 1 FROM exclusion e
                   WHERE e.user_id IS NULL AND e.key_kind = 'outing_id'
                     AND e.key = CAST(o.id AS TEXT))`;

export type PlaceQuery = {
  /** `[west, south, east, north]` in degrees, the GeoJSON `bbox` order. */
  bbox?: [number, number, number, number];
  town?: string;
  tag?: string;
  /** The place carries every one of these. */
  tags?: string[];
  /** Places with no recorded drive time are left out, and counted in `not_recorded`. */
  maxDriveMinutes?: number;
  /** Only places RECORDED as indoors; those with no record are counted in `not_recorded`. */
  indoor?: true;
  q?: string;
  /**
   * Memorials of violence too (`core/memorial.ts`). Left out otherwise, unless `q` names them: these
   * lists are read out to families. For a copy of the whole data, which says what each one is.
   */
  memorials?: true;
  limit?: number;
  offset?: number;
};

export type EventQuery = {
  /** Both or neither, `YYYY-MM-DD`; checked by `eventRange`. Without them: the next 60 days. */
  from?: string;
  to?: string;
  town?: string;
  /** An organiser id from `/hosts`: `gemeinde:eningen-unter-achalm`. */
  host?: string;
  q?: string;
  limit?: number;
  offset?: number;
};

export type Page<T> = {
  total: number;
  limit: number;
  offset: number;
  items: T[];
  /**
   * With `indoor` or `maxDriveMinutes`: how many places match everything else but have no record
   * of that one. They are not in `items`, and leaving them out unsaid would read as "no".
   */
  not_recorded?: { indoor?: number; drive_minutes?: number };
  /**
   * With `q` on places: the weakest way an item matched. `synonym` means an everyday word stood
   * for something else, and `read_as` says what, so "Regen" is not taken for "suits any rain".
   */
  search?: { matched: SearchMode; read_as?: Reading[] };
  /** Memorials of violence that match as well and are not in `items`; see `PlaceQuery.memorials`. */
  memorials_not_listed?: number;
};

const clampLimit = (n: number | undefined): number =>
  n === undefined || !Number.isFinite(n) ? DEFAULT_PUBLIC_LIMIT : Math.max(1, Math.min(MAX_PUBLIC_LIMIT, Math.floor(n)));
const clampOffset = (n: number | undefined): number =>
  n === undefined || !Number.isFinite(n) ? 0 : Math.max(0, Math.floor(n));

const trimOrigin = (ctx: PublicContext): string => (ctx.origin ?? "").replace(/\/+$/, "");

type ImageRow = {
  url: string | null;
  local_path: string | null;
  author: string | null;
  licence: string | null;
  attribution: string | null;
  source_url: string | null;
};

/** One free picture. The caller has already dropped every row that is not `rights = 'free'`. */
function photo(r: ImageRow, origin: string): PublicPhoto | null {
  const url = r.local_path ? `${origin}/media/${r.local_path}-${PUBLIC_MEDIA_WIDTH}.webp` : r.url;
  if (!url) return null;
  return {
    url,
    author: r.author,
    licence: r.licence,
    attribution: r.attribution,
    source_url: r.source_url,
  };
}

/**
 * A place's address in the app. By slug, which says where it leads and which `/ort/…` opens; by id
 * for a slug that would not come through as one path segment, or that reads as an id.
 */
function placeUrl(origin: string, id: number, slug: string): string {
  return `${origin}/ort/${/^[a-z0-9-]+$/.test(slug) && !/^\d+$/.test(slug) ? slug : id}`;
}

/** `?, ?, ?` for an IN list. Callers never pass an empty list. */
const marks = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

/** Groups rows by their `outing_id`, keeping order. */
function byOuting<R extends { outing_id: number }>(rows: R[]): Map<number, R[]> {
  const out = new Map<number, R[]>();
  for (const r of rows) {
    const list = out.get(r.outing_id);
    if (list) list.push(r);
    else out.set(r.outing_id, [r]);
  }
  return out;
}

type PlaceRow = {
  id: number;
  slug: string;
  name: string;
  summary: string | null;
  lat: number;
  lon: number;
  municipality: string | null;
  district: string | null;
  parking_lat: number | null;
  parking_lon: number | null;
  parking_distance_m: number | null;
  parking_note: string | null;
  walk_km: number | null;
  ascent_m: number | null;
  look_at_only: number;
  seasonal: number;
  endorsement: number;
  drive_minutes: number | null;
  updated_at: string;
  cost_adult_cents: number | null;
  cost_child_cents: number | null;
  cost_note: string | null;
  admission_evidence: string | null;
  age_min: number | null;
  age_max: number | null;
  duration_minutes: number | null;
  stroller_ok: number | null;
  carrier_needed: number | null;
  toilets: number | null;
  changing_table: number | null;
  food_onsite: number | null;
  picnic_ok: number | null;
  bbq_ok: number | null;
  shade: number | null;
  indoor: number | null;
  opening_hours: string | null;
  season_mask: number | null;
  weather: string | null;
};

function weatherList(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    // A malformed value is not evidence of anything; it is published as unknown.
    return null;
  }
}

/**
 * The places with these ids, in this order, as public objects. Visibility has been decided by
 * the caller; this only reads the corpus tables and builds the allow-listed shape.
 */
function hydratePlaces(db: Db, ids: number[], ctx: PublicContext): PublicPlace[] {
  if (ids.length === 0) return [];
  const origin = trimOrigin(ctx);
  const inIds = marks(ids.length);

  const rows = db
    .prepare(
      `SELECT o.id, o.slug, o.name, o.summary, o.lat, o.lon, o.municipality, o.district,
              o.parking_lat, o.parking_lon, o.parking_distance_m, o.parking_note,
              o.walk_km, o.ascent_m, o.look_at_only, o.seasonal, o.endorsement,
              o.drive_minutes, o.updated_at,
              f.cost_adult_cents, f.cost_child_cents, f.cost_note,
              ${ADMISSION_EVIDENCE_SQL} AS admission_evidence,
              f.age_min, f.age_max, f.duration_minutes, f.stroller_ok, f.carrier_needed,
              f.toilets, f.changing_table, f.food_onsite, f.picnic_ok, f.bbq_ok, f.shade,
              f.indoor, f.opening_hours, f.season_mask, f.weather
         FROM outing o LEFT JOIN outing_facts f ON f.outing_id = o.id
        WHERE o.id IN (${inIds})`,
    )
    .all(...ids) as PlaceRow[];

  const tags = byOuting(
    db
      .prepare(
        `SELECT ot.outing_id, t.key FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
          WHERE ot.outing_id IN (${inIds}) ORDER BY ot.outing_id, t.key`,
      )
      .all(...ids) as Array<{ outing_id: number; key: string }>,
  );

  // The same two halves as the detail sheet's sources (`getOuting`): the outing's own, and those
  // of the POIs it was built from. `raw` — the payload as fetched — never leaves.
  const sources = byOuting(
    db
      .prepare(
        `SELECT subject_id AS outing_id, source_kind, url, title, licence, attribution
           FROM source_ref WHERE subject_kind = 'outing' AND subject_id IN (${inIds})
          UNION
         SELECT op.outing_id, sr.source_kind, sr.url, sr.title, sr.licence, sr.attribution
           FROM outing_poi op
          CROSS JOIN source_ref sr ON sr.subject_kind = 'poi' AND sr.subject_id = op.poi_id
          WHERE op.outing_id IN (${inIds})
          ORDER BY 1, 2, 3`,
      )
      .all(...ids, ...ids) as Array<{
        outing_id: number;
        source_kind: string;
        url: string | null;
        title: string | null;
        licence: string | null;
        attribution: string | null;
      }>,
  );

  // Every OSM element the place was built from, its surroundings included: that is what the
  // ODbL attribution is for. CROSS JOIN pins the join order — left to itself the planner drives
  // from `poi`'s (source_kind, external_id) index and takes 2.7 s for a 500-row page; sorted in
  // JS because a DISTINCT/ORDER BY here costs 150 ms for nothing (`poi` is unique per element).
  const osm = byOuting(
    db
      .prepare(
        `SELECT op.outing_id, p.external_id FROM outing_poi op
          CROSS JOIN poi p ON p.id = op.poi_id
          WHERE op.outing_id IN (${inIds}) AND p.source_kind = 'osm'`,
      )
      .all(...ids) as Array<{ outing_id: number; external_id: string }>,
  );

  // Free pictures only, in the card's order (`IMAGE_ORDER` in `core/outings.ts`: a person's
  // choice, then tier; `rights` no longer needs a key because only one value is left).
  const images = byOuting(
    db
      .prepare(
        `SELECT i.outing_id, i.url, i.local_path, i.author, i.licence, i.attribution, i.source_url
           FROM image i
          WHERE i.outing_id IN (${inIds}) AND i.rights = 'free'
          ORDER BY i.outing_id, i.is_primary DESC,
                   CASE i.tier WHEN 'family' THEN 0 WHEN 'press' THEN 1
                               WHEN 'destination_one' THEN 2
                               WHEN 'wikimedia' THEN 3
                               WHEN 'mapillary' THEN 4 WHEN 'flickr' THEN 5
                               WHEN 'web' THEN 6 ELSE 7 END,
                   i.id`,
      )
      .all(...ids) as Array<ImageRow & { outing_id: number }>,
  );

  const byId = new Map(rows.map((r) => [r.id, r]));
  const memorials = memorialsOfViolence(db, ids);
  return ids.flatMap((id): PublicPlace[] => {
    const r = byId.get(id);
    if (!r) return [];
    const facts: PublicFacts = {
      age_min: r.age_min,
      age_max: r.age_max,
      duration_minutes: r.duration_minutes,
      stroller_ok: r.stroller_ok,
      carrier_needed: r.carrier_needed,
      toilets: r.toilets,
      changing_table: r.changing_table,
      food_onsite: r.food_onsite,
      picnic_ok: r.picnic_ok,
      bbq_ok: r.bbq_ok,
      shade: r.shade,
      indoor: r.indoor,
      opening_hours: r.opening_hours,
      season_mask: r.season_mask,
      weather: weatherList(r.weather),
    };
    return [
      {
        id: r.id,
        slug: r.slug,
        name: r.name,
        summary: r.summary,
        lat: r.lat,
        lon: r.lon,
        municipality: r.municipality,
        district: r.district,
        parking: {
          lat: r.parking_lat,
          lon: r.parking_lon,
          distance_m: r.parking_distance_m,
          note: r.parking_note,
        },
        walk_km: r.walk_km,
        ascent_m: r.ascent_m,
        look_at_only: r.look_at_only === 1,
        memorial: memorials.has(id),
        seasonal: r.seasonal === 1,
        // A view or a rock to climb is not what a memorial is there for.
        tags: memorials.has(id) ? [] : (tags.get(id) ?? []).map((t) => t.key),
        endorsement: r.endorsement,
        drive_minutes_from_eningen: r.drive_minutes,
        cost: { adult_cents: r.cost_adult_cents, child_cents: r.cost_child_cents, note: r.cost_note },
        admission: admissionOf(r),
        facts,
        sources: (sources.get(id) ?? []).map(
          (s): PublicSource => ({
            kind: s.source_kind,
            url: s.url,
            title: s.title,
            licence: s.licence,
            attribution: s.attribution,
          }),
        ),
        osm: (osm.get(id) ?? []).map((o) => o.external_id).sort(),
        photos: (images.get(id) ?? []).flatMap((i) => photo(i, origin) ?? []),
        updated_at: r.updated_at,
        app_url: placeUrl(origin, r.id, r.slug),
      },
    ];
  });
}

const INDOOR = "(SELECT f.indoor FROM outing_facts f WHERE f.outing_id = o.id)";

const tagsOf = (query: PlaceQuery): string[] => [
  ...new Set([...(query.tag ? [query.tag] : []), ...(query.tags ?? [])]),
];

/**
 * The query as the deck readers' filter. `missing` asks for the places that match everything else
 * and have no record of that one fact, instead of those that satisfy it.
 */
function placeFilter(db: Db, query: PlaceQuery, missing?: "indoor" | "drive_minutes"): OutingFilter {
  const where = [VISIBLE];
  const params: Array<number | string> = [];
  if (query.bbox) {
    const [west, south, east, north] = query.bbox;
    if (![west, south, east, north].every(Number.isFinite) || west > east || south > north) {
      throw new PublicInputError("bbox must be west,south,east,north with west <= east and south <= north");
    }
    where.push("o.lon BETWEEN ? AND ? AND o.lat BETWEEN ? AND ?");
    params.push(west, east, south, north);
  }
  // One clause per tag, not the deck's `payoff`, which is any of them: "Spielplatz am Wasser"
  // means both, and a caller told "these have wasser and spielen" must be able to say so.
  for (const tag of tagsOf(query)) {
    where.push("EXISTS (SELECT 1 FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id WHERE ot.outing_id = o.id AND t.key = ?)");
    params.push(tag);
  }
  if (missing === "indoor") where.push(`${INDOOR} IS NULL`);
  else if (query.indoor) where.push(`${INDOOR} = 1`);
  if (missing === "drive_minutes") where.push("o.drive_minutes IS NULL");

  const memorials = query.memorials ? null : memorialsOfViolence(db);
  const visible = (
    db.prepare(`SELECT o.id FROM outing o WHERE ${where.join(" AND ")}`).all(...params) as Array<{ id: number }>
  ).map((r) => r.id).filter((id) => {
    const memorial = memorials?.get(id);
    return memorial === undefined || asksFor(query.q ?? "", memorial);
  });
  return {
    includeLookAtOnly: true,
    includeSnoozed: true,
    ids: visible,
    ...(query.q ? { q: query.q } : {}),
    ...(query.town ? { town: query.town } : {}),
    ...(query.maxDriveMinutes !== undefined && missing !== "drive_minutes"
      ? { maxDriveMinutes: query.maxDriveMinutes }
      : {}),
  };
}

const countPlaces = (db: Db, query: PlaceQuery, missing?: "indoor" | "drive_minutes"): number =>
  countOutings(db, PUBLIC_VIEWER, placeFilter(db, query, missing));

/**
 * Places, the deck's order: search rank first when there is a `q`, then drive time.
 *
 * The search itself — name, municipality, tag words, summary — and the `town` match are
 * `listOutings`'s, asked for nobody (`PUBLIC_VIEWER`) and with `look_at_only` places included.
 * It is handed the visible ids (and the filters it does not have: `bbox`, all of several tags,
 * `indoor`) as an `ids`
 * restriction, so its own `status = 'published'` and the corpus-discard clause in `VISIBLE` both
 * hold, and the page and the total are counted over the same set.
 */
export function publicPlaces(db: Db, query: PlaceQuery = {}, ctx: PublicContext = {}): Page<PublicPlace> {
  const limit = clampLimit(query.limit);
  const offset = clampOffset(query.offset);

  const filter = placeFilter(db, query);
  // The page and its total through the same `buildWhere`, so the two cannot disagree.
  const page = listOutings(db, PUBLIC_VIEWER, { ...filter, limit, offset }).map((o) => o.id);
  const notRecorded = {
    ...(query.indoor ? { indoor: countPlaces(db, query, "indoor") } : {}),
    ...(query.maxDriveMinutes !== undefined ? { drive_minutes: countPlaces(db, query, "drive_minutes") } : {}),
  };
  const total = countOutings(db, PUBLIC_VIEWER, filter);
  // Left out of a list for a day out, but never in silence.
  const memorials = query.memorials ? 0 : countPlaces(db, { ...query, memorials: true }) - total;
  return {
    total,
    limit,
    offset,
    items: hydratePlaces(db, page, ctx),
    ...(query.q && total > 0 ? { search: howMatched(db, query.q, filter) } : {}),
    ...(Object.keys(notRecorded).length > 0 ? { not_recorded: notRecorded } : {}),
    ...(memorials > 0 ? { memorials_not_listed: memorials } : {}),
  };
}

function howMatched(db: Db, q: string, filter: OutingFilter): { matched: SearchMode; read_as?: Reading[] } {
  const matched = textSearchMode(db, PUBLIC_VIEWER, filter);
  if (matched !== "synonym") return { matched };
  return { matched, read_as: readingsOf(db, PUBLIC_VIEWER, q, matchingIds(db, PUBLIC_VIEWER, filter)) };
}

/** A caller's own words inside a hint: enough to recognise them, never a page of them. */
const quoted = (s: string): string => `"${s.length > 60 ? `${s.slice(0, 60)}…` : s}"`;

/** The words a search would be tried again with, most callers sending a whole sentence. */
const MAX_HINT_WORDS = 6;

/** `höhle 76, regen 3`: what each word finds on its own, for a search that found nothing. */
function perWord(q: string, count: (word: string) => number): string | null {
  const words = queryWords(q).slice(0, MAX_HINT_WORDS);
  if (words.length < 2) return null;
  return `Tried alone: ${words.map((w) => `${quoted(w)} ${count(w)}`).join(", ")}.`;
}

/**
 * Why a place search found nothing and what would find something, for a program that would
 * otherwise report "there is nothing". Asked only when the total is 0.
 */
export function placesHint(db: Db, query: PlaceQuery): string {
  const out: string[] = [];
  const tags = tagsOf(query);
  if (tags.length > 0) {
    const used = publicTags(db).filter((t) => t.places > 0).map((t) => t.key);
    const unused = tags.filter((t) => !used.includes(t));
    if (unused.length > 0) {
      out.push(`No place has the tag ${unused.map(quoted).join(", ")}. Tags in use: ${used.join(", ")}.`);
    }
  }
  if (query.town && countPlaces(db, { town: query.town }) === 0) {
    out.push(
      `We have no place in ${quoted(query.town)}. The data covers about an hour's drive around Eningen unter Achalm.`,
    );
  }
  if (query.q && countPlaces(db, { q: query.q }) === 0) {
    out.push(
      `Nothing matches all of ${quoted(query.q)}. Use one or two nouns.`,
      ...[perWord(query.q, (w) => countPlaces(db, { q: w }))].filter((s) => s !== null),
    );
  }
  const { bbox, town, maxDriveMinutes, indoor, q } = query;
  const given: Array<[string, PlaceQuery]> = [
    ...(q ? [["q", { q }] as [string, PlaceQuery]] : []),
    ...(town ? [["town", { town }] as [string, PlaceQuery]] : []),
    ...(tags.length > 0 ? [["tags", { tags }] as [string, PlaceQuery]] : []),
    ...(bbox ? [["bbox", { bbox }] as [string, PlaceQuery]] : []),
    ...(maxDriveMinutes !== undefined ? [["max_drive_minutes", { maxDriveMinutes }] as [string, PlaceQuery]] : []),
    ...(indoor ? [["indoor", { indoor }] as [string, PlaceQuery]] : []),
  ];
  if (given.length > 1) {
    const without = given
      .map(([name]) => [name, countPlaces(db, Object.assign({}, ...given.filter(([n]) => n !== name).map(([, f]) => f)))] as const)
      .filter(([, n]) => n > 0);
    if (without.length > 0) out.push(`Places when one filter is left out: ${without.map(([name, n]) => `${name} ${n}`).join(", ")}.`);
  }
  return out.join(" ") || "Nothing in the data matches. That does not mean there is no such place.";
}

/** How alike two normalised names are, 0 to 1: the letter pairs they share (Dice). */
function likeness(a: string, b: string): number {
  const pairs = (s: string): string[] => Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2));
  const left = pairs(a);
  const right = pairs(b);
  if (left.length + right.length === 0) return 0;
  const total = left.length + right.length;
  let shared = 0;
  for (const p of left) {
    const at = right.indexOf(p);
    if (at < 0) continue;
    right.splice(at, 1);
    shared++;
  }
  return (2 * shared) / total;
}

/** Below this two names have little more in common than being German. */
const MIN_LIKENESS = 0.5;

/** What `placesNamed` and `eventsNamed` found: everything so named, or else the closest names. */
export type Named<T> = { exact: boolean; total: number; items: T[] };

/**
 * The rows called `name`, or failing that those whose name comes closest: names that contain it
 * ("Bärenhöhle" in "Karls- und Bärenhöhle") before names that are merely spelled alike. Rows of
 * equal rank keep their order.
 */
function byName<R>(rows: R[], nameOf: (r: R) => string, name: string): { exact: boolean; rows: R[] } {
  const wanted = normalizeName(name);
  if (wanted === "") return { exact: false, rows: [] };
  const named = rows.map((row) => ({ row, norm: normalizeName(nameOf(row)) }));
  const exact = named.filter((r) => r.norm === wanted);
  if (exact.length > 0) return { exact: true, rows: exact.map((r) => r.row) };
  return {
    exact: false,
    rows: named
      .map(({ row, norm }) => ({ row, score: likeness(norm, wanted) + (wanted.length >= 3 && norm.includes(wanted) ? 1 : 0) }))
      .filter((r) => r.score >= MIN_LIKENESS)
      .sort((a, b) => b.score - a.score)
      .map((r) => r.row),
  };
}

/** Public places by name, for a caller that has no id or slug. */
export function placesNamed(db: Db, name: string, limit: number, ctx: PublicContext = {}): Named<PublicPlace> {
  const rows = db
    .prepare(`SELECT o.id, o.name FROM outing o WHERE ${VISIBLE} ORDER BY o.drive_minutes IS NULL, o.drive_minutes, o.id`)
    .all() as Array<{ id: number; name: string }>;
  // A name merely spelled alike must not offer a memorial to somebody who asked for a playground.
  const memorials = memorialsOfViolence(db);
  const asked = rows.filter(({ id }) => !memorials.has(id) || asksFor(name, memorials.get(id)!));
  const found = byName(asked, (r) => r.name, name);
  const ids = found.rows.slice(0, limit).map((r) => r.id);
  return { exact: found.exact, total: found.rows.length, items: hydratePlaces(db, ids, ctx) };
}

/** One place by id or slug; null when it does not exist or is not public (the route says 404). */
export function publicPlace(db: Db, idOrSlug: string | number, ctx: PublicContext = {}): PublicPlace | null {
  const isId = typeof idOrSlug === "number" || /^\d+$/.test(idOrSlug);
  const row = db
    .prepare(`SELECT o.id FROM outing o WHERE ${isId ? "o.id = ?" : "o.slug = ?"} AND ${VISIBLE}`)
    .get(isId ? Number(idOrSlug) : idOrSlug) as { id: number } | undefined;
  if (!row) return null;
  return hydratePlaces(db, [row.id], ctx)[0] ?? null;
}

/** A page of the app with an address of its own, for the site map and the home page's links. */
export type Entry = { name: string; town: string | null; url: string };

/**
 * Every place with a page of its own, those that independent sources vouch for most first, then the
 * nearest. The memorials of violence are apart, for they are no suggestion for a day out.
 */
export function placeEntries(db: Db, ctx: PublicContext = {}): { outings: Entry[]; memorials: Entry[] } {
  const origin = trimOrigin(ctx);
  const rows = db
    .prepare(
      `SELECT o.id, o.slug, o.name, o.municipality FROM outing o WHERE ${VISIBLE}
        ORDER BY o.endorsement DESC, o.drive_minutes IS NULL, o.drive_minutes, o.id`,
    )
    .all() as Array<{ id: number; slug: string; name: string; municipality: string | null }>;
  const memorials = memorialsOfViolence(db);
  const entry = (r: (typeof rows)[number]): Entry => ({ name: r.name, town: r.municipality, url: placeUrl(origin, r.id, r.slug) });
  return {
    outings: rows.filter((r) => !memorials.has(r.id)).map(entry),
    memorials: rows.filter((r) => memorials.has(r.id)).map(entry),
  };
}

/** Every coming Termin with a page of its own, soonest first, with the Berlin day it starts or goes on. */
export function eventEntries(db: Db, ctx: PublicContext = {}): Array<Entry & { day: string }> {
  const origin = trimOrigin(ctx);
  return matchingEvents(db, {}, ctx).map((e) => ({
    name: e.title,
    town: e.municipality,
    url: `${origin}/termine/${e.id}`,
    day: e.next_occurrence,
  }));
}

/** The ids among these that are public places, for an event's `outing_id`. */
function visibleOutings(db: Db, ids: number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const rows = db
    .prepare(`SELECT o.id FROM outing o WHERE o.id IN (${marks(ids.length)}) AND ${VISIBLE}`)
    .all(...ids) as Array<{ id: number }>;
  return new Set(rows.map((r) => r.id));
}

/**
 * A Termin's start and end on the Berlin clock, through the two readers the app's cards use, so
 * the open data and the app cannot name different hours. A bare date where no time is known.
 *
 * A start at exactly 00:00 is a date some calendar exported as an instant, not a time anybody
 * should be told to arrive at; its end at 00:00 then closes the day before.
 */
function localStamps(e: EventCard): { starts_local: string; ends_local: string | null } {
  const start = dayOf(e.starts_at);
  const clock = timeLabel(e.starts_at, e.all_day);
  const dated = clock === null || clock === "00:00";
  const starts_local = dated ? start : `${start}T${clock}`;
  if (e.ends_at === null) return { starts_local, ends_local: null };
  const end = dayOf(e.ends_at);
  const endClock = timeLabel(e.ends_at, e.all_day);
  if (endClock === null) return { starts_local, ends_local: end };
  if (dated && endClock === "00:00" && end > start) {
    return { starts_local, ends_local: new Date(Date.parse(`${end}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10) };
  }
  return { starts_local, ends_local: `${end}T${endClock}` };
}

/** Berlin days or minutes, `2026-12-27` or `2026-12-27T15:00`, as `starts_local` has them. */
export type When = {
  start: string;
  /** Null where no end is recorded, or none that can be meant. In the start's own form. */
  end: string | null;
  /** The last day of a Termin whose first day has a time and whose last has none: `end` is null then. */
  lastDay: string | null;
};

/**
 * What a Termin's start and end say once the ends that cannot be meant are gone, by the rules of
 * `effectiveEnd` in time.ts: for a calendar entry or a page that must name an end or none.
 */
export function whenOf(e: Pick<PublicEvent, "starts_local" | "ends_local">): When {
  const { starts_local: start, ends_local: end } = e;
  const day = start.slice(0, 10);
  const none = { start, end: null, lastDay: null };
  if (end === null || end.slice(0, 10) < day) return none;
  const later = end.slice(0, 10) > day;
  if (start.length === 10) return later ? { ...none, end: end.slice(0, 10) } : none;
  if (end.length === 10) return later ? { ...none, lastDay: end } : none;
  if (end > start) return { ...none, end };
  return end === start ? none : { ...none, end: endOnClock(`${start}:00`, `${end.slice(11)}:00`)?.slice(0, 16) ?? null };
}

function toPublicEvent(e: EventCard, places: Set<number>, origin: string): PublicEvent {
  return {
    id: e.id,
    title: e.title,
    summary: e.summary,
    starts_at: e.starts_at,
    ends_at: e.ends_at,
    ...localStamps(e),
    all_day: e.all_day,
    municipality: e.municipality,
    venue_text: e.venue_text,
    organizer: e.organizer,
    host: e.host_id !== null && e.host_name !== null ? { id: e.host_id, name: e.host_name } : null,
    url: e.url,
    lat: e.lat ?? null,
    lon: e.lon ?? null,
    coord_precision: e.coord_precision ?? null,
    price: e.price,
    signup: e.signup,
    // `family` is already the card's two-way reading of `family_ok`; the verdict text is not published.
    family: e.family,
    // A venue that is not itself public would be a link to a 404.
    outing_id: e.outing_id !== null && places.has(e.outing_id) ? e.outing_id : null,
    drive_minutes_from_eningen: e.drive_minutes,
    // A venue's pictures only when the venue itself is public: a rejected place's photograph
    // must not leave the house on a Termin's back.
    photos: e.images
      .filter((i) => i.rights === "free" && (i.subject !== "outing" || (e.outing_id !== null && places.has(e.outing_id))))
      .flatMap((i) => photo(i, origin) ?? []),
    app_url: `${origin}/termine/${e.id}`,
  };
}

/**
 * Termine, as the app's own calendar reads them: `listEvents` with the route's defaults
 * (`/api/events` in `api/app.ts`: within 60 minutes' drive, full events left out), so the
 * family filter, the "not over yet" cut-off and the host and town matches are the app's. Without
 * `from`/`to` the window is `MAX_RANGE_DAYS` ahead rather than the deck's 14 — a dataset, not
 * a weekend plan.
 *
 * `q` and the offset are applied here, over the whole window: a window is a few hundred rows,
 * and filtering after a LIMIT would make the total a lie.
 */
export function publicEvents(db: Db, query: EventQuery = {}, ctx: PublicContext = {}): Page<PublicEvent> {
  const limit = clampLimit(query.limit);
  const offset = clampOffset(query.offset);
  const matched = matchingEvents(db, query, ctx);
  return { total: matched.length, limit, offset, items: publishEvents(db, matched.slice(offset, offset + limit), ctx) };
}

function publishEvents(db: Db, cards: EventCard[], ctx: PublicContext): PublicEvent[] {
  const places = visibleOutings(db, cards.flatMap((e) => (e.outing_id === null ? [] : [e.outing_id])));
  const origin = trimOrigin(ctx);
  return cards.map((e) => toPublicEvent(e, places, origin));
}

/** The cards that contain `q` in one of the fields a reader would look in. */
function eventsWith(cards: EventCard[], q: string): EventCard[] {
  const needle = q.trim().toLocaleLowerCase("de");
  return needle
    ? cards.filter((e) =>
        [e.title, e.summary, e.venue_text, e.organizer, e.municipality, e.host_name].some(
          (s) => s?.toLocaleLowerCase("de").includes(needle),
        ),
      )
    : cards;
}

/**
 * Whether the Termin does not take place as listed. Read as optional, since a card need not carry
 * these fields; one that does must not leave the house as something to drive to.
 */
const calledOff = (e: EventCard & { cancelled?: unknown; postponed?: unknown; withdrawn?: unknown }): boolean =>
  Boolean(e.cancelled) || Boolean(e.postponed) || Boolean(e.withdrawn);

function matchingEvents(db: Db, query: EventQuery, ctx: PublicContext): EventCard[] {
  const range = eventRange(query.from ?? null, query.to ?? null);
  if (typeof range === "string") throw new PublicInputError(range);

  const cards = listEvents(
    db,
    {
      maxDriveMinutes: 60,
      ...(range ?? { withinDays: MAX_RANGE_DAYS }),
      ...(query.host ? { hostId: query.host } : {}),
      ...(query.town ? { town: query.town } : {}),
      limit: Number.MAX_SAFE_INTEGER,
    },
    ctx.now,
  ).filter((e) => !calledOff(e));

  return query.q ? eventsWith(cards, query.q) : cards;
}

/** Today in Eningen, `YYYY-MM-DD`: a caller's own idea of the date is often months old. */
export const publicToday = (ctx: PublicContext = {}): string => localDay(ctx.now ?? new Date());

/**
 * Why an event search found nothing. The one that matters: a town none of our calendars covers.
 * "0 events in Reutlingen" is true of the data and false of Reutlingen.
 */
export function eventsHint(db: Db, query: EventQuery, ctx: PublicContext = {}): string {
  const out: string[] = [];
  const today = publicToday(ctx);
  if (query.to && query.to < today) out.push(`These dates are over: today is ${today}.`);

  const { q, ...rest } = query;
  const hosts = publicHosts(db, ctx);
  if (query.host && !hosts.some((h) => h.id === query.host)) {
    out.push(`There is no organiser with the id ${quoted(query.host)}; take one from the list of hosts.`);
  }
  if (query.town) {
    const town = query.town;
    const covered =
      hosts.some((h) => namesTown(h.name, town)) ||
      townValues(db, "SELECT DISTINCT municipality AS v FROM event WHERE municipality != ''", town).length > 0;
    out.push(
      covered
        ? `None of our calendars lists an event for this search in ${quoted(town)}; there may still be some.`
        : `${quoted(town)} is not among our event sources, so we do not know what is on there. That is not the same as nothing being on.`,
    );
    const { town: _, ...elsewhere } = query;
    out.push(`Events when the town filter is left out: ${matchingEvents(db, elsewhere, ctx).length}.`);
  }
  if (q) {
    const cards = matchingEvents(db, rest, ctx);
    if (cards.length > 0) {
      out.push(
        `Nothing contains ${quoted(q)}. Use one word.`,
        ...[perWord(q, (w) => eventsWith(cards, w).length)].filter((s) => s !== null),
        `Events when q is left out: ${cards.length}.`,
      );
    }
  }
  return out.join(" ") || "None of our calendars lists an event for this search. That does not mean nothing is on.";
}

/** Public Termine by title, soonest first: a course that meets weekly has one row a date. */
export function eventsNamed(db: Db, title: string, limit: number, ctx: PublicContext = {}): Named<PublicEvent> {
  const found = byName(matchingEvents(db, {}, ctx), (e) => e.title, title);
  return { exact: found.exact, total: found.rows.length, items: publishEvents(db, found.rows.slice(0, limit), ctx) };
}

/**
 * One Termin by id; null when the list would not show it either. `getEvent` is the sheet's rule
 * (family-listed, not over), and the sheet shows full and far-away rows on purpose; open data has
 * no field to say "ausgebucht" or "abgesagt", so a full, cancelled, postponed or withdrawn Termin, one beyond the hour or one past the window
 * `publicEvents` reads is left out here too, and the list and the detail answer the same set.
 */
export function publicEvent(db: Db, id: number, ctx: PublicContext = {}): PublicEvent | null {
  const card = getEvent(db, id, ctx.now);
  if (!card || card.full || calledOff(card)) return null;
  if (card.drive_minutes !== null && card.drive_minutes > 60) return null;
  const now = ctx.now ?? new Date();
  if (dayOf(card.starts_at) > localDay(new Date(now.getTime() + MAX_RANGE_DAYS * DAY_MS))) return null;
  const places = visibleOutings(db, card.outing_id === null ? [] : [card.outing_id]);
  return toPublicEvent(card, places, trimOrigin(ctx));
}

/** Every organiser, with its Termine in the same window `publicEvents` reads by default. */
export function publicHosts(db: Db, ctx: PublicContext = {}): PublicHost[] {
  return listHosts(db, { maxDriveMinutes: 60, withinDays: MAX_RANGE_DAYS }, ctx.now).map((h) => ({
    id: h.id,
    name: h.name,
    kind: h.kind,
    events: h.events,
  }));
}

/** Every tag, with how many places a search for it finds. A tag on no public place is still listed. */
export function publicTags(db: Db): PublicTag[] {
  const memorials = [...memorialsOfViolence(db).keys()];
  return db
    .prepare(
      `SELECT t.key, t.label, t.kind,
              (SELECT count(*) FROM outing_tag ot JOIN outing o ON o.id = ot.outing_id
                WHERE ot.tag_id = t.id AND ${VISIBLE}
                  ${memorials.length > 0 ? `AND o.id NOT IN (${marks(memorials.length)})` : ""}) AS places
         FROM tag t ORDER BY t.kind, t.key`,
    )
    .all(...memorials)
    .map((r) => {
      const t = r as PublicTag;
      return { key: t.key, label: t.label, kind: t.kind, places: t.places };
    });
}

export type GeoJsonFeature<P> = {
  type: "Feature";
  id: number;
  geometry: { type: "Point"; coordinates: [number, number] } | null;
  properties: P;
};

export type GeoJsonCollection<P> = { type: "FeatureCollection"; features: Array<GeoJsonFeature<P>> };

/**
 * Places or Termine as a GeoJSON FeatureCollection, `[lon, lat]` points.
 *
 * A place's coordinate is the place, so it becomes the geometry and the rest the properties. A
 * Termin's usually is NOT: `coord_precision = 'municipality'` is the town centre, and a map pin
 * there sends somebody to the Rathaus instead of the Waldfreibad (`core/events.ts`). So a Termin
 * gets a Point only when the precision is `venue`; otherwise its geometry is null, which GeoJSON
 * allows, and every Termin keeps `lat`, `lon` and `coord_precision` among its properties, where
 * they are labelled for what they are.
 */
export function toGeoJson(items: PublicPlace[]): GeoJsonCollection<Omit<PublicPlace, "lat" | "lon">>;
export function toGeoJson(items: PublicEvent[]): GeoJsonCollection<PublicEvent>;
export function toGeoJson(
  items: Array<PublicPlace | PublicEvent>,
): GeoJsonCollection<Omit<PublicPlace, "lat" | "lon"> | PublicEvent> {
  return {
    type: "FeatureCollection",
    features: items.map((item) => {
      if ("coord_precision" in item) {
        const pinned = item.coord_precision === "venue" && item.lat !== null && item.lon !== null;
        return {
          type: "Feature" as const,
          id: item.id,
          geometry: pinned ? { type: "Point" as const, coordinates: [item.lon!, item.lat!] as [number, number] } : null,
          properties: item,
        };
      }
      const { lat, lon, ...properties } = item;
      return {
        type: "Feature" as const,
        id: item.id,
        geometry: { type: "Point" as const, coordinates: [lon, lat] as [number, number] },
        properties,
      };
    }),
  };
}
