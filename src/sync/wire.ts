import { createHash } from "node:crypto";

/**
 * What travels between the laptop and the container, and the rules it obeys.
 *
 * The push is a ONE-WAY replication of the corpus: the laptop is the sole author of every
 * corpus row and of every corpus id, and the container is the sole author of everything the
 * family writes. Nothing here ever travels the other way. That asymmetry is what makes the
 * whole thing tractable — there is no merge, no vector clock and no conflict resolution,
 * because there is never a second writer for the same row.
 *
 * THE ONE SHAPE THIS PROTOCOL HAS, used for both tables and pictures:
 *
 *   1. the client sends a CENSUS — every key it holds, plus a digest of that row
 *   2. the server answers with the subset it does not already have, byte for byte
 *   3. the client sends only those
 *   4. the client sends the bare key list again and the server removes what is not in it
 *
 * Step 1 is what turns a 57 MB corpus into a few kilobytes on the second push, and step 4 is
 * what lets a picture the family should no longer see actually disappear. Both are complete
 * in a single request per table, deliberately: a census that arrives in chunks cannot drive a
 * removal, because a chunk that never arrives is indistinguishable from a row that was deleted.
 *
 * Everything is idempotent. Every write is an upsert on a stable key and every removal is
 * computed from a set difference, so running the same push twice changes nothing the second
 * time, and a push that dies halfway is repaired by running it again rather than by cleaning
 * anything up.
 */

/**
 * Bumped when the wire shape changes incompatibly. `hello` refuses a mismatch outright.
 *
 * 1 -> 2: not the shape, the MEANING of one column. `outing.status` used to be applied as sent;
 * it is now negotiated in `tables.ts` against the family's own tables, so that a
 * `published -> candidate` demotion is refused on a card somebody has visited, snoozed, put on a
 * list or answered a question about. The first push carrying the held-back-for-no-summary
 * demotions was 501 rows wide, and applied by a container without that rule it would have taken
 * cards off the deck out from under whoever had claimed them. Nothing in the payload says which
 * rule the far end will apply, so the version number has to: an old container answers 1, and the
 * push stops at the handshake instead of halfway through `outing`.
 *
 * 2 -> 3: ownership, not shape. The deployment now harvests its own Termine every night
 * (`WASGEHT_EVENTS_REFRESH`), so `event` and `pipeline_run` left the push, and `image` carries
 * only pictures that are not an event's. A protocol-2 laptop would still send its events keyed
 * on its own ids — overwriting fresh Termine with other ones under the same id, moving
 * bookmarks onto the wrong Termin — and would delete the deployment's event pictures. So the
 * client now STATES its protocol on every request (`SYNC_PROTOCOL_HEADER`) and the deployment
 * refuses one that does not match. A protocol-2 laptop states none, and is refused at `hello`.
 *
 * 3 -> 4: the deployment now RE-DERIVES clustering's payoff and theme tags (and `look_at_only`)
 * after `outing_tag` is pruned, so what it shows follows its own rule rather than whatever rule
 * the laptop last ran. The wire shape is unchanged; this is the "what the container does with a
 * row it receives" change `docs/deployment.md` says must bump the number.
 */
export const SYNC_PROTOCOL = 4;

/** The header a client states its protocol in, on every request. */
export const SYNC_PROTOCOL_HEADER = "x-wasgeht-sync-protocol";

/**
 * The cap on any JSON request body, before AND after decompression.
 *
 * Both, because a gzipped body is the client's chance to spend 40 KB of our bandwidth on 8 GB
 * of our memory. `zlib` enforces the second half for us via `maxOutputLength`.
 *
 * 8 MB is set by the largest census: `poi` holds 46 330 rows and `outing_poi` 42 902, which is
 * roughly 1.2 MB of keys and digests — so the cap is a factor of six above the biggest thing
 * that legitimately arrives, and far below anything that could hurt a container with 512 MB.
 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * The cap on one rendition upload. The widest file `photos:store` writes is a 1080px WebP at
 * roughly 300 KB, so this is an order of magnitude of headroom rather than a real limit.
 */
export const MAX_BLOB_BYTES = 4 * 1024 * 1024;

/**
 * How much JSON the client puts in one `rows` request.
 *
 * Below `MAX_BODY_BYTES` with room for the framing, and small enough that a batch is a
 * meaningful unit of progress: `outing_embedding` carries a 3 KB vector per row, so a batch is
 * a few hundred rows there and a few thousand everywhere else.
 */
export const ROW_BATCH_BYTES = 2 * 1024 * 1024;

