import type { IncomingMessage, ServerResponse } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";

import type { Db } from "../db/index.ts";
import { userVersion } from "../db/index.ts";
import { applyRows, parseCensus, parseKeys, planTable, pruneTable } from "../sync/apply.ts";
import { repairTags } from "../pipeline/stages/tags-repair.ts";
import {
  deploymentStems, mediaRoot, missingMedia, parseManifest, parseNames, pruneMedia, storeMedia,
} from "../sync/media.ts";
import type { TableSpec } from "../sync/tables.ts";
import { SYNC_TABLES, specFor, verifySchema } from "../sync/tables.ts";
import type { SyncGate } from "../sync/token.ts";
import { bearerFrom, refusalLine, syncGateFrom, syncStartupLine, tokenAccepted } from "../sync/token.ts";
import {
  MAX_BLOB_BYTES,
  MAX_BODY_BYTES,
  SYNC_PROTOCOL,
  SYNC_PROTOCOL_HEADER,
  SyncRefused,
} from "../sync/wire.ts";

/**
 * The corpus push, as HTTP.
 *
 * WHY THIS EXISTS. The pipeline runs on the laptop and grows the corpus; the container
 * accumulates what the family writes. The only channel between them used to be the seed archive,
 * which `db/seed.ts` refuses to apply to a non-empty volume — correctly, because overwriting
 * would destroy the visit history, the one thing here that nothing can rebuild. So the two
 * databases forked permanently, and the image carried a copy of the content that was stale the
 * moment it was built. This is the channel that goes the other way round: the laptop pushes
 * CONTENT into the running deployment, and the deployment's own writing is never in the path.
 *
 * WHAT IT WILL AND WILL NOT TOUCH is settled in `sync/tables.ts`, by name, as an allowlist. A
 * table this file has never heard of is a 400 before any statement is prepared; the family's
 * tables are not merely unlisted, they are listed as forbidden and a test asserts the two lists
 * do not intersect.
 *
 * WIRING. One line in `src/api/server.ts`, and it belongs ABOVE the sign-in gate:
 *
 *     if (path.startsWith(SYNC_PREFIX)) { await routeSync(path, req, res, db); return; }
 *
 * Above the gate because this endpoint carries its own, stronger, credential and there is no
 * browser session on the far end — the client is a pipeline command, not a phone. It must not be
 * bounced to `/login`, and it must not become reachable merely because `WASGEHT_AUTH=off`.
 */

export const SYNC_PREFIX = "/api/sync/";

/** Read once at import, exactly as `authFromEnv` and `vapidFromEnv` are. */
export const syncGate: SyncGate = syncGateFrom(process.env);

/**
 * One line for the boot log, beside the push and sign-in lines `server.ts` already prints.
 *
 * Worth printing even when the answer is "off": a token that was set and is too short leaves the
 * endpoint disabled, and without this the only symptom is a push that says 404 on a machine
 * where somebody is certain they configured it.
 */
export const syncBootLine = (): string => syncStartupLine(syncGate);

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const accepts = String(res.req?.headers["accept-encoding"] ?? "").includes("gzip");
  // The plan answer for `poi` can be a megabyte of keys. Everything else here is a few hundred
  // bytes, hence the same floor `server.ts` uses rather than compressing unconditionally.
  if (accepts && payload.length >= 1_400) {
    const packed = gzipSync(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": packed.length,
      "content-encoding": "gzip",
      vary: "Accept-Encoding",
      "cache-control": "no-store",
    });
    res.end(packed);
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    "cache-control": "no-store",
  });
  res.end(payload);
};

/**
 * Read a request body, capped twice.
 *
 * Once on the bytes that arrive, and once on what they expand to. A gzipped body is otherwise an
 * invitation to spend forty kilobytes of the sender's bandwidth on gigabytes of this container's
 * memory, and the container has one household's worth of it.
 */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new SyncRefused(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks);
  if (String(req.headers["content-encoding"] ?? "").toLowerCase() !== "gzip") return raw;
  try {
    return gunzipSync(raw, { maxOutputLength: limit });
  } catch {
    throw new SyncRefused(413, "request body did not decompress within the limit");
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, MAX_BODY_BYTES);
  if (body.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SyncRefused(400, "body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof SyncRefused) throw err;
    throw new SyncRefused(400, "body was not valid JSON");
  }
}

