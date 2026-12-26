import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import {
  PublicInputError,
  eventsHint,
  eventsNamed,
  placesHint,
  placesNamed,
  publicEvent,
  publicEvents,
  publicHosts,
  publicPlace,
  publicPlaces,
  publicTags,
  publicToday,
  type Named,
  type PlaceQuery,
  type PublicContext,
} from "../core/public.ts";
import { LICENCE, MEMORIAL_NOTE, type PublicEvent, type PublicFacts, type PublicPlace } from "../core/public-types.ts";

/**
 * The open data as an MCP server anyone may connect to: `POST /mcp`, no sign-in, read-only.
 *
 * NOT `mcp/server.ts`. That one is the household's curation interface over stdio — it writes
 * visits, snoozes and discards and reads as `HOUSEHOLD_USER_ID`. This one reads only through
 * `core/public.ts`, the same field allow-lists the `/api/public/v1` routes and the dumps use, so
 * a tool here can return nothing a stranger could not already download. `mcp-public.test.ts`
 * fails if this file imports anything household-shaped or anything that writes.
 *
 * Stateless: a fresh `McpServer` and transport per request, no session id, plain JSON answers
 * rather than an SSE stream (the SDK's `simpleStatelessStreamableHttp` example). There is nothing
 * a session could carry, and no server-to-client message to stream, so `GET` (the standalone SSE
 * stream) and `DELETE` (ending a session) answer 405, as that example does.
 */

export type PublicMcpContext = {
  /** A read-only connection: nothing here writes, and the connection makes sure of it. */
  db: Db;
  /** The app's public origin, for `app_url`, photo and API links; "" for relative links. */
  origin: string;
  now?: Date;
};

export const MCP_PATH = "/mcp";

/**
 * How the server is called in the MCP registry (`server.json`) and on its server card. The version
 * goes up with every change to the tools: a registry entry cannot be changed, only followed by a
 * newer one. `src/api/well-known.test.ts` holds `server.json` to this.
 */
export const SERVER_INFO = {
  name: "io.github.jwillmer/was-geht",
  title: "Wohin heute?",
  version: "1.2.0",
  description: "Outings and family events around Reutlingen, Germany: caves, castles, playgrounds, pools.",
} as const;

/**
 * A search answers with a short list for a model to choose from, not a download: a hundred full
 * records were 190 000 characters, more than Claude accepts. The API pages up to 500.
 */
const DEFAULT_MCP_LIMIT = 10;
const MAX_MCP_LIMIT = 25;

/** How many names a lookup that found no exact one offers. */
const MAX_MATCHES = 5;

/** Where a summary is cut in a search answer; `get_place` and `get_event` have all of it. */
const SHORT_SUMMARY = 200;

/** A JSON-RPC request to these tools is a few hundred bytes; anything this big is not one. */
const MAX_BODY_BYTES = 64 * 1024;

// Some clients cut instructions and descriptions at 2 048 characters; `mcp-public.test.ts` holds
// every one of these below it.
const INSTRUCTIONS = [
  "Wohin heute? (was-geht): outdoor places and family events (Termine) for children, within about",
  "an hour's drive of Eningen unter Achalm (Reutlingen district, Baden-Württemberg, Germany).",
  "Drive times start in Eningen, not where the user is. Events are the next 60 days from",
  "municipal and museum calendars, not everything that is on. This server is read-only.",
  "",
  "Typical questions: \"Welche Höhlen gibt es höchstens 30 Minuten entfernt?\" (search_places with",
  "tags and max_drive_minutes), \"Was ist am Wochenende für Kinder los?\" (search_events with from",
  "and to), \"Erzähl mir mehr über die Bärenhöhle\" (get_place).",
  "",
  "When you answer a parent:",
  "- A field that is missing or null is unknown. Say so if it matters; never read it as no, free or open.",
  "- State an age, a price or opening hours only if the record gives them.",
  "- Give the app_url of every place and event you name.",
  "- Caves and shafts: tell the parent to check access, season and safety before driving there.",
  "  Some are unsecured, closed in winter or flooded after rain.",
  "- For an event, tell the parent to check the organiser's page (url) before driving there.",
  "",
  `Licence: ${LICENCE.id} (${LICENCE.url}). Attribution: "${LICENCE.attribution}".`,
  "Each photo has its own licence and credit, which must be shown with it.",
].join("\n");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const result = (data: unknown, note?: string): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ licence: LICENCE, ...(note ? { note } : {}), data }) }],
});

