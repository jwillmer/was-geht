import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import {
  PublicInputError,
  publicEvent,
  publicEvents,
  publicHosts,
  publicPlace,
  publicPlaces,
  publicTags,
  type PublicContext,
} from "../core/public.ts";
import { LICENCE } from "../core/public-types.ts";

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

/** A tool's own page size: a model's context, not a download. The API allows 500. */
const MAX_MCP_LIMIT = 100;

/** A JSON-RPC request to these tools is a few hundred bytes; anything this big is not one. */
const MAX_BODY_BYTES = 64 * 1024;

const INSTRUCTIONS = [
  "was-geht: outdoor places and family events (Termine) for children, within about an hour's",
  "drive of Eningen unter Achalm (Reutlingen district, Baden-Württemberg, Germany). Places are",
  "mostly German-named: playgrounds, castles, caves, waterfalls, hikes. Events are the next 60",
  "days of family-suitable listings from municipal calendars.",
  "",
  "This server is read-only: it can search and read, never change anything.",
  "",
  `Licence: the data is published under ${LICENCE.id} (${LICENCE.url}). Attribution: "${LICENCE.attribution}".`,
  "Each place lists its sources, and each photo carries its own licence and credit, which must",
  "be shown with it. Every tool result carries the licence alongside the data.",
  "",
  "Start with search_places or search_events; list_tags and list_hosts give the values their",
  "tag and host filters take. dataset_info gives counts and the bulk download URLs.",
].join("\n");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const result = (data: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ licence: LICENCE, data }) }],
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

const limitArg = z.number().int().min(1).max(MAX_MCP_LIMIT).optional().describe(`page size, default and max ${MAX_MCP_LIMIT}`);
const offsetArg = z.number().int().min(0).optional().describe("rows to skip, default 0");

/** A new server per request; `ctx` is that request's. */
export function buildPublicMcpServer(ctx: PublicMcpContext): McpServer {
  const { db } = ctx;
  const pub: PublicContext = { origin: ctx.origin, ...(ctx.now ? { now: ctx.now } : {}) };
  const server = new McpServer({ name: "was-geht", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "search_places",
    {
      title: "Search places",
      description:
        "Search the public places. Ordered by drive time from Eningen. Returns {total, limit, offset, items}.",
      inputSchema: {
        q: z.string().optional().describe("words in the name, summary or tags"),
        town: z.string().optional().describe("municipality, e.g. 'Tübingen'"),
        tag: z.string().optional().describe("a tag key from list_tags, e.g. 'burg'"),
        bbox: z
          .tuple([z.number(), z.number(), z.number(), z.number()])
          .optional()
          .describe("[minLon, minLat, maxLon, maxLat] in degrees"),
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: READ_ONLY,
    },
    guarded("search_places", ({ q, town, tag, bbox, limit, offset }) =>
      result(
        publicPlaces(db, defined({ q, town, tag, bbox, limit: limit ?? MAX_MCP_LIMIT, offset }), pub),
      ),
    ),
  );

  server.registerTool(
    "get_place",
    {
      title: "Get a place",
      description: "One public place by numeric id or slug, with facts, sources and photos.",
      inputSchema: { id_or_slug: z.union([z.string().min(1), z.number().int()]).describe("id or slug") },
      annotations: READ_ONLY,
    },
    guarded("get_place", ({ id_or_slug }) => {
      const p = publicPlace(db, id_or_slug, pub);
      return p ? result(p) : failure(`no public place ${JSON.stringify(id_or_slug)}`);
    }),
  );

  server.registerTool(
    "search_events",
    {
      title: "Search events",
      description:
        "Search family events (Termine), soonest first. Without from/to: the next 60 days. " +
        "Returns {total, limit, offset, items}.",
      inputSchema: {
        q: z.string().optional().describe("words in the title, summary, venue or organiser"),
        town: z.string().optional().describe("municipality"),
        host: z.string().optional().describe("an organiser id from list_hosts"),
        from: z.string().optional().describe("YYYY-MM-DD, together with to"),
        to: z.string().optional().describe("YYYY-MM-DD, together with from"),
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: READ_ONLY,
    },
    guarded("search_events", ({ q, town, host, from, to, limit, offset }) =>
      result(
        publicEvents(db, defined({ q, town, host, from, to, limit: limit ?? MAX_MCP_LIMIT, offset }), pub),
      ),
    ),
  );

  server.registerTool(
    "get_event",
    {
      title: "Get an event",
      description: "One family event (Termin) by id.",
      inputSchema: { id: z.number().int().describe("event id") },
      annotations: READ_ONLY,
    },
    guarded("get_event", ({ id }) => {
      const e = publicEvent(db, id, pub);
      return e ? result(e) : failure(`no public event ${id}`);
    }),
  );

  server.registerTool(
    "list_hosts",
    {
      title: "List hosts",
      description: "Every event organiser with its id (the host filter) and its events in the next 60 days.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    guarded("list_hosts", () => result(publicHosts(db, pub))),
  );

  server.registerTool(
    "list_tags",
    {
      title: "List tags",
      description: "Every place tag with its key (the tag filter), label and number of public places.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    guarded("list_tags", () => result(publicTags(db))),
  );

  server.registerTool(
    "dataset_info",
    {
      title: "Dataset info",
      description: "Counts, licence, attribution, and the REST API and bulk download URLs.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    guarded("dataset_info", () => {
      const api = `${ctx.origin.replace(/\/+$/, "")}/api/public/v1`;
      return result({
        name: "was-geht",
        counts: {
          places: publicPlaces(db, { limit: 1 }, pub).total,
          events_next_60_days: publicEvents(db, { limit: 1 }, pub).total,
          hosts: publicHosts(db, pub).length,
          tags: publicTags(db).length,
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
  if (path !== MCP_PATH) return false;

  cors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return true;
  }
  if (req.method !== "POST") {
    rpcError(res, 405, -32000, "Method not allowed.", { allow: "POST, OPTIONS" });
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
