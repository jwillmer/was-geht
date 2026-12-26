import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { closeSync, createReadStream, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import {
  MAX_PUBLIC_LIMIT,
  PublicInputError,
  eventsHint,
  placesHint,
  publicEvent,
  publicEvents,
  publicHosts,
  publicPlace,
  publicPlaces,
  publicTags,
  toGeoJson,
  type EventQuery,
  type Page,
  type PlaceQuery,
} from "../core/public.ts";
import { ADMISSIONS } from "../core/admission.ts";
import { etagMatches, GZIP_FLOOR_BYTES } from "./http.ts";
import { LICENCE, MEMORIAL_NOTE, PUBLIC_KEYS_EVENT, PUBLIC_KEYS_PLACE, type PublicPlace } from "../core/public-types.ts";

/**
 * The open HTTP API, `/api/public/v1/*`: the corpus as a stranger may read it.
 *
 * It sits ABOVE the sign-in gate, like `/healthz`, and is open on purpose: no session, no
 * token, no rate limit. Three things follow from that and are held here rather than left to the
 * caller:
 *
 *   - NOTHING HERE KNOWS WHO IS ASKING. Cookies and `Authorization` are never read, so a signed-in
 *     phone and curl get the same bytes; there is no household to leak because there is no viewer.
 *   - READ ONLY. GET and HEAD, nothing else (405), and the server hands in a read-only connection,
 *     so even a bug in a builder cannot write.
 *   - ONE SOURCE. Every body comes from `core/public.ts`, which owns the allow-list of what leaves
 *     the house. This file parses queries and writes responses; it never queries a table.
 *
 * Every response carries the licence twice: in headers (`Link`, `X-License`, `X-Attribution`) for
 * a client that only stores the payload, and in the JSON envelope `{licence, data}`. GeoJSON is
 * the exception to the envelope — a FeatureCollection must stay one for map tools to read it — so
 * the licence travels there as foreign members.
 */

export const PUBLIC_API_PREFIX = "/api/public/";
const BASE = "/api/public/v1";

export type PublicApiContext = {
  /** A read-only connection: `openReadOnlyDb`. */
  db: Db;
  /** The app's public origin, `https://was-geht.example`; links and the licence page hang off it. */
  origin: string;
  /** Where `writeDumps` leaves the gzipped GeoJSON and its `manifest.json`. */
  dumpsDir: string;
  now?: Date;
};

/**
 * The database, opened so that nothing through this handle can write.
 *
 * The two read PRAGMAs `openDb` sets, for the same reasons (`db/index.ts`): with the rollback
 * journal a reader that meets a writer's lock fails at once without a busy timeout, and the
 * default 2 MiB page cache re-reads `outing` through the bind mount on every request.
 */
export function openReadOnlyDb(path: string): Db {
  const db = new DatabaseSync(path, { readOnly: true });
  installSeal(db);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA cache_size = -65536");
  return db;
}

const ALLOW = "GET, HEAD, OPTIONS";

function baseHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "Link, X-License, X-Attribution, ETag, Content-Disposition",
    "cache-control": "public, max-age=300",
    link: `<${origin}/daten>; rel="license"`,
    "x-license": LICENCE.id,
    // Header values go out as Latin-1; "©" (U+00A9) is inside it, so the text survives as is.
    // Header values must be plain ASCII; the full text with © is in the body's `licence`.
    "x-attribution": LICENCE.attribution.replace("©", "(c)"),
  };
}

