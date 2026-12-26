/**
 * The shapes the open data leaves the house in: the public API, the GeoJSON dumps and the
 * public MCP all hand out exactly these, and nothing else.
 *
 * AN ALLOW-LIST, NOT A VIEW. Every field below was chosen; nothing reaches a stranger because a
 * column happened to exist on the row. `core/public.ts` builds each object field by field, and
 * `public.test.ts` holds the key sets equal to `PUBLIC_KEYS_*`, so adding a column to `outing`
 * cannot widen what is published. What is deliberately absent — household tables, unverified
 * pictures and their credits, `local_path`, `field_layers`, `discovery`, `status`, the raw
 * `family_verdict`, caches — is listed in the design's "Never" list and stays absent.
 */

import type { Admission } from "./admission.ts";

/** Everything published is ODbL: the OSM-derived corpus forces it, and one licence is simpler. */
export type PublicLicence = {
  id: string;
  url: string;
  attribution: string;
};

export const LICENCE: PublicLicence = {
  id: "ODbL-1.0",
  url: "https://opendatacommons.org/licenses/odbl/1-0/",
  attribution: "© OpenStreetMap-Mitwirkende, was-geht",
};

/**
 * One freely licensed picture, with the credit that must travel with it. Only `rights = 'free'`
 * rows ever become one; an unverified picture leaves no url, author or source behind.
 */
export type PublicPhoto = {
  /** Our own rendition under `/media/` when it is stored, else the source's URL. */
  url: string;
  author: string | null;
  licence: string | null;
  attribution: string | null;
  /** The file's own page, where its licence can be checked. */
  source_url: string | null;
};

/** Said wherever a place with `memorial` is given out, because its name alone may not say it. */
export const MEMORIAL_NOTE = "This is a memorial site that remembers acts of violence, not an outing with small children. It is listed so that what happened there is not forgotten.";

/** Where something we say about a place came from. */
export type PublicSource = {
  kind: string;
  url: string | null;
  title: string | null;
  licence: string | null;
  attribution: string | null;
};

export type PublicPlace = {
  id: number;
  slug: string;
  name: string;
  summary: string | null;
  lat: number;
  lon: number;
  municipality: string | null;
  district: string | null;
  /** Navigation targets the car park, not the spot. All null when none is recorded. */
  parking: { lat: number | null; lon: number | null; distance_m: number | null; note: string | null };
  walk_km: number | null;
  ascent_m: number | null;
  /** True: nothing is recorded there for a child to DO; it is a place to look at. */
  look_at_only: boolean;
  /**
   * True: a site that remembers violence, a killing centre or a war memorial. Not an outing with
   * small children; a list names one only to somebody who searches for it or for places of remembrance,
   * and otherwise says that there is one (`memorials_not_listed`).
   */
  memorial: boolean;
  /** True: recorded as open for part of the year. False only means that nothing is recorded. */
  seasonal: boolean;
  /** Tag keys; `/tags` maps them to labels. */
  tags: string[];
  /** 0 to 10: how strongly independent sources vouch for the place. Not a visitor rating. */
  endorsement: number;
  drive_minutes_from_eningen: number | null;
  /**
   * Admission as the corpus records it. 0 is free. NULL is unknown, never free: most places have
   * no record, a show cave with a ticket desk among them. `note` is what is known without an
   * amount ("kostenpflichtig, Betrag unbekannt").
   */
  cost: { adult_cents: number | null; child_cents: number | null; note: string | null };
  /**
   * How far `cost` may be read, `core/admission.ts`. Only `free` and `price` are records about
   * this place. `open_ground`, `usually_charged` and `unknown` mean nothing is recorded, and say
   * whether its KIND is one without a till, one that often has a till, or neither.
   */
  admission: Admission;
  /** The corpus's facts only, never a household's own answers. NULL is "nobody knows". */
  facts: PublicFacts;
  sources: PublicSource[];
  /** OSM element ids behind the place: `node/240094529`, `way/28619867`. */
  osm: string[];
  photos: PublicPhoto[];
  updated_at: string;
  /** The place in the app: `/ort/<slug>`, a path the server and a link preview can see. */
  app_url: string;
};

/** `outing_facts` minus the cost columns (those are `cost`), values as stored. */
export type PublicFacts = {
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
  /** OSM `opening_hours` syntax. */
  opening_hours: string | null;
  /** 12-bit month mask, January the lowest bit. */
  season_mask: number | null;
  /** `["sun","rain_ok","hot_ok"]`. */
  weather: string[] | null;
};

export type PublicEvent = {
  id: number;
  title: string;
  summary: string | null;
  /** As the source wrote it: a bare date, a UTC or offset stamp, or a Berlin time without zone. */
  starts_at: string;
  ends_at: string | null;
  /**
   * The same two on the clock in Europe/Berlin, as the app shows them: `2026-12-27T15:00`, or a
   * bare `2026-12-27` where no time is known.
   */
  starts_local: string;
  ends_local: string | null;
  all_day: boolean;
  municipality: string;
  /** The source's own words for the venue. Never geocoded. */
  venue_text: string | null;
  organizer: string | null;
  host: { id: string; name: string } | null;
  url: string | null;
  /** The MUNICIPALITY's coordinate unless `coord_precision` says `venue`. */
  lat: number | null;
  lon: number | null;
  coord_precision: string | null;
  price: string | null;
  signup: string | null;
  /** `accepted`: the source names children or a fitting age. `open`: for everyone by its kind. */
  family: "accepted" | "open";
  /** The published place it happens at, or null. */
  outing_id: number | null;
  /** To the municipality's centre unless `coord_precision` says `venue`. */
  drive_minutes_from_eningen: number | null;
  photos: PublicPhoto[];
  /** The Termin in the app. */
  app_url: string;
};

export type PublicHost = { id: string; name: string; kind: string; events: number };

export type PublicTag = { key: string; label: string; kind: string; places: number };

export const PUBLIC_KEYS_PLACE = [
  "id", "slug", "name", "summary", "lat", "lon", "municipality", "district", "parking",
  "walk_km", "ascent_m", "look_at_only", "memorial", "seasonal", "tags", "endorsement",
  "drive_minutes_from_eningen", "cost", "admission", "facts", "sources", "osm", "photos", "updated_at",
  "app_url",
] as const satisfies ReadonlyArray<keyof PublicPlace>;

export const PUBLIC_KEYS_EVENT = [
  "id", "title", "summary", "starts_at", "ends_at", "starts_local", "ends_local", "all_day", "municipality", "venue_text",
  "organizer", "host", "url", "lat", "lon", "coord_precision", "price", "signup", "family",
  "outing_id", "drive_minutes_from_eningen", "photos", "app_url",
] as const satisfies ReadonlyArray<keyof PublicEvent>;

// The arrays above must name EVERY field of their type, not merely valid ones: a field added to
// the type without its key fails to compile here.
type Missing<T, K extends ReadonlyArray<keyof T>> = Exclude<keyof T, K[number]>;
const allPlaceKeys: [Missing<PublicPlace, typeof PUBLIC_KEYS_PLACE>] extends [never] ? true : never = true;
const allEventKeys: [Missing<PublicEvent, typeof PUBLIC_KEYS_EVENT>] extends [never] ? true : never = true;
void allPlaceKeys;
void allEventKeys;
