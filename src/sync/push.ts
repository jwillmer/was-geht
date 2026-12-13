import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

import type { Db } from "../db/index.ts";
import { userVersion } from "../db/index.ts";
import { USER_AGENT } from "../lib/http.ts";
import { rowDigest, rowKey } from "./apply.ts";
import { listMedia, mediaPath, mediaRoot } from "./media.ts";
import { repairTags } from "../pipeline/stages/tags-repair.ts";
import type { TableSpec } from "./tables.ts";
import { SYNC_TABLES } from "./tables.ts";
import type { WireRow } from "./wire.ts";
import { encodeValue, keyString, ROW_BATCH_BYTES, SYNC_PROTOCOL, SYNC_PROTOCOL_HEADER } from "./wire.ts";

/**
 * The laptop half: read the corpus, work out what the deployment is missing, send only that.
 *
 * This is the replacement for shipping a seed inside the image. The seed could only ever land in
 * an EMPTY volume — `db/seed.ts` refuses a populated one, because overwriting would destroy the
 * visit history — so a deployment that had been used for a week could never be given a newer
 * corpus at all. Here the corpus arrives table by table, the family's tables are not in the
 * conversation, and the pictures follow.
 *
 * IT IS SAFE TO RUN TWICE, AND SAFE TO KILL. Every step is a set difference computed fresh from
 * what both sides currently hold, so a run that dies at 60% resumes by simply being run again;
 * the second run asks for what is still different and finds that it is 40%. Nothing is
 * remembered between runs on either side.
 *
 * WHAT IT COSTS. The first push is the whole corpus — roughly 34 MB of rows, of which 23 MB is
 * `outing_embedding`, plus about 500 MB of renditions. Every push after that is the digest census
 * (a couple of megabytes of keys, gzipped to a fraction) plus whatever actually changed, which
 * after a normal pipeline run is a few hundred rows and a few dozen pictures.
 */

export type PushOptions = {
  /** The base address of the deployment, e.g. `https://wohin.example`. */
  to: string;
  token: string;
  db: Db;
  /** Defaults to the same derivation the server makes: `dirname(WASGEHT_DB)/media`. */
  mediaDir?: string;
  /** A subset of table names, for a targeted repair. Everything by default. */
  only?: readonly string[];
  /** Send the renditions too. On by default; `--no-media` is for a quick corpus-only push. */
  media?: boolean;
  /** Remove what the laptop no longer holds. On by default. */
  prune?: boolean;
  /** Override the server's refusal to remove a large fraction of a table. */
  forcePrune?: boolean;
  onProgress?: (line: string) => void;
};

export type TablePush = {
  table: string;
  /** Rows the deployment already had, byte for byte. */
  unchanged: number;
  sent: number;
  removed: number;
  removal: string;
};

export type PushReport = {
  tables: TablePush[];
  media: { held: number; uploaded: number; bytes: number; removed: number };
};

/**
 * How many rendition uploads are in flight at once.
 *
 * Four, matching the lane count `photos:store` settled on, and for a related reason: one at a
 * time wastes the round trip on a 40 KB file, and thirty at a time turns a home upload into a
 * queue nobody can interrupt. There is no politeness budget here — the far end is our own
 * container — so this is purely about not saturating the link the family also browses over.
 */
const UPLOAD_LANES = 4;

/** Below this a gzip costs more CPU than it saves bytes on a LAN. */
const GZIP_FLOOR_BYTES = 4_096;

class PushFailed extends Error {}

async function post(
  opts: PushOptions,
  route: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const packed = payload.length >= GZIP_FLOOR_BYTES ? gzipSync(payload) : null;

  const res = await fetch(new URL(route, opts.to), {
    method: "POST",
    headers: {
      "user-agent": USER_AGENT,
      authorization: `Bearer ${opts.token}`,
      [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL),
      "content-type": "application/json",
      "accept-encoding": "gzip",
      ...(packed ? { "content-encoding": "gzip" } : {}),
    },
    body: packed ?? payload,
    // Generous: a first push sends 2 MB batches over a home upload, and a `plan` for `poi` makes
    // the container digest 46 000 rows before it answers.
    signal: AbortSignal.timeout(300_000),
  });
  return await answer(res, route);
}

