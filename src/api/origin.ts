/**
 * WHICH ORIGIN A REQUEST CAME IN ON, AND WHETHER THAT ORIGIN CAN RUN A SERVICE WORKER.
 *
 * Its own module rather than three functions in `server.ts`, because `server.ts` binds a port
 * the moment it is imported and this is exactly the sort of header-parsing that wants tests.
 *
 * The app is reachable two ways at once and that is not a misconfiguration: the reverse proxy
 * serves the https address the phones are bookmarked on, and the published container port
 * stays reachable as `http://192.168.x.x:8735` on the home wifi. One process, two origins, in
 * the same second — which is why none of this is answered from `APP_ORIGIN`. A single env var
 * would have to describe one of them and would then describe the other one wrongly.
 */

import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/** The scheme the proxy says it spoke to the phone, or "" when nothing said. */
export function forwardedProto(req: IncomingMessage): string {
  // A chain of proxies appends rather than replaces, and the FIRST hop is the one that faced
  // the phone. `https, http` means the phone was on https.
  return String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase();
}

/**
 * Whether the origin THIS REQUEST arrived on is a secure context.
 *
 * `x-forwarded-proto` is trusted, and it is worth being precise about why that is acceptable
 * here. The only thing in front of this process is the household's own proxy, and the answer
 * picks a sentence in the UI — it authorises nothing. A forged header cannot conjure a
 * `serviceWorker` into an insecure context; the browser is the real gate, and the client
 * checks `isSecureContext` for itself before it asks. The worst a lie achieves is making the
 * app claim push should work where it will not, which is what the old fixed default did
 * unconditionally.
 *
 * Loopback counts whatever the scheme, because browsers grant `http://localhost` a secure
 * context deliberately — that is what makes it a working dev setup for the Push API.
 */
export function requestIsSecure(req: IncomingMessage): boolean {
  const forwarded = forwardedProto(req);
  if (forwarded) return forwarded === "https";
  return isLoopback(hostname(req));
}

/**
 * The host without its port, lower-cased. `[::1]:8735` keeps its brackets.
 *
 * Written out rather than `host.split(":")[0]` because an IPv6 literal is full of colons and
 * that split would return `[`.
 */
function hostname(req: IncomingMessage): string {
  const raw = (req.headers.host ?? "").trim().toLowerCase();
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    return close === -1 ? raw : raw.slice(0, close + 1);
  }
  const colon = raw.indexOf(":");
  return colon === -1 ? raw : raw.slice(0, colon);
}

/**
 * The hosts a browser grants a secure context to without a certificate.
 *
 * MATCHED WHOLE, never by prefix. `localhost.example.org` is a perfectly ordinary hostname
 * that resolves wherever its owner points it, and `startsWith("localhost")` calls it loopback
 * — which would have this app tell a phone on someone else's domain that push is available
 * there. The set is small and exact, plus the whole of 127.0.0.0/8, which is what browsers
 * actually treat as trustworthy rather than just the one address in it.
 */
function isLoopback(host: string): boolean {
  return host === "localhost"
    || host === "[::1]"
    || host === "::1"
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * The origin a request came in on, verbatim, for reporting back to that caller.
 *
 * NOT `requestIsSecure` with a scheme glued on. Those are two different questions and loopback
 * is where they part company: `http://localhost:8735` IS a secure context but it is still
 * http, and answering `https://localhost:8735` would hand back an address that does not exist
 * and that nobody can open.
 *
 * This process only ever speaks plain http, so the scheme is whatever a proxy in front says it
 * spoke, and http when nothing said otherwise. `fallback` covers a request with no `Host` at
 * all, which HTTP/1.0 permits and which no browser sends.
 */
export function requestOrigin(req: IncomingMessage, fallback: string): string {
  const host = req.headers.host;
  if (!host) return fallback;
  return `${forwardedProto(req) || "http"}://${host}`;
}

/**
 * Whether a state-changing request was sent by another site, as far as the browser tells us.
 *
 * The session and device cookies are SameSite=Lax, which already withholds them from a
 * cross-site POST in current browsers; this is the second lock, and the one that also covers a
 * same-SITE but different-ORIGIN page (another subdomain of the household's domain). Refused when
 * `Sec-Fetch-Site` is present and not `same-origin`, or when `Origin` is present and names
 * another host (`Origin: null` included). A client that sends neither — curl, the assistant,
 * the laptop's push — is not a browser that can be tricked, and passes.
 *
 * The Origin is compared on host:port only. Behind the reverse proxy the scheme this process
 * sees is not the one the phone used, and the host is what tells two sites apart.
 */
export function crossSiteWrite(req: IncomingMessage): boolean {
  const method = (req.method ?? "").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site.trim().toLowerCase() !== "same-origin") return true;
  const origin = req.headers["origin"];
  if (typeof origin !== "string") return false;
  try {
    return new URL(origin).host.toLowerCase() !== (req.headers.host ?? "").trim().toLowerCase();
  } catch {
    return true;
  }
}

/**
 * `WASGEHT_CLIENT_IP_HEADER`: the request header that carries the visitor's address, or null.
 *
 * Behind a CDN the last hop in `x-forwarded-for` is the CDN's own address, shared by everybody
 * who comes in through it, and one person's wrong codes would lock all of them out. The CDN names
 * the visitor in a header of its own (Cloudflare: `cf-connecting-ip`). Off unless set: without
 * such a CDN in front, that header is whatever the caller wrote.
 */
export function clientIpHeaderFrom(raw: string | undefined): string | null {
  const name = (raw ?? "").trim().toLowerCase();
  if (name === "") return null;
  if (/^[a-z0-9-]+$/.test(name)) return name;
  console.error(`[limits] WASGEHT_CLIENT_IP_HEADER ${JSON.stringify(name)} is not a header name; ignoring it.`);
  return null;
}

const CLIENT_IP_HEADER = clientIpHeaderFrom(process.env["WASGEHT_CLIENT_IP_HEADER"]);

/**
 * Who is asking, as far as a per-caller limit needs to know: the address in the configured header
 * (`clientIpHeaderFrom`), else the LAST address in `x-forwarded-for`, else the socket's peer.
 *
 * The last hop, not the first, because the first is whatever the caller chose to write: a proxy
 * appends the address it was connected from and passes the rest along. In the documented
 * deployment the reverse proxy is the only thing in front of this process on the https address
 * (`docs/deployment.md`), so the last entry is the peer the proxy saw and a client cannot choose it.
 *
 * It is NOT proof against a caller on the home network who reaches the published plain-http
 * port directly: that caller can write any header. Use it to share a limit out fairly, never to
 * authorise anything; a limit keyed on it needs a ceiling across all callers as well.
 */
export function clientAddress(req: IncomingMessage, header: string | null = CLIENT_IP_HEADER): string {
  const named = header === null ? "" : String(req.headers[header] ?? "").trim();
  if (isIP(named) !== 0) return named;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => hop !== "");
  return forwarded.at(-1) ?? req.socket?.remoteAddress ?? "unknown";
}
