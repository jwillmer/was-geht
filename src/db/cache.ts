import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { openDb } from "./index.ts";

/**
 * What is in `fetch_cache`, and what could go without costing anything that matters.
 *
 * The table has two jobs and only one of them is a cache. As a cache it is read through
 * `cachedFetch` with a TTL per caller — one day for the event harvesters, seven for detail
 * pages, a year for geocoding — so a row past its caller's TTL is already dead to it. As a
 * corpus it is read directly and offline by `wikipedia-repair`, `wikipedia-geo` and `denkmal`,
 * which re-derive answers from bodies already on disk rather than asking again.
 *
 * Those two jobs pull in opposite directions, so this refuses to guess. It reports, and it only
 * deletes what it is told to delete.
 *
 * Measured 2026-09-02, 12 792 rows, 665 MB: **429 MB of it is 551 Bing search-result pages** at
 * roughly 780 KB each, and another 97 MB is thirteen SPARQL answers, two of which are 48 MB and
 * 30 MB on their own. The Wikipedia and Commons bodies that the repair stages actually re-read
 * are 36 MB — five per cent of the table.
 *
 * What that asymmetry means, and why there is no default policy here:
 *
 * - **Bing pages are the cheap thing to drop.** Nothing mines them, and the pictures they lead
 *   to are `rights = 'unverified'` — the ones deleted before the app goes anywhere public.
 * - **Overpass and Wikidata are the expensive thing to drop.** They are small in number and
 *   enormous in effort: re-fetching them means putting a heavy query back on public
 *   infrastructure that asks us nicely not to. Size is the wrong reason to delete these.
 * - **Wikipedia and Commons bodies are cheap to keep.** 36 MB, and the repair stages would have
 *   to go back to the network without them.
 */

type Row = { url: string; fetched_at: string; bytes: number };

const day = 24 * 60 * 60 * 1000;
const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "(not a url)";
  }
};

export type CacheReport = {
  rows: number;
  bytes: number;
  byHost: Array<{ host: string; rows: number; bytes: number; oldestDays: number }>;
};

export function reportCache(db: DatabaseSync): CacheReport {
  const rows = db
    .prepare("SELECT url, fetched_at, LENGTH(body) AS bytes FROM fetch_cache")
    .all() as Row[];
  const now = Date.now();

  const seen = new Map<string, { rows: number; bytes: number; oldest: number }>();
  let bytes = 0;
  for (const r of rows) {
    bytes += r.bytes ?? 0;
    const h = hostOf(r.url);
    const at = Date.parse(r.fetched_at);
    const age = Number.isNaN(at) ? 0 : (now - at) / day;
    const e = seen.get(h) ?? { rows: 0, bytes: 0, oldest: 0 };
    e.rows += 1;
    e.bytes += r.bytes ?? 0;
    e.oldest = Math.max(e.oldest, age);
    seen.set(h, e);
  }

  return {
    rows: rows.length,
    bytes,
    byHost: [...seen]
      .map(([host, v]) => ({ host, rows: v.rows, bytes: v.bytes, oldestDays: v.oldest }))
      .sort((a, b) => b.bytes - a.bytes),
  };
}

export type PruneOptions = {
  /** Only rows from these hosts. Required: there is no "prune everything" shorthand. */
  hosts: readonly string[];
  /** Only rows older than this. 0 means any age. */
  olderThanDays?: number;
  /** Without this, nothing is deleted and the numbers are printed instead. */
  apply?: boolean;
};

export function pruneCache(db: DatabaseSync, opts: PruneOptions): { rows: number; bytes: number } {
  if (opts.hosts.length === 0) throw new Error("pruneCache needs at least one host");

  const cutoff = new Date(Date.now() - (opts.olderThanDays ?? 0) * day).toISOString();
  const all = db
    .prepare("SELECT url, fetched_at, LENGTH(body) AS bytes FROM fetch_cache WHERE fetched_at <= ?")
    .all(cutoff) as Row[];

  const doomed = all.filter((r) => opts.hosts.includes(hostOf(r.url)));
  const bytes = doomed.reduce((a, r) => a + (r.bytes ?? 0), 0);

  if (opts.apply) {
    const del = db.prepare("DELETE FROM fetch_cache WHERE url = ?");
    for (const r of doomed) del.run(r.url);
    // The pages are only handed back to the filesystem by a VACUUM; without it the file stays
    // exactly as large as it was and the whole exercise reads as a no-op.
    db.exec("VACUUM");
  }

  return { rows: doomed.length, bytes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const db = openDb();
  const hosts = args.filter((a) => !a.startsWith("--"));
  const apply = args.includes("--apply");
  const olderArg = args.find((a) => a.startsWith("--older-than="));
  const olderThanDays = olderArg ? Number(olderArg.split("=")[1]) : 0;

  if (hosts.length === 0) {
    const r = reportCache(db);
    console.log(`fetch_cache: ${r.rows} rows, ${mb(r.bytes)}\n`);
    console.log("      bytes     rows  oldest  host");
    for (const h of r.byHost.slice(0, 14)) {
      console.log(
        `${mb(h.bytes).padStart(11)} ${String(h.rows).padStart(8)}  ${
          `${h.oldestDays.toFixed(1)}d`.padStart(6)
        }  ${h.host}`,
      );
    }
    console.log(
      "\nNothing was deleted. Name the hosts to prune, and add --apply to mean it:\n"
        + "  npm run cache:prune -- www.bing.com\n"
        + "  npm run cache:prune -- www.bing.com --older-than=7 --apply\n"
        + "\nBefore you prune Overpass or Wikidata, read the note at the top of src/db/cache.ts:\n"
        + "they are small in number, enormous in effort, and size is the wrong reason to drop them.",
    );
  } else {
    const { rows, bytes } = pruneCache(db, { hosts, olderThanDays, apply });
    console.log(
      apply
        ? `deleted ${rows} rows, ${mb(bytes)} freed (from ${hosts.join(", ")})`
        : `would delete ${rows} rows, ${mb(bytes)} (from ${hosts.join(", ")}) — add --apply`,
    );
  }
  db.close();
}