/**
 * A value as it crosses the wire.
 *
 * SQLite has five storage classes and JSON has fewer, so BLOBs — `outing_embedding.vector`, and
 * nothing else today — are wrapped rather than mangled into a string. The wrapper is an object
 * with exactly one key, which no legitimate column value can be, so decoding is unambiguous.
 */
export type WireValue = null | number | string | { b64: string };

/** One row, as the columns of its table spec, in the spec's order. Never a keyed object. */
export type WireRow = WireValue[];

export class SyncRefused extends Error {
  readonly status: number;
  readonly detail: Record<string, unknown>;

  constructor(status: number, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "SyncRefused";
    this.status = status;
    this.detail = detail;
  }
}

const bad = (message: string): never => {
  throw new SyncRefused(400, message);
};

/** A value out of `node:sqlite`, on its way to JSON. */
export function encodeValue(v: unknown): WireValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" || typeof v === "string") return v;
  if (v instanceof Uint8Array) return { b64: Buffer.from(v).toString("base64") };
  // A bigint arrives only from `setReadBigInts`, which nothing in this project turns on, and a
  // boolean cannot come out of SQLite at all. Either would mean the schema changed under us,
  // and guessing at a representation is how two databases quietly stop agreeing.
  return bad(`cannot encode a ${typeof v} for the wire`);
}

/**
 * A value arriving from the network, back into something SQLite will bind.
 *
 * This is a parser for hostile input, not a cast. Anything that is not one of the four shapes
 * above is refused with a 400 rather than reaching a prepared statement.
 */
export function decodeValue(v: unknown): null | number | string | Uint8Array {
  if (v === null) return null;
  if (typeof v === "number") {
    // NaN and Infinity survive neither JSON nor SQLite; they can only be a client bug.
    if (!Number.isFinite(v)) return bad("a numeric value was not finite");
    return v;
  }
  if (typeof v === "string") return v;
  if (typeof v === "object" && !Array.isArray(v)) {
    const keys = Object.keys(v as object);
    const b64 = (v as { b64?: unknown }).b64;
    if (keys.length === 1 && keys[0] === "b64" && typeof b64 === "string") {
      const buf = Buffer.from(b64, "base64");
      // Buffer.from is famously forgiving: it drops anything that is not base64 rather than
      // refusing. Re-encoding and comparing is the cheap way to notice a value that was
      // corrupted in transit instead of writing the corruption into the corpus.
      if (buf.toString("base64") !== b64) return bad("a blob value was not valid base64");
      return new Uint8Array(buf);
    }
  }
  return bad("a value had a shape this protocol does not carry");
}

/** A whole row from the network, checked for arity against the spec that will consume it. */
export function decodeRow(raw: unknown, width: number): Array<null | number | string | Uint8Array> {
  if (!Array.isArray(raw)) return bad("a row was not an array");
  if (raw.length !== width) {
    return bad(`a row had ${raw.length} values where the table takes ${width}`);
  }
  return raw.map(decodeValue);
}

/**
 * A short fingerprint of one row, computed identically at both ends.
 *
 * It is a change detector, not a security boundary — the bearer token is the security
 * boundary — so twelve hex characters is ample: the comparison is per key, never across a
 * population, so there is no birthday problem to worry about. A collision would have to be a
 * deliberate second version of one specific row.
 *
 * The input is the JSON of the encoded values in the spec's column order, so both ends agree
 * as long as they agree on the spec, which `hello` checks by comparing schema versions.
 */
export function digestRow(row: WireRow): string {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex").slice(0, 12);
}

/** The identity of a row, as a string that can key a Map. */
export function keyString(values: WireRow): string {
  return JSON.stringify(values);
}

/**
 * A rendition file name, and nothing else.
 *
 * The same pattern `src/api/server.ts` matches `/media/` against, for the same reason: the name
 * is checked against a strict shape rather than joined to a directory and normalised
 * afterwards, so there is no traversal to get wrong. `photos-store.ts` is where the shape comes
 * from — `<stem>-<width>.webp`, the stem a hash of the source URL — and this file deliberately
 * does not import it, because that module pulls in `sharp` and the server has never loaded it.
 */
export const MEDIA_NAME = /^([0-9a-f]{8,40})-(\d{2,4})\.webp$/;

/** `9f3a…-480.webp` -> `9f/9f3a…-480.webp`, or null when the name is not one of ours. */
export function mediaRelPath(name: string): string | null {
  const m = MEDIA_NAME.exec(name);
  if (!m?.[1]) return null;
  return `${m[1].slice(0, 2)}/${name}`;
}
