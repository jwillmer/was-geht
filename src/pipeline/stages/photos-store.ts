import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import type { Db } from "../../db/index.ts";
import { USER_AGENT } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Bring the photographs into the house.
 *
 * Until this stage every picture on every card was a hotlink. The phone opened the Umkreis
 * list and made fifty requests to upload.wikimedia.org, img.oastatic.com, spielplatztreff.de
 * and a dozen municipal CMSes, one per row, every time. Two things are wrong with that.
 *
 * IT LEANS ON STRANGERS' SERVERS FOR OUR CONVENIENCE. None of those hosts agreed to serve this
 * household's calendar. Wikimedia can carry it and says so; a Gemeinde's Typo3 install being
 * hit fifty times because someone scrolled a list did not consent to anything. Fetching each
 * file ONCE, ever, and serving our own copy is the polite shape, and it is the shape that
 * still works when their URL moves or their CDN blocks a referrer.
 *
 * AND IT WAS SLOW, measured rather than assumed:
 *
 *     tier              distinct URLs   mean bytes fetched
 *     wikimedia                 1 732   225 KB   (already a 960px Commons thumbnail)
 *     web                       1 345   560 KB
 *     destination_one              15   905 KB   (one at 1 357 KB)
 *     press                         5   originals, no content-length; multi-MB
 *
 * A list row shows the picture 96 px wide and was downloading a 900 KB original for it. This
 * stage renders each source once into two WebP widths and the row asks for the small one.
 *
 * WHAT IT DOES NOT DO. It does not change `rights`, and storing a local copy does not make an
 * unverified picture any more ours: the file is a private cache of something we were allowed
 * to look at, exactly like the browser cache it replaces. `DELETE FROM image WHERE rights =
 * 'unverified'` still says what it always said, and `photos:store --prune` deletes the files
 * no image row points at any more — run the two together and the purge is complete.
 *
 * It also never touches `url`. The remote address stays on the row as provenance and as the
 * fallback the client uses for anything not yet stored, so a half-finished run degrades to
 * exactly today's behaviour rather than to broken pictures.
 */

/** Where the renditions live. Under the data volume, so they survive an image rebuild. */
export const mediaDir = (): string =>
  process.env.WASGEHT_MEDIA
  ?? join(dirname(resolve(process.env.WASGEHT_DB ?? "data/was-geht.db")), "media");

/**
 * The two widths, and why two.
 *
 * 480 is a list row and a deck thumbnail on a 3× phone; 1080 is the hero at full bleed on the
 * same phone. A third size in between saves nothing worth the disk, and going above 1080 is
 * spending bytes on pixels the screen cannot show.
 */
export const WIDTHS = [480, 1080] as const;

/** `data/media/9f/9f3a…-480.webp`, addressed by a hash of the source URL. */
export const renditionPath = (stem: string, width: number): string =>
  join(mediaDir(), stem.slice(0, 2), `${stem}-${width}.webp`);

/** The stem stored in `image.local_path`, and the one the client puts in a URL. */
export const stemFor = (url: string): string =>
  createHash("sha1").update(url).digest("hex").slice(0, 20);

export type StoreStats = {
  considered: number;
  alreadyStored: number;
  fetched: number;
  stored: number;
  bytesIn: number;
  bytesOut: number;
  fetchFailed: number;
  /** Gave up because the host kept saying 429. Counted apart so a run cannot look clean. */
  throttled: number;
  notAnImage: number;
  tooLarge: number;
  pruned: number;
};

export const emptyStoreStats = (): StoreStats => ({
  considered: 0,
  alreadyStored: 0,
  fetched: 0,
  stored: 0,
  bytesIn: 0,
  bytesOut: 0,
  fetchFailed: 0,
  throttled: 0,
  notAnImage: 0,
  tooLarge: 0,
  pruned: 0,
});