/** The spec a request named, or a 400 that does not echo the name back into anything. */
function specOrRefuse(body: Record<string, unknown>): TableSpec {
  const spec = specFor(body["table"]);
  if (!spec) throw new SyncRefused(400, "unknown table");
  return spec;
}

/**
 * Everything under `/api/sync/`.
 *
 * The gate is a parameter with an environment-backed default so the tests can drive a known
 * token without reaching into `process.env` from three files at once.
 */
export async function routeSync(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  db: Db,
  gate: SyncGate = syncGate,
): Promise<void> {
  /**
   * Unconfigured means the route does not exist.
   *
   * Not 401, not 403: a 401 confirms to a stranger that there is a corpus endpoint here and
   * invites them to keep trying. `WASGEHT_AUTH=off` makes sign-in cease to exist in the same
   * way, and for the same reason.
   */
  if (!gate.on) {
    json(res, 404, { error: "not found" });
    return;
  }

  const presented = bearerFrom(req);
  if (!tokenAccepted(presented, gate.token)) {
    console.warn(refusalLine(path, presented, "bad or missing token"));
    json(res, 401, { error: "unauthorised" });
    return;
  }

  if (req.method !== "POST") {
    json(res, 405, { error: "POST only" });
    return;
  }

  try {
    refuseOtherProtocol(req);
    await handle(path, req, res, db);
  } catch (err) {
    if (err instanceof SyncRefused) {
      // Refusals are the client's problem and are told to it plainly: a push that is turned away
      // for a reason it cannot see is a push somebody debugs by guessing.
      console.warn(`[sync] ${path}: ${err.message}`);
      json(res, err.status, { error: err.message, ...err.detail });
      return;
    }
    throw err;
  }
}

/**
 * Refuse a client that speaks another protocol, on EVERY route, before anything is read.
 *
 * Up to protocol 2 only the client compared, at `hello`, so an old client could still be heard
 * by a newer deployment. Since 3 the deployment owns the events and an old laptop's push would
 * overwrite them, so the deployment has to be the one that says no. An old laptop sends no header
 * at all, and gets this message from `hello` as the reason its push failed.
 */
function refuseOtherProtocol(req: IncomingMessage): void {
  const raw = req.headers[SYNC_PROTOCOL_HEADER];
  const stated = Number(Array.isArray(raw) ? raw[0] : raw);
  if (stated === SYNC_PROTOCOL) return;
  const theirs = Number.isInteger(stated) && stated > 0 ? stated : 2;
  throw new SyncRefused(
    409,
    theirs < SYNC_PROTOCOL
      ? `this laptop speaks sync protocol ${theirs}${raw ? "" : " (it stated none)"} and the ` +
          `deployment speaks protocol ${SYNC_PROTOCOL}. Since protocol 3 the deployment harvests ` +
          `its own events, and an older push would overwrite them. Update this laptop's code ` +
          `(git pull) and push again.`
      : `this laptop speaks sync protocol ${theirs} and the deployment speaks protocol ` +
          `${SYNC_PROTOCOL}. Deploy the current image before pushing.`,
  );
}

/**
 * Recompute clustering's payoff and theme tags on the SERVER once a push has delivered them.
 *
 * `outing_tag` and `outing.look_at_only` are mirrored from the laptop, so a server that was
 * repaired once would be put back the next time a laptop with older tags pushed. Running the
 * repair here makes the server's tags always follow the rule this server runs, with nobody
 * having to remember a step. The hook is the `prune` of `outing_tag`: the push sends tables in
 * `SYNC_TABLES` order, so by then `poi`, `outing`, `outing_poi` and `outing_tag` have all
 * arrived. A `--no-prune` push never sends it; run `tags:repair --apply` by hand after one.
 *
 * Local and cheap (0.8 s on the real corpus, no network, no model), in its own transaction, and
 * it never fails the push: the reply has already been sent, and an error is logged with its
 * cause. Hand-set tags are untouched, as `repairTags` guarantees.
 */
