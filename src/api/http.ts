import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { LimitError } from "../core/limits.ts";

/**
 * How every route reads a request and answers one: JSON out, bodies and numbers in, and what a
 * request that cannot be answered gets instead.
 */

/**
 * A refusal, as a status and a sentence for the person holding the phone. Thrown from anywhere
 * below a route and answered in one place (`answerError`). It is an answer, not a fault, so it is
 * never logged; anything else that is thrown is a fault of ours.
 */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** The body went past its limit: `readRawBody`. */
export class BodyTooLarge extends HttpError {
  constructor() {
    super(413, "Die Anfrage ist zu groß.");
  }
}

/** The body arrived whole and is not a JSON object: `readJsonBody`. */
export class BodyUnreadable extends HttpError {
  constructor() {
    super(400, "Die Anfrage ist nicht lesbar.");
  }
}

/**
 * The one answer to anything a route threw.
 *
 * A fault says nothing to the caller but that it happened: a message out of SQLite is no use to
 * a parent and tells a stranger about our tables. The log gets the request and the error. Not
 * the query (search words), not the body, and not what `JSON.parse` says, because V8 quotes the
 * text it choked on. `err.stack` rather than the error itself, which would print its other
 * fields as well (`input`, of an address that would not parse).
 */
export function answerError(req: IncomingMessage, res: ServerResponse, err: unknown): void {
  if (err instanceof HttpError || err instanceof LimitError) {
    if (!res.headersSent) json(res, err.status, { error: err.message });
    else res.end();
    return;
  }
  const said = err instanceof SyntaxError
    ? `SyntaxError ${(err.stack ?? "").slice((err.stack ?? "").indexOf("\n    at "))}`
    : err instanceof Error ? (err.stack ?? err.message) : String(err);
  console.error(`request failed: ${req.method} ${(req.url ?? "").split("?")[0]} ${said}`);
  if (!res.headersSent) json(res, 500, { error: "Da ist etwas schiefgelaufen. Bitte gleich noch einmal versuchen." });
  else res.end();
}

/**
 * Below this, compression costs more than it saves — the packet was going to be one packet.
 */
export const GZIP_FLOOR_BYTES = 1_400;

/**
 * Every JSON answer, gzipped when the phone said it could take it.
 *
 * The static route has compressed its files since the beginning and the API never did, which is
 * backwards: `public/` is 352 KB fetched once and cached, while `/api/outings?limit=120` is the
 * payload the deck fetches on every open. Measured on the real corpus: the deck is 151.4 KB raw
 * and 20.9 KB gzipped, the calendar 138.4 KB and 26.6 KB, a corpus page 1 258 KB and 173 KB.
 * Roughly seven times, over home wifi, for three lines and a few milliseconds of CPU.
 *
 * `res.req` is how this reads `accept-encoding` without changing seventy call sites. Sync gzip
 * is deliberate: the largest answer here costs a few milliseconds on one household's server, and
 * making `json` async would put an unawaited promise at every one of those call sites.
 */
export const json = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const accepts = String(res.req?.headers["accept-encoding"] ?? "").includes("gzip");

  if (accepts && payload.length >= GZIP_FLOOR_BYTES) {
    const packed = gzipSync(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": packed.length,
      "content-encoding": "gzip",
      // The answer differs by request header, so anything caching it has to know that.
      vary: "Accept-Encoding",
      "cache-control": "no-store",
    });
    res.end(packed);
    return;
  }

  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    vary: "Accept-Encoding",
    "cache-control": "no-store",
  });
  res.end(payload);
};

/**
 * A request body as bytes, at most `maxBytes` of it; past that, `BodyTooLarge`.
 *
 * Just past the limit the rest is read and dropped rather than the stream torn down, so the
 * caller gets its answer (413) instead of a reset connection mid-upload. Nothing past it is
 * kept, and an upload far past it (another `maxBytes`) is cut off: draining is a courtesy to
 * an honest client, not an invitation to stream gigabytes.
 */
export function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
      else if (size > 2 * maxBytes) {
        reject(new BodyTooLarge());
        req.destroy();
      }
    });
    req.on("end", () => (size > maxBytes ? reject(new BodyTooLarge()) : resolve(Buffer.concat(chunks))));
    // A phone that lost its network halfway: nobody is left to answer, and it is no fault of ours.
    const gone = () => reject(new HttpError(400, "Die Anfrage kam nicht vollständig an."));
    req.on("error", gone);
    req.on("close", gone);
  });
}

/** The body as a JSON object, `{}` when there is none. */
export async function readJsonBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BodyUnreadable();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BodyUnreadable();
  return parsed as Record<string, unknown>;
}

/** The address a request asks for. `//` and a Host header nobody could have are no address. */
export function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  } catch {
    throw new HttpError(400, "Diese Adresse ist ungültig.");
  }
}

/** One decoded piece of an address; `%zz` is no address either. */
export function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    throw new HttpError(400, "Diese Adresse ist ungültig.");
  }
}

/**
 * Numeric query parameters, checked: absent ones are left out, and anything else that is not a
 * number is refused. `?days=1e400` is Infinity to JavaScript and an error in SQLite, and so is
 * half a row; only the drive time may have a fraction.
 */
export function numberParams<K extends string>(q: URLSearchParams, names: readonly K[]): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = {};
  for (const name of names) {
    const raw = q.get(name);
    if (raw === null || raw === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new HttpError(400, `„${name}“ muss eine Zahl sein.`);
    if (name !== "maxDrive" && !Number.isSafeInteger(n)) throw new HttpError(400, `„${name}“ muss eine ganze Zahl sein.`);
    out[name] = n;
  }
  return out;
}

/** Whether an `If-None-Match` header names this ETag. A proxy that packs a file writes `W/` in front of its mark. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  const bare = (tag: string): string => tag.trim().replace(/^W\//, "");
  return header !== undefined && header.split(",").some((t) => bare(t) === "*" || bare(t) === bare(etag));
}
