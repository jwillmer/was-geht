import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { MCP_PATH, SERVER_INFO } from "../mcp/public.ts";

/**
 * The addresses a program tries on its own to learn whether a site has something for it:
 *
 *  - `/.well-known/api-catalog` (RFC 9727): where the API and its description are;
 *  - `/mcp/server-card` and `/.well-known/ai-catalog.json` (MCP extension "Server Cards",
 *    SEP-2127): that there is an MCP server, and where;
 *  - `/openapi.json`: no standard, but the first guess of most tools.
 *
 * Answered like the open data they describe: to anybody, whether or not guests may use the app.
 */

const HOUR = "public, max-age=3600";

export function serverCard(origin: string) {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    ...SERVER_INFO,
    websiteUrl: `${origin}/ki`,
    repository: { url: "https://github.com/jwillmer/was-geht", source: "github" },
    remotes: [{ type: "streamable-http", url: origin + MCP_PATH, supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS] }],
  };
}

function documentAt(path: string, origin: string): { type: string; body: unknown } | null {
  const api = `${origin}/api/public/v1`;
  const readme = { href: `${origin}/llms.txt`, type: "text/plain" };
  switch (path) {
    case "/.well-known/api-catalog":
      return {
        type: 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
        body: {
          linkset: [
            {
              anchor: api,
              "service-desc": [{ href: `${api}/openapi.json`, type: "application/json" }],
              "service-doc": [{ href: `${origin}/daten`, type: "text/html" }, readme],
            },
            {
              anchor: origin + MCP_PATH,
              "service-desc": [{ href: `${origin}${MCP_PATH}/server-card`, type: "application/mcp-server-card+json" }],
              "service-doc": [{ href: `${origin}/ki`, type: "text/html" }, readme],
            },
          ],
        },
      };
    case "/.well-known/ai-catalog.json":
      return {
        type: "application/ai-catalog+json",
        body: {
          specVersion: "1.0",
          entries: [
            {
              identifier: `urn:air:${new URL(origin).hostname}:mcp:was-geht`,
              type: "application/mcp-server-card+json",
              url: `${origin}${MCP_PATH}/server-card`,
            },
          ],
        },
      };
    case `${MCP_PATH}/server-card`:
      return { type: "application/mcp-server-card+json", body: serverCard(origin) };
    default:
      return null;
  }
}

/** True when it answered. */
export function handleWellKnown(req: IncomingMessage, res: ServerResponse, appOrigin: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const origin = appOrigin.replace(/\/+$/, "");
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/openapi.json") {
    res.writeHead(302, { location: `${origin}/api/public/v1/openapi.json`, "access-control-allow-origin": "*", "cache-control": HOUR });
    res.end();
    return true;
  }
  const found = documentAt(path, origin);
  if (found === null) return false;
  const body = JSON.stringify(found.body);
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 16)}"`;
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET",
    "access-control-allow-headers": "Content-Type, If-None-Match",
    "access-control-expose-headers": "ETag",
    "cache-control": HOUR,
    etag,
    ...(path === "/.well-known/api-catalog" ? { link: `<${origin}${path}>; rel="api-catalog"` } : {}),
  };
  // A proxy that packs the answer makes the tag weak on the way.
  if (req.headers["if-none-match"]?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, { ...headers, "content-type": found.type, "content-length": String(Buffer.byteLength(body)) });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}