async function answer(res: Response, route: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A proxy error page, or the app shell — both mean the request never reached the endpoint.
    throw new PushFailed(`${route}: ${res.status} ${res.statusText} (${text.slice(0, 120)})`);
  }
  if (!res.ok) {
    const detail = typeof parsed["error"] === "string" ? parsed["error"] : res.statusText;
    if (res.status === 404) {
      throw new PushFailed(
        `${route}: 404 — the deployment has no sync endpoint. Set WASGEHT_SYNC_TOKEN there `
        + "(long and random) and restart the container.",
      );
    }
    if (res.status === 401) {
      throw new PushFailed(`${route}: 401 — the token this push presented was not accepted.`);
    }
    if (res.status === 409) {
      throw new PushFailed(`${route}: ${detail}`);
    }
    throw new PushFailed(`${route}: ${res.status} ${detail}`);
  }
  return parsed;
}

/**
 * Everything one table needs, read once.
 *
 * The whole table is held in memory as wire rows so the `needed` answer can be served from it
 * without a second query. That is 46 000 rows for `poi` and 23 MB of vectors for
 * `outing_embedding` — real, and unremarkable next to what a harvest stage holds on the same
 * laptop. It would be a different judgement on the container, which is why the container's side
 * of the same comparison keeps only keys and digests.
 */
function readTable(db: Db, spec: TableSpec): { census: unknown[][]; rows: Map<string, WireRow> } {
  const cols = spec.columns.map((c) => `"${c}"`).join(", ");
  const where = spec.corpusFilter ? ` WHERE ${spec.corpusFilter}` : "";
  const census: unknown[][] = [];
  const rows = new Map<string, WireRow>();

  for (
    const row of db.prepare(`SELECT ${cols} FROM "${spec.name}"${where}`).iterate() as Iterable<
      Record<string, unknown>
    >
  ) {
    const key = rowKey(spec, row);
    const wire = spec.columns.map((c) => encodeValue(row[c]));
    rows.set(keyString(key), wire);
    census.push([...key, rowDigest(spec, row)]);
  }
  return { census, rows };
}