function send(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  status: number,
  body: unknown,
  contentType = "application/json; charset=utf-8",
  extra: Record<string, string> = {},
): void {
  // A Buffer, not a string: Node writes the head and a first STRING chunk out together in the
  // chunk's encoding, which would send the "©" in X-Attribution as UTF-8 here and as Latin-1 on
  // every bodiless response. As a Buffer the head always goes out Latin-1.
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  // Weak, because the packed and the plain copy carry the same one.
  const etag = status === 200 ? `W/"${createHash("sha256").update(bytes).digest("base64url")}"` : null;
  const headers = {
    ...baseHeaders(origin),
    // A failure on our side is transient; a shared cache must not keep it for five minutes.
    ...(status >= 500 ? { "cache-control": "no-store" } : {}),
    vary: "Accept-Encoding",
    ...(etag === null ? {} : { etag }),
    ...extra,
  };
  if (etag !== null && etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const packed = bytes.length >= GZIP_FLOOR_BYTES && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  const sent = packed ? gzipSync(bytes) : bytes;
  res.writeHead(status, {
    ...headers,
    "content-type": contentType,
    "content-length": String(sent.length),
    ...(packed ? { "content-encoding": "gzip" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : sent);
}

/**
 * What an answer says about the question, beside the data: parameters this API does not have, and
 * why a list came back empty. Only there when there is something to say.
 */
type Remarks = { ignored?: string[]; hint?: string; note?: string };

/** The remark an answer with a memorial of violence carries, for a reader that skips the field. */
const memorialNote = (places: PublicPlace[]): Remarks => {
  const names = places.filter((p) => p.memorial).map((p) => p.name);
  return names.length > 0 ? { note: `${names.join(", ")}: ${MEMORIAL_NOTE}` } : {};
};

const envelope = (data: unknown, remarks: Remarks = {}) => ({ licence: LICENCE, ...remarks, data });
const problem = (message: string) => ({ licence: LICENCE, error: message });

/**
 * A whole number or nothing; text is the caller's mistake, not a silent default. A number out of
 * range is clamped by the builders (`limit` to 1..MAX_PUBLIC_LIMIT), as the OpenAPI text says.
 * More than nine digits is refused: SQLite cannot bind 1e20 as an OFFSET.
 */
function integer(q: URLSearchParams, name: string): number | undefined {
  const raw = q.get(name);
  if (raw === null || raw === "") return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw new PublicInputError(`${name} must be a whole number below 1000000000`);
  return Number(raw);
}

function text(q: URLSearchParams, name: string): string | undefined {
  const raw = q.get(name)?.trim();
  return raw ? raw : undefined;
}

function bbox(q: URLSearchParams): PlaceQuery["bbox"] {
  const raw = q.get("bbox");
  if (raw === null || raw === "") return undefined;
  const parts = raw.split(",").map((s) => (s.trim() === "" ? NaN : Number(s)));
  if (parts.length !== 4 || !parts.every(Number.isFinite)) {
    throw new PublicInputError("bbox must be four numbers: west,south,east,north");
  }
  return parts as [number, number, number, number];
}

/** `true` or nothing. `false` is refused: the data cannot tell "outdoors" from "nobody looked". */
function indoor(q: URLSearchParams): true | undefined {
  const raw = text(q, "indoor");
  if (raw === undefined) return undefined;
  if (raw === "true" || raw === "1") return true;
  throw new PublicInputError("indoor can only be true (places recorded as indoors); leave it out for all places");
}

const PAGE_PARAMS = ["limit", "offset", "format"];
const PLACE_PARAMS = ["bbox", "town", "tag", "max_drive_minutes", "indoor", "q", ...PAGE_PARAMS];
const EVENT_PARAMS = ["from", "to", "town", "host", "q", ...PAGE_PARAMS];

/**
 * The parameter names this route does not have. They are answered rather than refused, because
 * callers append their own; but an answer that kept quiet about `max_drive=30` would be read as
 * filtered by it.
 */
function ignoredParams(sub: string, q: URLSearchParams): string[] {
  const known = sub === "/places" ? PLACE_PARAMS : sub === "/events" ? EVENT_PARAMS : [];
  return [...new Set(q.keys())].filter((k) => !known.includes(k)).slice(0, 20).map((k) => k.slice(0, 60));
}

function geojsonWanted(q: URLSearchParams): boolean {
  const format = q.get("format");
  if (format === null || format === "" || format === "json") return false;
  if (format === "geojson") return true;
  throw new PublicInputError("format must be json or geojson");
}

function pageOf(q: URLSearchParams): { limit?: number; offset?: number } {
  const limit = integer(q, "limit");
  const offset = integer(q, "offset");
  return { ...(limit !== undefined ? { limit } : {}), ...(offset !== undefined ? { offset } : {}) };
}

/** A FeatureCollection with the licence and the page as foreign members, as RFC 7946 §6.1 allows. */
function sendGeoJson(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  page: Page<unknown>,
  collection: { type: "FeatureCollection"; features: unknown[] },
  remarks: Remarks,
): void {
  send(
    req,
    res,
    origin,
    200,
    {
      type: collection.type,
      license: LICENCE.id,
      license_url: LICENCE.url,
      attribution: LICENCE.attribution,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      ...(page.not_recorded ? { not_recorded: page.not_recorded } : {}),
      ...(page.search ? { search: page.search } : {}),
      ...(page.memorials_not_listed ? { memorials_not_listed: page.memorials_not_listed } : {}),
      ...remarks,
      features: collection.features,
    },
    "application/geo+json; charset=utf-8",
  );
}

// ── Dumps ────────────────────────────────────────────────────────────────────────────────────

const DUMP_NAME = /^(places|events)-\d{4}-\d{2}-\d{2}\.geojson\.gz$/;

type DumpFile = { name: string; kind: string; date: string; bytes: number; sha256: string; features: number };
type Manifest = {
  generated_at: string;
  licence: unknown;
  files: DumpFile[];
  latest: { places?: string; events?: string };
};

/** The manifest `writeDumps` leaves, or null when there is none yet or it cannot be read. */
function readManifest(dir: string): Manifest | null {
  try {
    const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
    return m && Array.isArray(m.files) && m.latest && typeof m.latest === "object" ? m : null;
  } catch {
    return null;
  }
}

function serveDump(req: IncomingMessage, res: ServerResponse, ctx: PublicApiContext, kind: "places" | "events"): void {
  const manifest = readManifest(ctx.dumpsDir);
  const name = manifest?.latest[kind];
  // The name is read from a file and joined to a path: anything but the one shape writeDumps
  // produces is refused, so a manifest cannot point outside the directory.
  const entry =
    typeof name === "string" && DUMP_NAME.test(name) && name.startsWith(`${kind}-`)
      ? manifest!.files.find((f) => f !== null && typeof f === "object" && f.name === name && f.kind === kind)
      : undefined;
  if (!entry || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
    send(req, res, ctx.origin, 404, problem(`no ${kind} dump has been written yet`));
    return;
  }
  const path = join(ctx.dumpsDir, entry.name);
  // One descriptor for the length and the bytes, so a file replaced in between cannot pair the
  // old length with the new content.
  let fd: number;
  let size: number;
  try {
    fd = openSync(path, "r");
    size = fstatSync(fd).size;
  } catch {
    send(req, res, ctx.origin, 404, problem(`the ${kind} dump named in the manifest is missing`));
    return;
  }

  const etag = `"${entry.sha256}"`;
  const headers = {
    ...baseHeaders(ctx.origin),
    etag,
    "content-type": "application/gzip",
    "content-disposition": `attachment; filename="${entry.name}"`,
  };
  if (etagMatches(req.headers["if-none-match"], etag)) {
    closeSync(fd);
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, "content-length": String(size) });
  if (req.method === "HEAD") {
    closeSync(fd);
    res.end();
    return;
  }
  pipeline(createReadStream(path, { fd }), res).catch((err: unknown) => {
    // The headers are gone; all that is left is to stop. A client that hung up is not an error.
    if ((err as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error(`public api: streaming ${path} failed: ${String(err)}`);
    }
    res.destroy();
  });
}

// ── Index and OpenAPI ───────────────────────────────────────────────────────────────────────

const ROUTES: Array<{ path: string; summary: string }> = [
  { path: "/api/public/v1", summary: "This index." },
  { path: "/api/public/v1/openapi.json", summary: "OpenAPI 3.1 description of every route." },
  { path: "/api/public/v1/licence", summary: "The licence everything here is published under." },
  { path: "/api/public/v1/places", summary: "Places: bbox, town, tag, max_drive_minutes, indoor, q, limit, offset, format=geojson." },
  { path: "/api/public/v1/places/{idOrSlug}", summary: "One place by id or slug." },
  { path: "/api/public/v1/events", summary: "Termine: from, to, town, host, q, limit, offset, format=geojson." },
  { path: "/api/public/v1/events/{id}", summary: "One Termin by id." },
  { path: "/api/public/v1/hosts", summary: "Organisers, with their Termine in the default window." },
  { path: "/api/public/v1/tags", summary: "Tags, with how many places carry them." },
  { path: "/api/public/v1/dumps", summary: "The manifest of the daily GeoJSON dumps." },
  { path: "/api/public/v1/dumps/places-latest.geojson.gz", summary: "The newest places dump, gzipped GeoJSON." },
  { path: "/api/public/v1/dumps/events-latest.geojson.gz", summary: "The newest Termine dump, gzipped GeoJSON." },
];

const str = { type: "string" } as const;
const nullable = (t: string) => ({ type: [t, "null"] });
const photo = {
  type: "object",
  required: ["url", "author", "licence", "attribution", "source_url"],
  properties: {
    url: str,
    author: nullable("string"),
    licence: nullable("string"),
    attribution: nullable("string"),
    source_url: nullable("string"),
  },
};

/**
 * The schemas, one property per published key. `public-api.test.ts` holds the property names
 * equal to `PUBLIC_KEYS_PLACE` / `PUBLIC_KEYS_EVENT`, so the description cannot drift from what
 * the builders hand out.
 */
const PLACE_PROPS: Record<(typeof PUBLIC_KEYS_PLACE)[number], unknown> = {
  id: { type: "integer" },
  slug: str,
  name: str,
  summary: nullable("string"),
  lat: { type: "number" },
  lon: { type: "number" },
  municipality: nullable("string"),
  district: nullable("string"),
  parking: {
    type: "object",
    description: "Navigation targets the car park, not the spot. All null when none is recorded.",
    properties: {
      lat: nullable("number"),
      lon: nullable("number"),
      distance_m: nullable("number"),
      note: nullable("string"),
    },
  },
  walk_km: nullable("number"),
  ascent_m: nullable("number"),
  look_at_only: { type: "boolean", description: "true: nothing recorded there for a child to do; a place to look at." },
  memorial: {
    type: "boolean",
    description: `true: ${MEMORIAL_NOTE} Lists hold one only when q names it or asks for places of remembrance (Gedenkstätte), and count the others in memorials_not_listed; the downloads hold all.`,
  },
  seasonal: { type: "boolean", description: "false means nothing is recorded, not that it is open all year." },
  tags: { type: "array", items: str, description: "Tag keys; /tags maps them to labels." },
  endorsement: {
    type: "integer",
    minimum: 0,
    maximum: 10,
    description: "How strongly independent sources vouch for the place. Not a visitor rating.",
  },
  drive_minutes_from_eningen: { ...nullable("integer"), description: "By car from Eningen unter Achalm." },
  cost: {
    type: "object",
    description: "Admission as recorded. 0 is free; null is unknown, not free. note is what is known without an amount.",
    properties: { adult_cents: nullable("integer"), child_cents: nullable("integer"), note: nullable("string") },
  },
  admission: {
    type: "string",
    enum: ADMISSIONS,
    description:
      "How to read cost. free and price: recorded for this place. The other three: nothing is recorded, so never call the place free. " +
      "open_ground: a kind of place without a till (playground, trail, ruin). usually_charged: a kind that often charges " +
      "(pool, museum, zoo, show cave). unknown: we cannot tell.",
  },
  facts: {
    type: "object",
    description: "The corpus's facts. null means nobody knows, never no. Flags: 0 no, 1 yes; shade 2 is yes too.",
    properties: {
      age_min: nullable("integer"),
      age_max: nullable("integer"),
      duration_minutes: nullable("integer"),
      stroller_ok: nullable("integer"),
      carrier_needed: nullable("integer"),
      toilets: nullable("integer"),
      changing_table: nullable("integer"),
      food_onsite: nullable("integer"),
      picnic_ok: nullable("integer"),
      bbq_ok: nullable("integer"),
      shade: nullable("integer"),
      indoor: nullable("integer"),
      opening_hours: { ...nullable("string"), description: "OSM opening_hours syntax." },
      season_mask: { ...nullable("integer"), description: "12-bit month mask, January the lowest bit." },
      weather: { type: ["array", "null"], items: str },
    },
  },
  sources: {
    type: "array",
    items: {
      type: "object",
      properties: {
        kind: str,
        url: nullable("string"),
        title: nullable("string"),
        licence: nullable("string"),
        attribution: nullable("string"),
      },
    },
  },
  osm: { type: "array", items: str, description: "OSM element ids: node/240094529, way/28619867." },
  photos: { type: "array", items: { $ref: "#/components/schemas/PublicPhoto" } },
  updated_at: { type: "string", format: "date-time" },
  app_url: { type: "string", format: "uri", description: "The place in the app." },
};

const EVENT_PROPS: Record<(typeof PUBLIC_KEYS_EVENT)[number], unknown> = {
  id: { type: "integer" },
  title: str,
  summary: nullable("string"),
  starts_at: {
    type: "string",
    description: "As the source wrote it: a date, a UTC or offset stamp, or a Berlin time without a zone. To show a time, use starts_local.",
  },
  ends_at: { ...nullable("string"), description: "As the source wrote it; see starts_at." },
  starts_local: {
    type: "string",
    description: "On the clock in Europe/Berlin: 2026-12-27T15:00, or 2026-12-27 where no time is known.",
  },
  ends_local: { ...nullable("string"), description: "Like starts_local. null: no end is stated." },
  all_day: { type: "boolean" },
  municipality: str,
  venue_text: { ...nullable("string"), description: "The source's own words for the venue. Never geocoded." },
  organizer: nullable("string"),
  host: {
    type: ["object", "null"],
    properties: { id: str, name: str },
  },
  url: nullable("string"),
  lat: { ...nullable("number"), description: "The municipality's coordinate unless coord_precision is venue." },
  lon: nullable("number"),
  coord_precision: nullable("string"),
  price: nullable("string"),
  signup: nullable("string"),
  family: {
    type: "string",
    enum: ["accepted", "open"],
    description: "accepted: the source names children or a fitting age. open: for everyone by its kind.",
  },
  outing_id: { ...nullable("integer"), description: "The published place it happens at." },
  drive_minutes_from_eningen: {
    ...nullable("integer"),
    description: "By car from Eningen unter Achalm, to the municipality's centre unless coord_precision is venue.",
  },
  photos: { type: "array", items: { $ref: "#/components/schemas/PublicPhoto" } },
  app_url: { type: "string", format: "uri", description: "The Termin in the app." },
};

const qp = (name: string, description: string, schema: unknown = str) => ({ name, in: "query", description, schema });
const pageParams = [
  qp("limit", `Page size, 1 to ${MAX_PUBLIC_LIMIT}; larger values are clamped.`, { type: "integer", minimum: 1, maximum: MAX_PUBLIC_LIMIT }),
  qp("offset", "Items to skip.", { type: "integer", minimum: 0 }),
  qp("format", "geojson for a GeoJSON FeatureCollection instead of the JSON envelope.", {
    type: "string",
    enum: ["json", "geojson"],
  }),
];
const enveloped = (data: unknown) => ({
  description: "OK",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["licence", "data"],
        properties: {
          licence: { $ref: "#/components/schemas/Licence" },
          ignored: {
            type: "array",
            items: str,
            description: "Query parameters this route does not have. The answer is NOT filtered by them.",
          },
          note: { type: "string", description: "What must be said about a place in this answer: that it is a memorial site." },
          hint: { type: "string", description: "Only on an empty list: why nothing matched and what to try." },
          data,
        },
      },
    },
  },
});
const pageOfRef = (ref: string) => ({
  type: "object",
  properties: {
    total: { type: "integer" },
    limit: { type: "integer" },
    offset: { type: "integer" },
    ...(ref.endsWith("PublicPlace")
      ? {
          not_recorded: {
            type: "object",
            description:
              "With indoor or max_drive_minutes: how many places match everything else but have no record of it. They are not in items.",
            properties: { indoor: { type: "integer" }, drive_minutes: { type: "integer" } },
          },
          memorials_not_listed: {
            type: "integer",
            description: "Memorials of violence that match as well and are not in items. Ask with q=Gedenkstätte to see them.",
          },
          search: {
            type: "object",
            description:
              "With q: how the weakest item matched. name: name or town; text: tags or summary; synonym: an everyday German word stood for something else, and read_as says what.",
            properties: {
              matched: { type: "string", enum: ["name", "text", "synonym"] },
              read_as: {
                type: "array",
                items: { type: "object", properties: { word: str, as: str } },
              },
            },
          },
        }
      : {}),
    items: { type: "array", items: { $ref: ref } },
  },
});
const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});
const listResponses = (ref: string) => ({
  "200": {
    ...enveloped(pageOfRef(ref)),
    content: {
      ...enveloped(pageOfRef(ref)).content,
      "application/geo+json": { schema: { type: "object", description: "GeoJSON FeatureCollection (format=geojson)." } },
    },
  },
  "400": errorResponse("A query parameter is malformed."),
});