function rederiveTagsAfterPush(db: Db): void {
  try {
    const { stats } = repairTags(db, { apply: true });
    console.log(
      `sync: tags re-derived after push — ${stats.changedOutings}/${stats.outings} outings changed, ` +
        `${stats.tagsRemoved} removed, ${stats.tagsAdded} added, ` +
        `look_at_only on ${stats.lookAtOnlyOn}, off ${stats.lookAtOnlyOff}`,
    );
  } catch (err) {
    console.error(`sync: re-deriving tags after push failed: ${(err as Error).message}`);
  }
}

async function handle(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  db: Db,
): Promise<void> {
  const route = path.slice(SYNC_PREFIX.length);

  /**
   * The handshake, and it is not a formality.
   *
   * The column lists in `tables.ts` are written against one schema version. A client one
   * migration ahead of the container would send a column the container does not have, and the
   * first batch would fail halfway through the push rather than before it. So both ends state
   * their `user_version` and the client refuses to start when they differ.
   */
  if (route === "hello") {
    verifySchema(db);
    json(res, 200, {
      ok: true,
      protocol: SYNC_PROTOCOL,
      schema: userVersion(db),
      tables: SYNC_TABLES.map((t) => t.name),
      media: mediaRoot(),
    });
    return;
  }

  if (route === "plan") {
    const body = await readJson(req);
    const spec = specOrRefuse(body);
    const { needed, surplus } = planTable(db, spec, parseCensus(spec, body["census"]));
    json(res, 200, { table: spec.name, needed, surplus });
    return;
  }

  if (route === "rows") {
    const body = await readJson(req);
    const spec = specOrRefuse(body);
    const applied = applyRows(db, spec, body["rows"]);
    json(res, 200, { table: spec.name, applied });
    return;
  }

  if (route === "prune") {
    const body = await readJson(req);
    const spec = specOrRefuse(body);
    const result = pruneTable(db, spec, parseKeys(spec, body["keys"]), {
      force: body["force"] === true,
    });
    json(res, 200, { table: spec.name, removal: spec.removal, ...result });
    if (spec.name === "outing_tag") rederiveTagsAfterPush(db);
    return;
  }

  if (route === "media/manifest") {
    const body = await readJson(req);
    const files = parseManifest(body["files"]);
    json(res, 200, { checked: files.length, missing: await missingMedia(mediaRoot(), files) });
    return;
  }

  if (route === "media/blob") {
    // The name is in the query rather than the body, because the body IS the file: a multipart
    // envelope would buy nothing here and cost a parser.
    const url = new URL(req.url ?? "/", "http://localhost");
    const name = url.searchParams.get("name") ?? "";
    const body = await readBody(req, MAX_BLOB_BYTES);
    // Absent is allowed; present and not a whole number is a client that thinks it said
    // something, and ignoring it would defeat the check it was asking for.
    const stated = url.searchParams.get("bytes");
    const expected = stated === null ? undefined : Number(stated);
    if (expected !== undefined && !Number.isInteger(expected)) {
      throw new SyncRefused(400, "bytes must be a whole number");
    }
    const bytes = await storeMedia(mediaRoot(), name, body, expected);
    json(res, 200, { stored: name, bytes });
    return;
  }

  if (route === "media/prune") {
    const body = await readJson(req);
    const protectedStems = deploymentStems(db);
    const result = await pruneMedia(mediaRoot(), parseNames(body["names"]), {
      force: body["force"] === true,
      protectedStems,
    });
    json(res, 200, result);
    return;
  }

  json(res, 404, { error: "not found" });
}