/** Split rows into requests small enough to stay under the body cap. */
function batches(rows: WireRow[]): WireRow[][] {
  const out: WireRow[][] = [];
  let current: WireRow[] = [];
  let size = 0;
  for (const row of rows) {
    const bytes = JSON.stringify(row).length;
    if (current.length > 0 && size + bytes > ROW_BATCH_BYTES) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(row);
    size += bytes;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export async function pushCorpus(opts: PushOptions): Promise<PushReport> {
  const say = opts.onProgress ?? ((line: string) => console.log(line));

  /**
   * The handshake, before anything is read or sent.
   *
   * A schema mismatch is the failure this exists to prevent: the column lists in `tables.ts` are
   * written against one `user_version`, and a laptop one migration ahead would send a column the
   * container has no place for — discovering it halfway through the third table, with two
   * already applied. Refusing here costs one request.
   */
  const hello = await post(opts, "/api/sync/hello", {});
  if (hello["protocol"] !== SYNC_PROTOCOL) {
    throw new PushFailed(
      `the deployment speaks sync protocol ${String(hello["protocol"])} and this laptop speaks `
      + `${SYNC_PROTOCOL}. Deploy the current image before pushing.`,
    );
  }
  const mine = userVersion(opts.db);
  if (hello["schema"] !== mine) {
    throw new PushFailed(
      `schema mismatch: this database is at user_version ${mine}, the deployment at `
      + `${String(hello["schema"])}. Deploy the current image (it migrates on boot) and try again.`,
    );
  }

  const wanted = opts.only ? new Set(opts.only) : null;
  const specs = SYNC_TABLES.filter((s) => wanted === null || wanted.has(s.name));
  if (wanted) {
    for (const name of wanted) {
      if (!SYNC_TABLES.some((s) => s.name === name)) {
        throw new PushFailed(`${name} is not a corpus table this push carries`);
      }
    }
  }

  // The laptop re-derives clustering's tags BEFORE it reads a row, with the same function the
  // server runs after the push. Both ends then hold the same derived tags: the push cannot carry
  // stale ones over a repaired server even for a moment, and a repeat push sends nothing for
  // `outing` or `outing_tag`. A failure stops the push before anything is sent.
  try {
    const { stats } = repairTags(opts.db, { apply: true });
    say(
      `  tags re-derived    ${stats.changedOutings}/${stats.outings} outings changed, `
      + `${stats.tagsRemoved} removed, ${stats.tagsAdded} added`,
    );
  } catch (err) {
    throw new PushFailed(
      `re-deriving tags on this laptop failed, nothing was sent: ${(err as Error).message}`,
    );
  }

  const report: PushReport = {
    tables: [],
    media: { held: 0, uploaded: 0, bytes: 0, removed: 0 },
  };

  for (const spec of specs) {
    const { census, rows } = readTable(opts.db, spec);
    const plan = await post(opts, "/api/sync/plan", { table: spec.name, census });
    const needed = (plan["needed"] ?? []) as WireRow[];

    let sent = 0;
    const payload = needed.map((k) => rows.get(keyString(k))).filter((r): r is WireRow => !!r);
    for (const batch of batches(payload)) {
      const done = await post(opts, "/api/sync/rows", { table: spec.name, rows: batch });
      sent += Number(done["applied"] ?? 0);
    }

    let removed = 0;
    if ((opts.prune ?? true) && spec.removal !== "keep") {
      const result = await post(opts, "/api/sync/prune", {
        table: spec.name,
        keys: census.map((e) => e.slice(0, spec.key.length)),
        ...(opts.forcePrune ? { force: true } : {}),
      });
      removed = Number(result["removed"] ?? 0);
    }

    report.tables.push({
      table: spec.name,
      unchanged: census.length - needed.length,
      sent,
      removed,
      removal: spec.removal,
    });
    say(
      `  ${spec.name.padEnd(18)} ${String(census.length).padStart(6)} rows`
      + `  ${String(sent).padStart(6)} sent`
      + `  ${String(removed).padStart(5)} ${spec.removal === "retire" ? "retired" : "removed"}`,
    );
  }

  if (opts.media ?? true) {
    const root = opts.mediaDir ?? mediaRoot();
    const held = await listMedia(root);
    report.media.held = held.length;

    /**
     * The manifest goes in chunks and the removal list does not.
     *
     * A chunked manifest is safe because asking "do you have these?" is a pure question — a chunk
     * that never arrives simply means those files are not offered this time. A chunked REMOVAL
     * list is not safe in the same way: a chunk that never arrives is indistinguishable from a
     * file the laptop deleted, and the container would delete it. So the removal carries every
     * name at once, which is about 165 KB for 5 500 pictures.
     */
    const MANIFEST_CHUNK = 2_000;
    const missing: string[] = [];
    for (let i = 0; i < held.length; i += MANIFEST_CHUNK) {
      const answerFor = await post(opts, "/api/sync/media/manifest", {
        files: held.slice(i, i + MANIFEST_CHUNK).map((f) => [f.name, f.bytes]),
      });
      missing.push(...((answerFor["missing"] ?? []) as string[]));
    }
    say(`  media              ${String(held.length).padStart(6)} files  ${missing.length} missing`);

    /**
     * One controller across all four lanes, so a failure stops the command rather than merely
     * reporting it.
     *
     * `Promise.all` rejects on the first failure, but the other three lanes go on holding a
     * `fetch` with a two-minute timeout and the process cannot exit until they settle — so the
     * push prints "failed" and then appears to hang for two minutes. Aborting cancels them at
     * once, and `allSettled` below is what lets the FIRST failure be the one reported rather than
     * whichever abort happened to reject first.
     */
    const stop = new AbortController();
    let done = 0;
    const lanes = await Promise.allSettled(
      Array.from({ length: Math.min(UPLOAD_LANES, missing.length) }, async (_, lane) => {
        for (let i = lane; i < missing.length; i += UPLOAD_LANES) {
          if (stop.signal.aborted) return;
          const name = missing[i] as string;
          const path = mediaPath(root, name);
          if (path === null) continue;
          const body = await readFile(path);
          try {
            const res = await fetch(
              new URL(`/api/sync/media/blob?name=${name}&bytes=${body.length}`, opts.to),
              {
                method: "POST",
                headers: {
                  "user-agent": USER_AGENT,
                  authorization: `Bearer ${opts.token}`,
                  [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL),
                  "content-type": "image/webp",
                },
                body,
                signal: AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]),
              },
            );
            await answer(res, `media/blob ${name}`);
          } catch (err) {
            stop.abort();
            throw err;
          }
          report.media.uploaded += 1;
          report.media.bytes += body.length;
          done += 1;
          if (done % 250 === 0) say(`    ${done}/${missing.length} pictures`);
        }
      }),
    );
    const failure = lanes.find((l) => l.status === "rejected");
    // A killed push is finished by running it again: the manifest diff on the next run asks only
    // for the pictures that are still missing, so nothing uploaded so far is wasted.
    if (failure) throw failure.reason as Error;

    if (opts.prune ?? true) {
      const result = await post(opts, "/api/sync/media/prune", {
        names: held.map((f) => f.name),
        ...(opts.forcePrune ? { force: true } : {}),
      });
      report.media.removed = Number(result["removed"] ?? 0);
    }
  }

  return report;
}