const failure = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

/**
 * A tool body, with its failures turned into tool errors: a bad query is the caller's to fix
 * and says why; anything else is ours and says only that it failed.
 */
function guarded<A>(tool: string, fn: (args: A) => CallToolResult): (args: A) => CallToolResult {
  return (args) => {
    try {
      return fn(args);
    } catch (err) {
      if (err instanceof PublicInputError) return failure(err.message);
      console.error(`mcp/public: ${tool} ${JSON.stringify(args)} failed:`, err);
      return failure("internal error");
    }
  };
}

/** The arguments the caller gave, without the absent ones (the query types are exact-optional). */
function defined<T extends Record<string, unknown>>(args: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

const limitArg = z
  .number()
  .int()
  .min(1)
  .max(MAX_MCP_LIMIT)
  .optional()
  .describe(`page size, default ${DEFAULT_MCP_LIMIT}, max ${MAX_MCP_LIMIT}`);
const offsetArg = z.number().int().min(0).optional().describe("rows to skip, default 0");

/**
 * The arguments of a tool, and nothing else. An argument we do not have is refused by name: when
 * `max_drive_minutes: 30` was dropped in silence, the model told the parent "within 30 minutes".
 */
function args<S extends z.ZodRawShape>(shape: S) {
  const valid = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument ${issue.keys.map((k) => `"${k.slice(0, 60)}"`).join(", ")}, so nothing was searched. ` +
          (valid.length > 0 ? `Valid arguments: ${valid.join(", ")}.` : "This tool takes no arguments.")
        : undefined,
  });
}

const MISSING = "A field that is not listed is unknown, not no and not free.";

/** Said in the answer itself and not only in the instructions, which some clients never show. */
const CAVES = "Caves: tell the parent to check access, season and safety before driving there.";

function placesNote(first: string, places: PublicPlace[]): string {
  return [
    first,
    ...(places.some((p) => p.tags.includes("hoehle")) ? [CAVES] : []),
    ...(places.some((p) => p.memorial) ? [`memorial true: ${MEMORIAL_NOTE} Say so, and do not suggest it for a day out.`] : []),
  ].join(" ");
}

/** What the one field that is a rule of ours, and not a record, may be used for. */
const ADMISSION =
  "admission: free and price are recorded. open_ground (a kind without a till) and usually_charged " +
  "(often charges) are not: say that no price is recorded, never that it is free.";

const NULLS = "null means unknown, never no, free or open.";

/** Cut at a word, so the last one is not half a name. */
function shorten(text: string): string {
  if (text.length <= SHORT_SUMMARY) return text;
  return `${text.slice(0, SHORT_SUMMARY).replace(/\s+\S*$/, "")}…`;
}

/** The known entries only. */
function known(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
}

/** The facts stored as 0/1 (`shade` as 0/1/2), which a list reads better as yes and no. */
const FLAGS: ReadonlySet<string> = new Set<keyof PublicFacts>([
  "stroller_ok", "carrier_needed", "toilets", "changing_table", "food_onsite", "picnic_ok",
  "bbq_ok", "shade", "indoor",
]);

function shortPlace(p: PublicPlace): Record<string, unknown> {
  const facts = Object.fromEntries(
    Object.entries(known(p.facts)).map(([k, v]) => [k, FLAGS.has(k) ? v !== 0 : v]),
  );
  const cost = known(p.cost);
  return known({
    id: p.id,
    name: p.name,
    municipality: p.municipality,
    drive_minutes_from_eningen: p.drive_minutes_from_eningen,
    summary: p.summary === null ? null : shorten(p.summary),
    tags: p.tags,
    look_at_only: p.look_at_only,
    memorial: p.memorial || null,
    cost: Object.keys(cost).length > 0 ? cost : null,
    admission: p.admission === "unknown" ? null : p.admission,
    facts: Object.keys(facts).length > 0 ? facts : null,
    app_url: p.app_url,
  });
}

function shortEvent(e: PublicEvent): Record<string, unknown> {
  return known({
    id: e.id,
    title: e.title,
    starts_local: e.starts_local,
    ends_local: e.ends_local,
    municipality: e.municipality,
    venue_text: e.venue_text,
    organizer: e.organizer ?? e.host?.name ?? null,
    drive_minutes_from_eningen: e.drive_minutes_from_eningen,
    summary: e.summary === null ? null : shorten(e.summary),
    price: e.price,
    signup: e.signup,
    family: e.family,
    outing_id: e.outing_id,
    url: e.url,
    app_url: e.app_url,
  });
}

/** A name that is no single record: what it may have meant, to choose from. */
function matches<T>(found: Named<T>, name: string, what: string, short: (item: T) => unknown, note = MISSING): CallToolResult {
  return result({
    found: false,
    message: found.exact
      ? `${found.total} ${what} are called "${name}". Pick one by id, or ask which one is meant.`
      : `No ${what} are called exactly "${name}". These come closest; check that one of them is meant before you answer.`,
    note,
    total: found.total,
    matches: found.items.map(short),
  });
}

/** A new server per request; `ctx` is that request's. */
export function buildPublicMcpServer(ctx: PublicMcpContext): McpServer {
  const { db } = ctx;
  const pub: PublicContext = { origin: ctx.origin, ...(ctx.now ? { now: ctx.now } : {}) };
  const server = new McpServer(
    { name: "was-geht", title: SERVER_INFO.title, version: SERVER_INFO.version },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "search_places",
    {
      title: "Search places",
      description: [
        "Search outdoor places for children. Best name match first, then shortest drive from Eningen.",
        "Returns {total, limit, offset, items} with short records; get_place has the full one.",
        "All filters apply together.",
        "",
        "There is no filter for age, opening hours, price or weather, and the data holds no ages: do",
        "not state a suitable age, and tell the parent it is not recorded. For a rainy day use",
        "indoor: true. q knows everyday German words: search.read_as says what one was read as (Regen:",
        "places recorded as indoors). Tell the parent that, not more.",
        "",
        MISSING + " Cost: 0 is free, amounts are in cents.",
        ADMISSION,
        "look_at_only true: nothing is recorded for a child to do there.",
        "Memorials of violence are not listed unless q names one or asks for places of remembrance",
        "(q: 'Gedenkstätte'); memorial true marks them, memorials_not_listed counts those left out.",
      ].join("\n"),
      inputSchema: args({
        q: z.string().optional().describe("one or two nouns, e.g. 'Höhle' or 'Burg Hohenneuffen'; every word must match the name, town, tags or summary, or be an everyday word we know (Schwimmbad, Rollator)"),
        town: z.string().optional().describe("municipality, e.g. 'Tübingen'"),
        tags: z.array(z.string().min(1)).max(10).optional().describe("tag keys from list_tags, e.g. ['spielen', 'wasser']; the place has all of them"),
        max_drive_minutes: z.number().int().min(1).optional().describe("by car from Eningen unter Achalm"),
        indoor: z
          .boolean()
          .optional()
          .describe("true: only places recorded as indoors. Most places have no record; not_recorded.indoor counts them. Never false."),
        bbox: z
          .array(z.number())
          .length(4)
          .optional()
          .describe("[minLon, minLat, maxLon, maxLat] in degrees"),
        limit: limitArg,
        offset: offsetArg,
      }),
      annotations: READ_ONLY,
    },
    guarded("search_places", ({ q, town, tags, max_drive_minutes, indoor, bbox, limit, offset }) => {
      if (indoor === false) {
        throw new PublicInputError("indoor can only be true (places recorded as indoors); leave it out for all places");
      }
      const query = defined({
        q,
        town,
        tags,
        maxDriveMinutes: max_drive_minutes,
        indoor,
        bbox: bbox as PlaceQuery["bbox"],
        limit: limit ?? DEFAULT_MCP_LIMIT,
        offset,
      });
      const { items, ...page } = publicPlaces(db, query, pub);
      return result({
        ...page,
        ...(page.total === 0 ? { hint: placesHint(db, query) } : { note: placesNote(MISSING, items) }),
        items: items.map(shortPlace),
      });
    }),
  );

  server.registerTool(
    "get_place",
    {
      title: "Get a place",
      description: [
        "One place with everything we know: facts, cost, parking, sources and photos. Takes an id, a",
        "slug or a name; a name that is not exact returns the closest matches to choose from.",
        "",
        "null means unknown, never no, free or open. cost: 0 is free, null is unknown, amounts in cents.",
        ADMISSION,
        "Flags in facts: 1 yes, 0 no (shade: 2 is yes too). opening_hours: OSM syntax; null means check",
        "first. seasonal false: no season is recorded, not open all year. look_at_only true: nothing is",
        "recorded for a child to do there. endorsement: 0 to 10, how strongly independent sources vouch",
        "for the place, not a visitor rating. memorial true: a memorial site, not an outing with small children.",
      ].join("\n"),
      inputSchema: args({
        id_or_slug: z.union([z.string().min(1), z.number().int()]).describe("id, slug or name, e.g. 530, 'nebelhoehle' or 'Nebelhöhle'"),
      }),
      annotations: READ_ONLY,
    },
    guarded("get_place", ({ id_or_slug }) => {
      const full = (place: PublicPlace) => result(place, placesNote(NULLS, [place]));
      const p = publicPlace(db, id_or_slug, pub);
      if (p) return full(p);
      const name = String(id_or_slug);
      const found = /^\d+$/.test(name) ? null : placesNamed(db, name, MAX_MATCHES, pub);
      if (!found || found.total === 0) return failure(`no public place ${JSON.stringify(id_or_slug)}; try search_places`);
      return found.exact && found.total === 1 ? full(found.items[0]!) : matches(found, name, "places", shortPlace, placesNote(MISSING, found.items));
    }),
  );

  server.registerTool(
    "search_events",
    {
      title: "Search events",
      description: [
        "Search family events (Termine), soonest first. Without from and to: the next 60 days.",
        "Returns {today, total, limit, offset, items} with short records; get_event has the full one.",
        "All filters apply together. There is no filter for age, price or distance.",
        "",
        "We read the calendars list_hosts names, not every town's: 0 results never means nothing is on.",
        "",
        "starts_local and ends_local are the time in Germany; a bare date means no time is known.",
        "drive_minutes_from_eningen leads to the town, not always to the venue. family accepted: the",
        "source names children or a fitting age; open: for everyone, not made for children.",
        MISSING,
      ].join("\n"),
      inputSchema: args({
        q: z.string().optional().describe("one word in the title, summary, venue or organiser, e.g. 'Theater'"),
        town: z.string().optional().describe("municipality, e.g. 'Beuren'"),
        host: z.string().optional().describe("an organiser id from list_hosts"),
        from: z.string().optional().describe("first day, YYYY-MM-DD, together with to"),
        to: z.string().optional().describe("last day, YYYY-MM-DD, together with from"),
        limit: limitArg,
        offset: offsetArg,
      }),
      annotations: READ_ONLY,
    },
    guarded("search_events", ({ q, town, host, from, to, limit, offset }) => {
      const query = defined({ q, town, host, from, to, limit: limit ?? DEFAULT_MCP_LIMIT, offset });
      const { items, ...page } = publicEvents(db, query, pub);
      return result({
        today: publicToday(pub),
        ...page,
        ...(page.total === 0 ? { hint: eventsHint(db, query, pub) } : { note: MISSING }),
        items: items.map(shortEvent),
      });
    }),
  );

  server.registerTool(
    "get_event",
    {
      title: "Get an event",
      description: [
        "One family event (Termin) with everything we know. Takes an id or a title; a title that is",
        "not exact, or is on several dates, returns the matches to choose from.",
        "Show starts_local and ends_local (German time), not starts_at. null means unknown: a null",
        "price is not free. lat and lon are the town's centre unless coord_precision is venue.",
      ].join("\n"),
      inputSchema: args({
        id: z.union([z.number().int(), z.string().min(1)]).describe("event id or title"),
      }),
      annotations: READ_ONLY,
    },
    guarded("get_event", ({ id }) => {
      if (typeof id === "number" || /^\d{1,15}$/.test(id)) {
        const e = publicEvent(db, Number(id), pub);
        return e ? result(e, NULLS) : failure(`no public event ${id}; it may be over. Try search_events`);
      }
      const found = eventsNamed(db, id, MAX_MATCHES, pub);
      if (found.total === 0) return failure(`no public event ${JSON.stringify(id)}; try search_events`);
      return found.exact && found.total === 1 ? result(found.items[0], NULLS) : matches(found, id, "events", shortEvent);
    }),
  );

  server.registerTool(
    "list_hosts",
    {
      title: "List hosts",
      description:
        "Every event organiser we read, with its id (the host filter) and its events in the next 60 days. " +
        "A town that is not here is one we know no events for.",
      inputSchema: args({}),
      annotations: READ_ONLY,
    },
    guarded("list_hosts", () => result(publicHosts(db, pub))),
  );

  server.registerTool(
    "list_tags",
    {
      title: "List tags",
      description: "Every place tag in use, with its key (for tags in search_places), German label and number of places.",
      inputSchema: args({}),
      annotations: READ_ONLY,
    },
    guarded("list_tags", () => result(publicTags(db).filter((t) => t.places > 0))),
  );

  server.registerTool(
    "dataset_info",
    {
      title: "Dataset info",
      description: "Counts, licence, attribution, and the REST API and bulk download URLs.",
      inputSchema: args({}),
      annotations: READ_ONLY,
    },
    guarded("dataset_info", () => {
      const api = `${ctx.origin.replace(/\/+$/, "")}/api/public/v1`;
      return result({
        name: "was-geht",
        title: "Wohin heute?",
        counts: {
          places: publicPlaces(db, { memorials: true, limit: 1 }, pub).total,
          events_next_60_days: publicEvents(db, { limit: 1 }, pub).total,
          hosts: publicHosts(db, pub).length,
          tags: publicTags(db).filter((t) => t.places > 0).length,
        },
        licence: LICENCE,
        attribution: LICENCE.attribution,
        api,
        openapi: `${api}/openapi.json`,
        downloads: {
          places_geojson_gz: `${api}/dumps/places-latest.geojson.gz`,
          events_geojson_gz: `${api}/dumps/events-latest.geojson.gz`,
          index: `${api}/dumps`,
        },
      });
    }),
  );

  return server;
}

function cors(res: ServerResponse): void {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "POST, OPTIONS");
  // The session, resumption and auth headers are ignored here, but a browser client that sends
  // them must not fail the preflight for it.
  res.setHeader(
    "access-control-allow-headers",
    "content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id, authorization",
  );
  res.setHeader("access-control-max-age", "86400");
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...extra });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

type Body = { ok: true; body: unknown } | { ok: false; tooLarge: boolean };

/**
 * The body as JSON, or a reason it is not: too large or not JSON.
 *
 * Past the cap the rest is read and dropped rather than the request destroyed: destroying it
 * resets the socket before the 413 goes out. The 413 carries `connection: close`, so the drain
 * ends with the response.
 */
function readJson(req: IncomingMessage): Promise<Body> {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) {
    req.resume();
    return Promise.resolve({ ok: false, tooLarge: true });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        resolve({ ok: false, tooLarge: true });
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (over) return;
      try {
        resolve({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        resolve({ ok: false, tooLarge: false });
      }
    });
    req.on("error", () => resolve({ ok: false, tooLarge: false }));
  });
}

/**
 * `/mcp`, answered whoever asks: cookies and bearer tokens are ignored, because nothing here
 * depends on who is asking. Returns false for any other path, so the caller carries on routing.
 */
export async function handlePublicMcp(req: IncomingMessage, res: ServerResponse, ctx: PublicMcpContext): Promise<boolean> {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  // With the slash too: an address pasted that way would get the app's page and a puzzling error.
  if (path !== MCP_PATH && path !== `${MCP_PATH}/`) return false;

  cors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return true;
  }
  if (req.method !== "POST") {
    const at = ctx.origin.replace(/\/+$/, "");
    rpcError(
      res, 405, -32000,
      `Method not allowed. This is an MCP server: connect to it with an MCP client (Streamable HTTP, POST). How: ${at}/ki. Without MCP: ${at}/llms.txt`,
      { allow: "POST, OPTIONS" },
    );
    return true;
  }

  const parsed = await readJson(req);
  if (!parsed.ok) {
    if (parsed.tooLarge) {
      res.setHeader("connection", "close");
      rpcError(res, 413, -32600, "Request too large");
    } else {
      rpcError(res, 400, -32700, "Parse error: Invalid JSON");
    }
    return true;
  }

  const server = buildPublicMcpServer(ctx);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }); // no sessionIdGenerator: stateless
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    // The SDK's own transport, typed without `exactOptionalPropertyTypes` in mind.
    await server.connect(transport as Parameters<McpServer["connect"]>[0]);
    await transport.handleRequest(req, res, parsed.body);
  } catch (err) {
    console.error("mcp/public: request failed:", err);
    if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error");
  }
  return true;
}