export function openApi(origin: string): unknown {
  return {
    openapi: "3.1.0",
    info: {
      title: "was-geht open data",
      version: "1",
      description:
        "Places for a day out with children and family events (Termine) within about an hour's drive of Eningen unter Achalm " +
        "(Reutlingen, Tübingen, Schwäbische Alb, Germany). Read-only, no key. null means unknown, never no or free. " +
        "Use limit=10 when a person will read the answer. Every response carries the licence.",
      license: { name: LICENCE.id, url: LICENCE.url },
    },
    servers: [{ url: `${origin}${BASE}` }],
    externalDocs: { url: `${origin}/daten` },
    paths: {
      "/": { get: { operationId: "getIndex", summary: "Index of the routes.", responses: { "200": enveloped({ type: "object" }) } } },
      "/openapi.json": { get: { operationId: "getOpenApi", summary: "This document.", responses: { "200": { description: "OK" } } } },
      "/licence": {
        get: { operationId: "getLicence", summary: "The licence.", responses: { "200": enveloped({ $ref: "#/components/schemas/Licence" }) } },
      },
      "/places": {
        get: {
          operationId: "searchPlaces",
          summary: "Places, search rank first when q is given, then drive time.",
          parameters: [
            qp("bbox", "west,south,east,north in degrees."),
            qp("town", "Municipality or district."),
            qp("tag", "A tag key from /tags. Several, separated by commas: the place carries all of them."),
            qp("max_drive_minutes", "At most this many minutes by car from Eningen unter Achalm.", { type: "integer", minimum: 0 }),
            qp("indoor", "true: only places recorded as indoors. Most places have no record; not_recorded counts them.", {
              type: "boolean",
              enum: [true],
            }),
            qp("q", "German words in the name, town, tags or summary; every word has to match. Everyday words work too (Schwimmbad, Regen), and data.search says how they were read. One or two nouns work best."),
            ...pageParams,
          ],
          responses: listResponses("#/components/schemas/PublicPlace"),
        },
      },
      "/places/{idOrSlug}": {
        get: {
          operationId: "getPlace",
          summary: "One place.",
          parameters: [{ name: "idOrSlug", in: "path", required: true, schema: str }],
          responses: {
            "200": enveloped({ $ref: "#/components/schemas/PublicPlace" }),
            "404": errorResponse("No such public place."),
          },
        },
      },
      "/events": {
        get: {
          operationId: "searchEvents",
          summary: "Termine in date order. Without from/to: the coming weeks.",
          parameters: [
            qp("from", "YYYY-MM-DD; give with to.", { type: "string", format: "date" }),
            qp("to", "YYYY-MM-DD; give with from.", { type: "string", format: "date" }),
            qp("town", "Municipality."),
            qp("host", "An organiser id from /hosts."),
            qp("q", "Text in the title, summary, venue, organiser or town, matched as one phrase."),
            ...pageParams,
          ],
          responses: listResponses("#/components/schemas/PublicEvent"),
        },
      },
      "/events/{id}": {
        get: {
          operationId: "getEvent",
          summary: "One Termin.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          responses: {
            "200": enveloped({ $ref: "#/components/schemas/PublicEvent" }),
            "404": errorResponse("No such public Termin."),
          },
        },
      },
      "/hosts": {
        get: {
          operationId: "listHosts",
          summary: "Organisers.",
          responses: { "200": enveloped({ type: "array", items: { $ref: "#/components/schemas/PublicHost" } }) },
        },
      },
      "/tags": {
        get: {
          operationId: "listTags",
          summary: "Tags.",
          responses: { "200": enveloped({ type: "array", items: { $ref: "#/components/schemas/PublicTag" } }) },
        },
      },
      "/dumps": {
        get: {
          operationId: "listDumps",
          summary: "Manifest of the daily dumps: files with date, bytes, sha256 and feature count.",
          responses: { "200": enveloped({ type: "object" }), "404": errorResponse("No dump written yet.") },
        },
      },
      "/dumps/places-latest.geojson.gz": {
        get: {
          operationId: "downloadPlaces",
          summary: "Newest places dump. ETag is the file's sha256.",
          responses: {
            "200": { description: "gzipped GeoJSON", content: { "application/gzip": {} } },
            "304": { description: "Not modified." },
            "404": errorResponse("No dump written yet."),
          },
        },
      },
      "/dumps/events-latest.geojson.gz": {
        get: {
          operationId: "downloadEvents",
          summary: "Newest Termine dump. ETag is the file's sha256.",
          responses: {
            "200": { description: "gzipped GeoJSON", content: { "application/gzip": {} } },
            "304": { description: "Not modified." },
            "404": errorResponse("No dump written yet."),
          },
        },
      },
    },
    components: {
      schemas: {
        Licence: {
          type: "object",
          properties: { id: str, url: { type: "string", format: "uri" }, attribution: str },
        },
        Error: { type: "object", properties: { licence: { $ref: "#/components/schemas/Licence" }, error: str } },
        PublicPhoto: photo,
        PublicPlace: { type: "object", required: [...PUBLIC_KEYS_PLACE], properties: PLACE_PROPS },
        PublicEvent: { type: "object", required: [...PUBLIC_KEYS_EVENT], properties: EVENT_PROPS },
        PublicHost: {
          type: "object",
          properties: { id: str, name: str, kind: str, events: { type: "integer" } },
        },
        PublicTag: {
          type: "object",
          properties: { key: str, label: str, kind: str, places: { type: "integer" } },
        },
      },
    },
  };
}

