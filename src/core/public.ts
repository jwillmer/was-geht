import type { Db } from "../db/index.ts";
import { dayOf, eventRange, getEvent, listEvents, listHosts, MAX_RANGE_DAYS, type EventCard } from "./events.ts";
import { localDay } from "./time.ts";
import { countOutings, listOutings } from "./outings.ts";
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
  q?: string;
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

export type Page<T> = { total: number; limit: number; offset: number; items: T[] };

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
        seasonal: r.seasonal === 1,
        tags: (tags.get(id) ?? []).map((t) => t.key),
        endorsement: r.endorsement,
        drive_minutes_from_eningen: r.drive_minutes,
        cost: { adult_cents: r.cost_adult_cents, child_cents: r.cost_child_cents, note: r.cost_note },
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
        app_url: `${origin}/#/ort/${r.id}`,
      },
    ];
  });
}

/**
 * Places, the deck's order: search rank first when there is a `q`, then drive time.
 *
 * The search itself — name, municipality, tag words, summary — and the `town` match are
 * `listOutings`'s, asked for nobody (`PUBLIC_VIEWER`) and with `look_at_only` places included.
 * It is handed the visible ids (and the `bbox`, which it has no filter for) as an `ids`
 * restriction, so its own `status = 'published'` and the corpus-discard clause in `VISIBLE` both
 * hold, and the page and the total are counted over the same set.
 */
export function publicPlaces(db: Db, query: PlaceQuery = {}, ctx: PublicContext = {}): Page<PublicPlace> {
  const limit = clampLimit(query.limit);
  const offset = clampOffset(query.offset);

  const where = [VISIBLE];
  const params: number[] = [];
  if (query.bbox) {
    const [west, south, east, north] = query.bbox;
    if (![west, south, east, north].every(Number.isFinite) || west > east || south > north) {
      throw new PublicInputError("bbox must be west,south,east,north with west <= east and south <= north");
    }
    where.push("o.lon BETWEEN ? AND ? AND o.lat BETWEEN ? AND ?");
    params.push(west, east, south, north);
  }
  const visible = (
    db.prepare(`SELECT o.id FROM outing o WHERE ${where.join(" AND ")}`).all(...params) as Array<{ id: number }>
  ).map((r) => r.id);

  const filter = {
    includeLookAtOnly: true,
    includeSnoozed: true,
    ids: visible,
    ...(query.q ? { q: query.q } : {}),
    ...(query.town ? { town: query.town } : {}),
    ...(query.tag ? { payoff: [query.tag] } : {}),
  };
  // The page and its total through the same `buildWhere`, so the two cannot disagree.
  const page = listOutings(db, PUBLIC_VIEWER, { ...filter, limit, offset }).map((o) => o.id);
  return { total: countOutings(db, PUBLIC_VIEWER, filter), limit, offset, items: hydratePlaces(db, page, ctx) };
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

/** The ids among these that are public places, for an event's `outing_id`. */
function visibleOutings(db: Db, ids: number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const rows = db
    .prepare(`SELECT o.id FROM outing o WHERE o.id IN (${marks(ids.length)}) AND ${VISIBLE}`)
    .all(...ids) as Array<{ id: number }>;
  return new Set(rows.map((r) => r.id));
}

function toPublicEvent(e: EventCard, places: Set<number>, origin: string): PublicEvent {
  return {
    id: e.id,
    title: e.title,
    summary: e.summary,
    starts_at: e.starts_at,
    ends_at: e.ends_at,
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
    // A venue's pictures only when the venue itself is public: a rejected place's photograph
    // must not leave the house on a Termin's back.
    photos: e.images
      .filter((i) => i.rights === "free" && (i.subject !== "outing" || (e.outing_id !== null && places.has(e.outing_id))))
      .flatMap((i) => photo(i, origin) ?? []),
  };
}

/**
 * Termine, as the app's own calendar reads them: `listEvents` with the route's defaults
 * (`/api/events` in `api/server.ts`: within 60 minutes' drive, full events left out), so the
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
  );

  const needle = query.q?.trim().toLocaleLowerCase("de");
  const matched = needle
    ? cards.filter((e) =>
        [e.title, e.summary, e.venue_text, e.organizer, e.municipality, e.host_name].some(
          (s) => s?.toLocaleLowerCase("de").includes(needle),
        ),
      )
    : cards;

  const page = matched.slice(offset, offset + limit);
  const places = visibleOutings(db, page.flatMap((e) => (e.outing_id === null ? [] : [e.outing_id])));
  const origin = trimOrigin(ctx);
  return { total: matched.length, limit, offset, items: page.map((e) => toPublicEvent(e, places, origin)) };
}

/**
 * One Termin by id; null when the list would not show it either. `getEvent` is the sheet's rule
 * (family-listed, not over), and the sheet shows full and far-away rows on purpose; open data has
 * no field to say "ausgebucht" or "abgesagt", so a full, cancelled, postponed or withdrawn Termin, one beyond the hour or one past the window
 * `publicEvents` reads is left out here too, and the list and the detail answer the same set.
 */
export function publicEvent(db: Db, id: number, ctx: PublicContext = {}): PublicEvent | null {
  const card = getEvent(db, id, ctx.now);
  if (!card || card.full || card.cancelled || card.postponed || card.withdrawn) return null;
  if (card.drive_minutes !== null && card.drive_minutes > 60) return null;
  const now = ctx.now ?? new Date();
  if (dayOf(card.starts_at) > localDay(new Date(now.getTime() + MAX_RANGE_DAYS * 86_400_000))) return null;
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

/** Every tag, with how many public places carry it. A tag on no public place is still listed. */
export function publicTags(db: Db): PublicTag[] {
  return db
    .prepare(
      `SELECT t.key, t.label, t.kind,
              (SELECT count(*) FROM outing_tag ot JOIN outing o ON o.id = ot.outing_id
                WHERE ot.tag_id = t.id AND ${VISIBLE}) AS places
         FROM tag t ORDER BY t.kind, t.key`,
    )
    .all()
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