/**
 * Refuse anything that is not a raster photograph before it reaches the decoder.
 *
 * By the FIRST BYTES, not by the content-type, and that is the whole point. The header lies in
 * both directions. The Freilichtmuseum Beuren serves its press photographs from a
 * `/download/?file=` endpoint as `application/octet-stream` with a `Content-Disposition:
 * attachment` — a perfectly ordinary JPEG that a content-type gate threw away, and it threw
 * away exactly the five pictures the museum published of itself. In the other direction, an SVG
 * is a program and libvips will run parts of it, and nothing stops a server labelling one
 * `image/png`.
 *
 * A magic number is the file saying what it is. It costs the first eight bytes to read.
 */
function sniff(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;               // JPEG
  if (b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return true;       // PNG
  if (b.subarray(0, 4).toString("latin1") === "GIF8") return true;               // GIF
  if (b.subarray(0, 4).toString("latin1") === "RIFF"
      && b.subarray(8, 12).toString("latin1") === "WEBP") return true;           // WebP
  // AVIF and HEIF both sit in an ISO-BMFF box whose type is at byte 4.
  if (b.subarray(4, 8).toString("latin1") === "ftyp") return true;
  return false;
}

/** 25 MB. Larger than any legitimate press JPEG and small enough to decode without care. */
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;

type Row = { url: string; local_path: string | null };

/**
 * How long to wait before asking a host that just said 429 again.
 *
 * Per host, not global: one throttled CDN must not stall the other sixty-five servers, and
 * `upload.wikimedia.org` alone accounts for more than half the corpus. The first full run
 * learned this the expensive way — 1 183 of 3 060 pictures came back as `429 Too Many
 * Requests` with an HTML body, and the stage had no retry at all, so it reported them as
 * failures and moved on. A stage that cannot tell "no" from "not right now" throws away half
 * the corpus and says it finished.
 */
/**
 * The earliest moment we may speak to each host again, and how sorry we currently are.
 *
 * Measured against upload.wikimedia.org on 2026-09-02, because the stage had been sitting at
 * 0.5 s of CPU for eleven minutes without writing a file: three back-to-back requests are served
 * normally, and the fourth returns `429` with a 1 966-byte HTML body and **`Retry-After: 1`**.
 *
 * That header is the trap. Waiting the second it asks for and then resuming at full speed simply
 * earns another 429, so a stage that believes the header makes four attempts per picture, fails
 * all four, and grinds through a thousand pictures storing none of them — while reporting them
 * as throttled rather than as a mistake of its own. The fix is not a longer retry, it is not
 * arriving in a burst in the first place.
 *
 * So `PACE_MS` is the floor between two requests to one host, and `penalty` is what a 429 adds
 * on top of it: it doubles on each refusal and halves on each success, so the stage finds the
 * host's actual tolerance instead of guessing it once.
 */
const PACE_MS = 1_200;

/**
 * Hosts whose tolerance was measured rather than assumed.
 *
 * `upload.wikimedia.org` is the whole argument. It serves this stage's request shape happily and
 * then, without warning, answers `429` with `Retry-After: 1` — and honouring that header is what
 * turned 1 183 pictures into a run that stored none of them. Measured three times on 2026-09-02,
 * ten requests per trial, same request shape as the stage:
 *
 *     gap 4 000 ms → 10/10 served (in a ten-request trial; it does not hold over hundreds)
 *     gap 3 000 ms →  6-7/10
 *     gap 2 000 ms →  2/10
 *     gap 1 200 ms →  1/10
 *
 * Four seconds survived a ten-request trial and did not survive a thousand: over a long run the
 * stage settled into a clean 429/200 oscillation, paying two requests for every picture stored.
 * The penalty it was carrying at the moment of each success — 2 000 ms on top of a 4 500 ms
 * pace — is the host telling us the sustainable gap directly, so 6 500 ms is that answer written
 * down. One request per picture instead of two. The stage
 * runs once per picture in the lifetime of the project; the phone is served from disk afterwards.
 * Do not lower this because a run felt slow — lower it only after measuring again, and record
 * what came back.
 */
const HOST_PACE_MS: Record<string, number> = {
  "upload.wikimedia.org": 6_500,
  "commons.wikimedia.org": 6_500,
};

const paceFor = (host: string): number => HOST_PACE_MS[host] ?? PACE_MS;

/** The rendition width to ask Commons for. The same one the rest of the corpus already holds. */
const COMMONS_THUMB_PX = 960;

/**
 * What to FETCH for a stored URL, which is not always the stored URL itself.
 *
 * `upload.wikimedia.org` refuses to serve original files to this client and serves the rendered
 * thumbnails without complaint. Measured 2026-09-02, six pairs, same host, same user agent, same
 * 4.5 s pace, alternating between the two paths:
 *
 *     /wikipedia/commons/thumb/7/7c/NAME.jpg/960px-NAME.jpg   6/6 → 200
 *     /wikipedia/commons/7/7c/NAME.jpg                        6/6 → 429, 2 256-byte body, ~70 ms
 *
 * The refusal is instant and identical every time, which is what distinguishes it from the rate
 * limiting elsewhere in this file: it is a policy, not a budget, and waiting does not help. 119
 * of the 1 170 unfetched Wikimedia pictures were stored as original URLs, and each of them was
 * costing four attempts and up to two minutes of patience before being written off as
 * "throttled" — which is how a policy nobody had noticed came to look like a busy server.
 *
 * The stored `image.url` is NOT rewritten. It is the credit, it is what `photos:licences` and
 * the source page agree on, and the rendition stem is derived from it so a re-run finds the same
 * files. Only the request changes.
 */
export function fetchUrlFor(url: string): string {
  const m = /^(https:\/\/upload\.wikimedia\.org\/wikipedia\/[^/]+)\/([0-9a-f])\/([0-9a-f]{2})\/([^/?#]+)$/
    .exec(url);
  if (!m) return url;
  const [, base, one, two, name] = m;
  // A thumbnail of a thumbnail is not a thing; the pattern above cannot match a /thumb/ path
  // because of the two hex directory segments, so this only ever rewrites an original.
  return `${base}/thumb/${one}/${two}/${name}/${COMMONS_THUMB_PX}px-${name}`;
}
const PENALTY_START_MS = 2_000;
/**
 * The penalty is a short extra pause on top of an already-measured pace, not a second rate
 * limiter. Capping it at 30 s and halving it only on success made the run oscillate at a
 * 34-second gap and store six pictures in seven minutes: once the ceiling is high enough to
 * dominate the base pace, the base pace stops being what governs the run.
 */
const PENALTY_MAX_MS = 12_000;
/**
 * How long one picture may spend waiting before we give up on it and move on.
 *
 * A 429 must not cost an attempt. The refusal comes back in 22 ms, so a stage that spends one of
 * four attempts on it burns through its budget without ever having been slow enough to be
 * served — which is exactly how 1 183 pictures came back "throttled" while the host was in fact
 * answering 200 to anyone who waited three seconds. Attempts count real failures; being told to
 * wait just means waiting, up to this deadline.
 */
const PATIENCE_MS = 120_000;

const nextAt = new Map<string, number>();
const penalty = new Map<string, number>();

/** Wait until this host is willing to hear from us, then book the slot after that. */
async function pace(host: string): Promise<void> {
  const now = Date.now();
  const at = nextAt.get(host) ?? 0;
  if (at > now) await wait(at - now);
  nextAt.set(host, Math.max(now, at) + paceFor(host) + (penalty.get(host) ?? 0));
}

/** A refusal: back off harder, and push the next slot out by the whole penalty. */
function refused(host: string, retryAfterMs: number): void {
  const next = Math.min(PENALTY_MAX_MS, Math.max(PENALTY_START_MS, (penalty.get(host) ?? 0) * 2));
  penalty.set(host, next);
  nextAt.set(host, Date.now() + Math.max(retryAfterMs, next));
}

/** A success: give the penalty back gradually, so one bad minute does not slow the whole run. */
function forgiven(host: string): void {
  const now = penalty.get(host) ?? 0;
  if (now <= 0) return;
  // Quartered, not halved. The base pace is the measured answer; the penalty exists to get back
  // to it quickly after a refusal, not to become the new pace.
  penalty.set(host, now <= 500 ? 0 : Math.floor(now / 4));
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Fetch one picture, honouring a host that asks us to slow down.
 *
 * `Retry-After` when the host sends one, exponential backoff when it does not. Four attempts,
 * because the failures observed were bursts rather than a standing refusal.
 */
async function fetchImage(url: string, stats: StoreStats): Promise<Buffer | null> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    stats.notAnImage += 1;
    return null;
  }

  const ATTEMPTS = 4;
  const deadline = Date.now() + PATIENCE_MS;
  for (let attempt = 0; attempt < ATTEMPTS; ) {
    if (Date.now() > deadline) break;
    await pace(host);

    let res: Response;
    try {
      res = await fetch(fetchUrlFor(url), {
        headers: { "user-agent": USER_AGENT, accept: "image/*" },
        signal: AbortSignal.timeout(60_000),
        redirect: "follow",
      });
    } catch {
      // A timeout or a dead host. Worth one more try, but not four.
      attempt += 1;
      if (attempt >= 2) {
        stats.fetchFailed += 1;
        return null;
      }
      await wait(1_500);
      continue;
    }

    // WASGEHT_TRACE=1 prints one line per answer. This is not debug litter that survived: it
    // is the only thing that settled an hour of guessing. The stage looks identical from the
    // outside whether the host is refusing every request, whether the run never started because
    // a killed run still held the lock, or whether the pictures are simply slow — and the
    // summary only prints at the end, which is exactly when you no longer need it.
    if (process.env["WASGEHT_TRACE"]) {
      console.log(
        `  [trace] ${res.status} ${host} attempt=${attempt} penalty=${penalty.get(host) ?? 0}`,
      );
    }
    if (res.status === 429 || res.status >= 500) {
      // `Retry-After` is treated as a floor and nothing more. Wikimedia answers this stage with
      // `Retry-After: 1`, and one second is exactly long enough to be refused again.
      const stated = Number(res.headers.get("retry-after"));
      const floor = Number.isFinite(stated) && stated > 0 ? Math.min(30_000, stated * 1000) : 0;
      refused(host, floor);
      continue;
    }

    if (!res.ok) {
      stats.fetchFailed += 1;
      return null;
    }

    forgiven(host);

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_SOURCE_BYTES) {
      stats.tooLarge += 1;
      return null;
    }
    if (!sniff(buf)) {
      // Count the bytes even though the picture is refused. A run that reports 0 MB downloaded
      // while refusing a thousand pictures is hiding the only number that would have shown the
      // 429 bodies for what they were.
      stats.bytesIn += buf.length;
      stats.notAnImage += 1;
      return null;
    }
    return buf;
  }

  stats.throttled += 1;
  return null;
}

/**
 * One rendition of one picture: `width` wide at most, EXIF orientation applied, every byte of
 * metadata (EXIF, GPS, XMP, ICC) dropped — sharp writes none unless asked to. Shared with
 * `core/submissions.ts`, so an approved upload is rendered exactly like a harvested picture.
 */
export const encodeRendition = (body: Buffer, width: number): Promise<Buffer> =>
  sharp(body, { animated: false })
    // `withoutEnlargement` matters: half the `web` tier is already small, and blowing a
    // 320px municipal thumbnail up to 1080 produces a bigger file that looks worse.
    .resize({ width, withoutEnlargement: true, fit: "inside" })
    .rotate() // honour EXIF orientation, then drop the metadata below
    .webp({ quality: width > 720 ? 78 : 72 })
    .toBuffer();

/**
 * One source URL into two files, or a reason it produced none.
 *
 * Returns the stem on success. Everything it can refuse, it refuses before decoding.
 */
async function storeOne(url: string, stats: StoreStats, force = false): Promise<string | null> {
  const stem = stemFor(url);

  // The files ARE the cache. A run that dies halfway costs only what it had not reached.
  // `force` skips the cache rather than merely widening the row selection: without this the
  // flag documented as "re-fetch and re-encode" re-encoded nothing after a WIDTHS or quality
  // change, and said it had succeeded.
  const have = force
    ? [false]
    : await Promise.all(
      WIDTHS.map((w) => stat(renditionPath(stem, w)).then(() => true, () => false)),
    );
  if (have.every(Boolean)) {
    stats.alreadyStored += 1;
    return stem;
  }

  const got = await fetchImage(url, stats);
  if (!got) return null;
  const body = got;

  stats.fetched += 1;
  stats.bytesIn += body.length;

  try {
    for (const width of WIDTHS) {
      const out = renditionPath(stem, width);
      await mkdir(dirname(out), { recursive: true });
      const encoded = await encodeRendition(body, width);
      await writeFile(out, encoded);
      stats.bytesOut += encoded.length;
    }
  } catch {
    // A truncated download or a format libvips will not read. Leave `local_path` NULL and the
    // card keeps hotlinking — degraded, not broken.
    stats.notAnImage += 1;
    return null;
  }

  stats.stored += 1;
  return stem;
}

export type StoreOptions = {
  limit?: number;
  /** Re-fetch and re-encode even where both renditions already exist. */
  force?: boolean;
  /** Delete rendition files no image row points at any more. */
  prune?: boolean;
  onProgress?: (done: number, total: number) => void;
};

export async function storePhotos(db: Db, opts: StoreOptions = {}): Promise<StoreStats> {
  const runId = startRun(db, "photos-store");
  const stats = emptyStoreStats();

  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT url, local_path FROM image
          WHERE url IS NOT NULL AND url LIKE 'http%'
            -- Nobody is shown an unverified picture, so there is no reason to copy one.
            AND rights <> 'unverified'
            ${opts.force ? "" : "AND local_path IS NULL"}
          ORDER BY url`,
      )
      .all() as Row[];

    const work = opts.limit ? rows.slice(0, opts.limit) : rows;
    stats.considered = work.length;

    // Grouped by host and walked one host at a time inside each group, so a town's CMS gets a
    // steady trickle rather than fifty parallel connections. Different hosts run together,
    // because they have entirely separate rate budgets — the same reasoning as the lanes.
    const byHost = new Map<string, Row[]>();
    for (const r of work) {
      let host: string;
      try {
        host = new URL(r.url).hostname;
      } catch {
        stats.notAnImage += 1;
        continue;
      }
      const group = byHost.get(host);
      if (group) group.push(r);
      else byHost.set(host, [r]);
    }

    const write = db.prepare("UPDATE image SET local_path = ? WHERE url = ?");
    let done = 0;

    const hosts = [...byHost.values()];
    const LANES = 4;
    await Promise.all(
      Array.from({ length: Math.min(LANES, hosts.length) }, async (_, lane) => {
        for (let i = lane; i < hosts.length; i += LANES) {
          for (const row of hosts[i]!) {
            const stem = await storeOne(row.url, stats, opts.force ?? false);
            if (stem) write.run(stem, row.url);
            done += 1;
            opts.onProgress?.(done, work.length);
          }
        }
      }),
    );

    if (opts.prune) stats.pruned = await pruneOrphans(db);

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", { error: String(err), ...stats });
    throw err;
  }
}

/**
 * Delete rendition files no image row points at.
 *
 * This is the other half of the rights purge. `DELETE FROM image WHERE rights = 'unverified'`
 * removes the rows; without this the JPEGs would still be sitting on the disk, and "we deleted
 * them" would be a sentence that was true about the database and false about the machine.
 */
export async function pruneOrphans(db: Db): Promise<number> {
  const live = new Set(
    (db.prepare("SELECT DISTINCT local_path FROM image WHERE local_path IS NOT NULL").all() as
      Array<{ local_path: string }>).map((r) => r.local_path),
  );

  const root = mediaDir();
  let removed = 0;
  let shards: string[];
  try {
    shards = await readdir(root);
  } catch {
    return 0;
  }
  for (const shard of shards) {
    let files: string[];
    try {
      files = await readdir(join(root, shard));
    } catch {
      continue;
    }
    for (const file of files) {
      const stem = /^([0-9a-f]+)-\d+\.webp$/.exec(file)?.[1];
      if (stem && live.has(stem)) continue;
      await rm(join(root, shard, file), { force: true });
      removed += 1;
    }
  }
  return removed;
}
