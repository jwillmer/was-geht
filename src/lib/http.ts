import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";

export const USER_AGENT =
  "was-geht/0.1 (+https://github.com/jwillmer/was-geht)";

export const urlHash = (url: string, body = ""): string =>
  createHash("sha256").update(`${url}\n${body}`).digest("hex").slice(0, 32);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type FetchOptions = {
  /** POST body. Included in the cache key, so different queries cache separately. */
  body?: string;
  headers?: Record<string, string>;
  /** Skip the cache and refetch. */
  force?: boolean;
  /** How long a cached response stays fresh. Default 30 days — upstream data moves slowly. */
  maxAgeMs?: number;
  retries?: number;
  timeoutMs?: number;
};

const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** The fresh cache row for this request, or undefined. The one place freshness is decided. */
function freshRow(
  db: Db,
  url: string,
  opts: FetchOptions,
): { body: string; status: number } | undefined {
  if (opts.force) return undefined;
  const row = db
    .prepare("SELECT body, status, fetched_at FROM fetch_cache WHERE url_hash = ?")
    .get(urlHash(url, opts.body ?? "")) as
    | { body: string; status: number; fetched_at: string }
    | undefined;
  if (!row) return undefined;
  const maxAge = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const at = Date.parse(row.fetched_at);
  // An unreadable timestamp is a MISS, and has to be said out loud: the inline code this
  // replaced got it from `NaN < maxAge` being false, and the sign flip here would have made
  // `NaN >= maxAge` false too — turning an undatable row into a permanent hit that never
  // refetches. Only `nowIso()` writes this column today, so it is the next writer this
  // guards against, not the current one.
  if (Number.isNaN(at) || Date.now() - at >= maxAge) return undefined;
  return { body: row.body, status: row.status };
}

/**
 * Would `cachedFetch` answer this from the cache, without asking the network?
 *
 * Every other source in the pipeline waits its polite gap AFTER the call, on `!res.cached`,
 * and so pays nothing on a re-run. Overpass cannot: its gap is a floor between REQUESTS, so
 * it has to wait before it knows. It asks this instead. Sharing `freshRow` with
 * `cachedFetch` is the point — a probe that disagreed with the fetch about what "fresh"
 * means would either sleep for nothing or skip a gap it owed.
 */
export const isCached = (db: Db, url: string, opts: FetchOptions = {}): boolean =>
  freshRow(db, url, opts) !== undefined;

/**
 * Fetch with a persistent on-disk cache and polite retries.
 *
 * Every remote read in the pipeline goes through here. The cache is what makes stages
 * resumable: a run that dies halfway costs nothing to restart, and the ~700 fan-out
 * searches are never paid for twice.
 */
export async function cachedFetch(
  db: Db,
  url: string,
  opts: FetchOptions = {},
): Promise<{ body: string; status: number; cached: boolean }> {
  const key = urlHash(url, opts.body ?? "");

  const hit = freshRow(db, url, opts);
  if (hit) return { ...hit, cached: true };

  const retries = opts.retries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      // Overpass and the state services throttle hard; back off generously.
      await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
    }
    try {
      const res = await fetch(url, {
        method: opts.body ? "POST" : "GET",
        headers: { "user-agent": USER_AGENT, ...opts.headers },
        ...(opts.body === undefined ? {} : { body: opts.body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();

      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`${res.status} from ${url}`);
        continue;
      }

      db.prepare(
        `INSERT INTO fetch_cache (url_hash, url, fetched_at, status, body)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(url_hash) DO UPDATE SET
           fetched_at = excluded.fetched_at,
           status     = excluded.status,
           body       = excluded.body`,
      ).run(key, url, nowIso(), res.status, text);

      return { body: text, status: res.status, cached: false };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`fetch failed after ${retries + 1} attempts: ${url}`, { cause: lastErr });
}