// ── The handler ─────────────────────────────────────────────────────────────────────────────

/**
 * Answers every request under `/api/public/`; returns false for anything else so the caller
 * goes on routing. Synchronous apart from a dump download, which streams after this returns.
 */
export function handlePublic(req: IncomingMessage, res: ServerResponse, ctx: PublicApiContext): boolean {
  const url = new URL(req.url ?? "/", "http://public.invalid");
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "/api/public" && !path.startsWith(PUBLIC_API_PREFIX)) return false;

  const origin = ctx.origin.replace(/\/+$/, "");
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "OPTIONS") {
    res.writeHead(204, {
      ...baseHeaders(origin),
      allow: ALLOW,
      "access-control-allow-methods": ALLOW,
      "access-control-allow-headers": "If-None-Match",
      "access-control-max-age": "86400",
    });
    res.end();
    return true;
  }
  if (method !== "GET" && method !== "HEAD") {
    send(req, res, origin, 405, problem("read only: GET or HEAD"), undefined, { allow: ALLOW });
    return true;
  }

  try {
    route(req, res, { ...ctx, origin }, path, url.searchParams);
  } catch (err) {
    if (err instanceof PublicInputError) {
      send(req, res, origin, 400, problem(err.message));
    } else {
      console.error(`public api: ${path} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      send(req, res, origin, 500, problem("internal error"));
    }
  }
  return true;
}

function route(req: IncomingMessage, res: ServerResponse, ctx: PublicApiContext, path: string, q: URLSearchParams): void {
  const { db, origin } = ctx;
  const builder = { origin, ...(ctx.now ? { now: ctx.now } : {}) };
  const ignored = ignoredParams(path.slice(BASE.length), q);
  const remarks: Remarks = ignored.length > 0 ? { ignored } : {};
  const ok = (data: unknown, hint: Remarks = {}) => send(req, res, origin, 200, envelope(data, { ...remarks, ...hint }));
  const notFound = (what = "not found") => send(req, res, origin, 404, problem(what));

  if (!path.startsWith(BASE) || (path.length > BASE.length && path[BASE.length] !== "/")) return notFound();
  const sub = path.slice(BASE.length);

  if (sub === "") {
    return ok({
      name: "was-geht open data",
      version: "v1",
      docs: `${origin}/daten`,
      openapi: `${origin}${BASE}/openapi.json`,
      licence: LICENCE,
      routes: ROUTES.map((r) => ({ ...r, url: `${origin}${r.path}` })),
    });
  }
  if (sub === "/openapi.json") return send(req, res, origin, 200, openApi(origin));
  if (sub === "/licence") return ok({ ...LICENCE, terms: `${origin}/daten` });

  if (sub === "/places") {
    const box = bbox(q);
    const town = text(q, "town");
    const tags = q.getAll("tag").flatMap((t) => t.split(",")).map((t) => t.trim()).filter((t) => t !== "");
    const maxDriveMinutes = integer(q, "max_drive_minutes");
    const inside = indoor(q);
    const search = text(q, "q");
    const query: PlaceQuery = {
      ...(box ? { bbox: box } : {}),
      ...(town ? { town } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(maxDriveMinutes !== undefined ? { maxDriveMinutes } : {}),
      ...(inside ? { indoor: inside } : {}),
      ...(search ? { q: search } : {}),
      ...pageOf(q),
    };
    const geo = geojsonWanted(q);
    const page = publicPlaces(db, query, builder);
    const hint = page.total === 0 ? { hint: placesHint(db, query) } : memorialNote(page.items);
    return geo ? sendGeoJson(req, res, origin, page, toGeoJson(page.items), { ...remarks, ...hint }) : ok(page, hint);
  }
  if (sub.startsWith("/places/")) {
    const key = segment(sub.slice("/places/".length));
    const place = key === null ? null : publicPlace(db, key, builder);
    return place ? ok(place, memorialNote([place])) : notFound("no such place");
  }

  if (sub === "/events") {
    const from = text(q, "from");
    const to = text(q, "to");
    const town = text(q, "town");
    const host = text(q, "host");
    const search = text(q, "q");
    const query: EventQuery = {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(town ? { town } : {}),
      ...(host ? { host } : {}),
      ...(search ? { q: search } : {}),
      ...pageOf(q),
    };
    const geo = geojsonWanted(q);
    const page = publicEvents(db, query, builder);
    const hint = page.total === 0 ? { hint: eventsHint(db, query, builder) } : {};
    return geo ? sendGeoJson(req, res, origin, page, toGeoJson(page.items), { ...remarks, ...hint }) : ok(page, hint);
  }
  if (sub.startsWith("/events/")) {
    const key = segment(sub.slice("/events/".length));
    const event = key !== null && /^\d{1,15}$/.test(key) ? publicEvent(db, Number(key), builder) : null;
    return event ? ok(event) : notFound("no such Termin");
  }

  if (sub === "/hosts") return ok(publicHosts(db, builder));
  if (sub === "/tags") return ok(publicTags(db));

  if (sub === "/dumps") {
    const manifest = readManifest(ctx.dumpsDir);
    return manifest ? ok(manifest) : notFound("no dump has been written yet");
  }
  if (sub === "/dumps/places-latest.geojson.gz") return serveDump(req, res, ctx, "places");
  if (sub === "/dumps/events-latest.geojson.gz") return serveDump(req, res, ctx, "events");

  return notFound();
}

/** One path segment, decoded; null when it is empty, malformed or holds a slash. */
function segment(raw: string): string | null {
  if (raw === "" || raw.includes("/")) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}
