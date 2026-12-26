import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzip, gzipSync } from "node:zlib";
import { promisify } from "node:util";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ANON_USER_ID, DB_PATH, HOUSEHOLD_USER_ID, openDb } from "../db/index.ts";
import {
  addToCollection,
  collectionItems,
  countOutings,
  favouriteIds,
  listDiscarded,
  addVisit,
  CollectionConflict,
  createCollection,
  favouritesCollection,
  getOuting,
  listCollections,
  listOutings,
  metadata,
  removeFromCollection,
  snooze,
  textSearchMode,
  unsnooze,
  unsnoozeAll,
} from "../core/outings.ts";
import {
  discard,
  HARD_REASONS,
  OWNER_CORPUS_REASONS,
  type Reason,
  reopen,
  SOFT_REASONS,
  subjectKeys,
} from "../pipeline/exclusions.ts";
import { setFacts, WRITABLE_FACTS } from "../core/facts.ts";
import {
  createPerson,
  deletePerson,
  kidAgesFrom,
  listPeople,
  PersonError,
  updatePerson,
} from "../core/people.ts";
import { eventRange, getEvent, listEvents, listHosts } from "../core/events.ts";
import { MAX_TOWN_LENGTH } from "../core/town.ts";
import { normalizeName } from "../lib/geo.ts";
import { countLabel, HOST_KINDS } from "../core/hosts.ts";
import { getWeather } from "../core/weather.ts";
import { listWorthIt, type WorthItWeather } from "../core/worth-it.ts";
import { semanticSearch } from "../core/semantic.ts";
import { addBookmark, bookmarkedIds, listBookmarks, removeBookmark } from "../core/bookmarks.ts";
import { b64u, vapidFromEnv } from "../push/crypto.ts";
import {
  KINDS,
  type Kind,
  listSubscriptions,
  setToggles,
  subscribe,
  SubscriptionError,
  unsubscribe,
} from "../push/subscriptions.ts";
import { startScheduler, todaysNotifications } from "../push/schedule.ts";
import { refreshSettingsFromEnv, startEventsRefresh } from "../pipeline/events-schedule.ts";
import { backupSettingsFromEnv } from "../pipeline/backup.ts";
import { adminEmailsFromEnv, attentionWebhookFromEnv, notifyAdmins } from "../pipeline/attention.ts";
import { fanOut } from "../push/send.ts";
import { GuestImportError, importGuest } from "../core/guest-import.ts";
import {
  approve,
  createSubmission,
  type Licence,
  listMine,
  listPending,
  MAX_UPLOAD_BYTES,
  previewPath,
  type RefusalReason,
  reject,
  SubmissionRefused,
  withdraw,
} from "../core/submissions.ts";
import { clientAddress, crossSiteWrite, requestIsSecure, requestOrigin } from "./origin.ts";

const db = openDb();
import {
  authFromEnv,
  beginFlow,
  completeFlow,
  endSession,
  flowCookie,
  openSession,
  SignInError,
  deniedCookie,
  redirect,
  sessionCookie,
  type Viewer,
  viewerFor,
} from "./auth.ts";
import { cookieFrom, renewedCookie, SESSION_COOKIE } from "./auth.ts";
import { DEVICE_COOKIE, clearDeviceCookie, deviceCookie, pairingFailureLimit, redeem } from "./devices.ts";
import { anonMay, deviceMay } from "./routes.ts";
import {
  assistKeyCreate,
  assistKeyRevoke,
  householdJoin,
  householdLeave,
  householdView,
  inviteCancel,
  inviteCreate,
  invitePreview,
  memberRemove,
  type Answer,
} from "./household-api.ts";
import { routeSync, SYNC_PREFIX, syncBootLine, syncGate } from "./sync.ts";
import { assistGateFrom, bearerFrom, MIN_SYNC_TOKEN_LENGTH, readGateFrom, tokenAccepted } from "../sync/token.ts";
import {
  ASSIST_WRITES,
  ASSIST_WRITES_PER_HOUR,
  assistWrite,
  isAssistWrite,
  keyedRateLimiter,
  rateLimiter,
  withHousehold,
} from "./assist.ts";
import { assistScope, memberCount } from "../core/household.ts";
import { checkText, LimitError, MAX_NOTE_LENGTH } from "../core/limits.ts";
import { writeLimiter } from "./write-limit.ts";
import { sha256hex } from "./codes.ts";
import { parseSelection, selection } from "./auswahl.ts";
import { createDevice, DeviceError, listDevices, newPairing, revoke } from "./devices.ts";
import { parseInteractions, recentOpened, recordInteractions, RECENT_LIMIT } from "../core/interactions.ts";
import { bashRunner, mapFilesSettingsFromEnv, startMapFiles } from "./map-files.ts";
import { serveTiles } from "./tiles.ts";
import { VENDOR_FILES } from "./vendor.ts";
import { handlePublic, openReadOnlyDb } from "./public.ts";
import { handlePublicMcp } from "../mcp/public.ts";
import { dumpSettingsFromEnv } from "../pipeline/dumps.ts";

const PORT = Number(process.env.PORT ?? 8735);
const HOST = process.env.HOST ?? "0.0.0.0";
const PUBLIC_DIR = resolve(fileURLToPath(import.meta.url), "../../../public");
const SCRIPTS_DIR = resolve(fileURLToPath(import.meta.url), "../../../scripts");

/**
 * The rendition store `photos:store` writes into.
 *
 * Derived from the database path rather than configured separately, because the two must live
 * on the same volume: `data/` is the bind mount, and a media directory anywhere else would be
 * inside the image and would vanish on the next `--build`.
 */
const MEDIA_DIR = process.env.WASGEHT_MEDIA
  ?? join(dirname(resolve(process.env.WASGEHT_DB ?? "data/was-geht.db")), "media");

/**
 * The map tiles `scripts/tiles.sh` writes, next to the database for the same reason as
 * `MEDIA_DIR`: on the bind-mounted volume, so a refreshed file needs no image rebuild.
 */
const TILES_DIR = process.env.WASGEHT_TILES_DIR
  ?? join(dirname(resolve(process.env.WASGEHT_DB ?? "data/was-geht.db")), "tiles");

/**
 * Where this app is served from, as the phones see it.
 *
 * Read once from the environment rather than written into the manifest or the service worker,
 * because the domain is a deployment decision and appears in three places that must agree.
 * Nothing in the request path depends on it — deep links are relative and the service worker
 * resolves them against whatever origin is actually serving it, which is the only origin that
 * can be right. It is used to say out loud, at startup, whether push can work at all.
 */
const APP_ORIGIN = process.env.APP_ORIGIN ?? `http://localhost:${PORT}`;

/**
 * The open data (`/api/public/v1`, `/mcp`; ADR 0006), read through a connection that cannot
 * write. Opened once, after `openDb` above has created and migrated the file.
 */
const publicDb = openReadOnlyDb(DB_PATH);
/** Where the nightly dumps land; the same setting the scheduler writes with. */
const DUMP_DIR = dumpSettingsFromEnv().dir;

/**
 * The VAPID keypair, or null.
 *
 * Null is a supported state: the app runs, the notification screen says push is unavailable,
 * and nothing throws. A household that has not generated keys should not get a container that
 * refuses to start.
 */
const vapid = vapidFromEnv();

/**
 * Google sign-in, off unless `WASGEHT_AUTH=google`.
 *
 * Off is the default so that `pnpm api` on a laptop, the test suite and the container all keep
 * working with no credentials configured. `authFromEnv` throws rather than silently falling back
 * when the mode is `google` and a credential is missing — a server that believes it is locked and
 * is not is the one failure here worth refusing to boot over.
 */
const auth = authFromEnv(process.env, APP_ORIGIN);

/**
 * Read access for another service on the home network — the household's voice assistant asking
 * "was ist am Wochenende los?" — which has no browser and so no way through Google sign-in.
 *
 * `WASGEHT_READ_TOKEN`, under the sync token's rules (`sync/token.ts`): no default, at least 32
 * characters, compared in constant time, and too short means OFF with a line at boot rather than
 * a container that will not start. It is also off when it equals the sync token, because one
 * string for both would let the push credential read and the read credential push.
 *
 * It opens exactly `READ_ROUTES`, for GET, and the caller acts as the household — the identity
 * the app has when sign-in is off — so the household's snoozes and discards apply to it.
 */
const readGate = ((): { on: true; token: string } | { on: false; why: string } => {
  const gate = readGateFrom(process.env);
  if (gate.on && syncGate.on && gate.token === syncGate.token) return { on: false, why: "same-as-sync" };
  return gate;
})();

const READ_ROUTES: ReadonlySet<string> = new Set(["/api/events", "/api/outings", "/api/weather"]);

/** Whether this request is the read-token caller on one of its routes. Never logs the header. */
const readTokenCaller = (req: IncomingMessage, path: string): boolean =>
  readGate.on
  && req.method === "GET"
  && READ_ROUTES.has(path)
  && tokenAccepted(bearerFrom(req), readGate.token);

/**
 * The voice assistant's env key, `WASGEHT_ASSIST_TOKEN`: everything the read token opens, plus
 * exactly `ASSIST_WRITES` (`api/assist.ts`), as `HOUSEHOLD_USER_ID`. Same rules as the read token,
 * and off when it equals either other token — one string must never open two doors.
 *
 * With sign-in ON it only reads: nobody signed in sees what the sentinel writes, so its writes
 * are refused with a pointer to the household key (`assistKeyCaller`), which replaces it.
 */
const assistGate = ((): { on: true; token: string } | { on: false; why: string } => {
  const gate = assistGateFrom(process.env);
  if (gate.on && syncGate.on && gate.token === syncGate.token) return { on: false, why: "same-as-sync" };
  // Against the configured read token rather than `readGate`, which may itself be off.
  const read = readGateFrom(process.env);
  if (gate.on && read.on && gate.token === read.token) return { on: false, why: "same-as-read" };
  return gate;
})();

/** The assistant's routes: the read token's GETs and exactly `ASSIST_WRITES`. */
const assistRoute = (req: IncomingMessage, path: string): boolean =>
  (req.method === "GET" && READ_ROUTES.has(path)) || isAssistWrite(req.method, path);

/** Whether this request is the env assist caller on one of its routes. Never logs the header. */
const assistCaller = (req: IncomingMessage, path: string): boolean =>
  assistGate.on && assistRoute(req, path) && tokenAccepted(bearerFrom(req), assistGate.token);

/** What the env assist token is told when sign-in is on and it tries to write. */
const ENV_ASSIST_WRITE_REFUSED = "Sprachassistent: bitte in den Einstellungen einen Haushalts-Schlüssel erstellen.";

/** The assistant acting for a household, by one of that household's keys. */
type AssistKeyViewer = { userId: number; householdId: number; via: "assist"; limitId: string };

/**
 * A household key (`assist_key`, Einstellungen › Haushalt › Sprachassistent) on one of the
 * assistant's routes, or null. The same routes as the env token and nothing more: no
 * `/api/household*`, no `/api/devices*`, nothing a person's session is for. Looked up by its
 * hash (`assistScope`), so no comparison of the key itself happens here; never logged.
 */
function assistKeyCaller(req: IncomingMessage, path: string): AssistKeyViewer | null {
  if (!assistRoute(req, path)) return null;
  const key = bearerFrom(req);
  if (key === undefined) return null;
  const scope = assistScope(db, key, new Date().toISOString());
  if (scope === null) return null;
  return { userId: scope.userId, householdId: scope.householdId, via: "assist", limitId: sha256hex(key) };
}

/**
 * Whether families may send photos, `WASGEHT_PHOTO_UPLOADS=on`. Off by default: the feature is
 * built but parked (decided 2026-12-11). Off, every `/api/photos/…` route answers 404, `/auth/me`
 * says `photoUploads: false`, and the app shows no photo button and no "Meine Fotos". Photos
 * already approved stay on their cards.
 */
/** Where the admins' notices also go, besides push (`WASGEHT_ATTENTION_WEBHOOK`). */
const ATTENTION_WEBHOOK = attentionWebhookFromEnv();

const PHOTO_UPLOADS = (process.env["WASGEHT_PHOTO_UPLOADS"] ?? "").trim().toLowerCase() === "on";

/**
 * The Google accounts that run this deployment, from `WASGEHT_ADMIN_EMAILS` (the same list that
 * gets the pipeline's attention pushes, `attention.ts`): comma-separated,
 * compared trimmed and lowercased, read the way `allowedEmailsFrom` (`auth.ts`) reads its list.
 * Read once at boot. Empty when unset.
 *
 * Needed because `is_owner` sits only on the `local:household` row, which no Google account ever
 * becomes (`openSession`): with sign-in on, without this list, nobody is in the owner household.
 * The addresses are never logged, only their count.
 */
const OWNER_EMAILS: readonly string[] = [
  ...new Set(
    (process.env["WASGEHT_ADMIN_EMAILS"] ?? "")
      .split(/[,;\s]+/)
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0),
  ),
];
for (const entry of OWNER_EMAILS) {
  if (entry.split("@").length !== 2) {
    console.warn(
      `[auth] WASGEHT_ADMIN_EMAILS entry ${JSON.stringify(entry)} is not an address. ` +
        "It will match nobody. Separate addresses with commas.",
    );
  }
}

/**
 * Whether this household is the owner's: the one the `is_owner` account belongs to, or one with
 * a member whose address is on `WASGEHT_ADMIN_EMAILS`. Its people curate (`curatorFor`): they
 * review uploaded photos and discard a place for everybody. It sees the same pictures as
 * everybody else. Read per request, like the
 * viewer's household itself, so a join or a removal takes effect on the next one. The address is
 * the one Google last vouched for (`email_verified`, refreshed at every sign-in).
 */
const ownerHouseholdQuery = db.prepare(
  `SELECT 1 FROM household_member m JOIN app_user u ON u.id = m.user_id
    WHERE m.household_id = ?
      AND (u.is_owner = 1${OWNER_EMAILS.length > 0 ? ` OR lower(u.email) IN (${OWNER_EMAILS.map(() => "?").join(", ")})` : ""})
    LIMIT 1`,
);
const ownerHousehold = (householdId: number): boolean =>
  ownerHouseholdQuery.get(householdId, ...OWNER_EMAILS) !== undefined;

/**
 * WHO SPEAKS FOR THE CORPUS — reviews uploaded photos, and discards a place for everybody:
 * sign-in off, or a PERSON in the owner household (`ownerHousehold`). Not
 * `viewer.isOwner` alone: that flag sits only on the `local:household` row, which no Google
 * account ever becomes (`openSession`), so with sign-in on it would leave nobody to curate.
 * Never a device or a token: a wall tablet and the voice assistant may not publish a photo or
 * retire a place for everybody.
 */
const curatorFor = (viewer: Viewer | null): boolean =>
  auth.mode === "off" || (viewer?.kind === "user" && ownerHousehold(viewer.householdId));

/** 30 writes an hour; see `rateLimiter`. The env token's own window. */
const assistLimit = rateLimiter(ASSIST_WRITES_PER_HOUR, 3_600_000);
/** The same 30 an hour, for each household key apart. */
const assistKeyLimit = keyedRateLimiter(ASSIST_WRITES_PER_HOUR, 3_600_000);
/** Failed pairing codes: 20 an hour per caller address, 1000 an hour in all. See `pairingFailureLimit`. */
const redeemFailureLimit = pairingFailureLimit();
/** Wrong household invite codes (preview and join together), the same limits, counted apart. */
const inviteFailureLimit = pairingFailureLimit();
/** Everything a signed-in account or its devices write. */
const accountWrites = writeLimiter();
/** Test notifications: 5 in ten minutes for each account. */
const pushTestLimit = keyedRateLimiter(5, 600_000);

const assistBootLine = (): string => {
  if (assistGate.on && auth.mode !== "off") {
    return "assist token: read routes only — sign-in is on, so the assistant writes with a household key (Einstellungen › Haushalt › Sprachassistent)";
  }
  if (assistGate.on) return `assist token: enabled for the read routes and ${ASSIST_WRITES.length} household writes`;
  if (assistGate.why === "too-short") {
    return `assist token: DISABLED — WASGEHT_ASSIST_TOKEN is shorter than ${MIN_SYNC_TOKEN_LENGTH} characters`;
  }
  if (assistGate.why === "same-as-sync" || assistGate.why === "same-as-read") {
    return "assist token: DISABLED — WASGEHT_ASSIST_TOKEN must differ from the read and sync tokens";
  }
  return "assist token: off";
};

const readBootLine = (): string => {
  if (readGate.on) return `read token: enabled for GET ${[...READ_ROUTES].join(", ")}`;
  if (readGate.why === "too-short") {
    return `read token: DISABLED — WASGEHT_READ_TOKEN is shorter than ${MIN_SYNC_TOKEN_LENGTH} characters`;
  }
  if (readGate.why === "same-as-sync") {
    return "read token: DISABLED — WASGEHT_READ_TOKEN must differ from WASGEHT_SYNC_TOKEN";
  }
  return "read token: off";
};

/**
 * Read-and-write JSON API over the same SQLite the pipeline and the MCP server use.
 *
 * Authentication is OPTIONAL and off by default. ADR 0003 chose none at all — one household on
 * one network, everyone who can reach it trusted — and that still describes a laptop running
 * `pnpm api`. `WASGEHT_AUTH=google` turns on Google sign-in for the deployed container, so a
 * second adult can have their own account and a test account can exist that is not the household.
 *
 * EVERY ROUTE BELOW IS SCOPED TO A VIEWER, and there is only the one path. With auth off the
 * viewer is `HOUSEHOLD_USER_ID` — the row migration 0023 backfilled the whole existing database
 * onto — so a laptop behaves precisely as it did before accounts existed, without a second set
 * of queries that mean "everybody". With auth on, the gate at the top of `route` has already
 * refused anything that arrived without a session, so `viewer` is settled by the time any
 * handler runs.
 */

/**
 * Below this, compression costs more than it saves — the packet was going to be one packet.
 */
const GZIP_FLOOR_BYTES = 1_400;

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
const json = (res: ServerResponse, status: number, body: unknown): void => {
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

/** The most `POST /api/guest/import` reads: a guest store at its row caps, with room to spare. */
const GUEST_IMPORT_MAX_BYTES = 2_000_000;

/** Thrown by `readJsonBody` past its limit, so a caller can answer 413 rather than 400. */
class BodyTooLarge extends Error {}

/**
 * A request body as bytes, at most `maxBytes` of it; past that, `BodyTooLarge`.
 *
 * Just past the limit the rest is read and dropped rather than the stream torn down, so the
 * caller gets its answer (413) instead of a reset connection mid-upload. Nothing past it is
 * kept, and an upload far past it (another `maxBytes`) is cut off: draining is a courtesy to
 * an honest client, not an invitation to stream gigabytes.
 */
function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
      else if (size > 2 * maxBytes) {
        reject(new BodyTooLarge("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => (size > maxBytes ? reject(new BodyTooLarge("body too large")) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
    req.on("close", () => reject(new Error("request closed before its body was read")));
  });
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) return {};
  return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
}

/** The licence query values of `POST /api/outings/:id/photos`, as `submissions.ts` spells them. */
const UPLOAD_LICENCES: Readonly<Record<string, Licence>> = {
  "CC-BY-SA-4.0": "CC BY-SA 4.0",
  "CC-BY-4.0": "CC BY 4.0",
  "CC0-1.0": "CC0 1.0",
};

/** The upload's Content-Type must say it is a picture; the bytes are sniffed again in the core. */
const UPLOAD_TYPES = /^image\/(jpeg|png|webp)\s*(;|$)/i;

/**
 * Each refusal of the photo routes as a status and the stable `reason` the front end reads.
 * Exhaustive on purpose: a reason added to the core is a compile error here until it has one.
 */
const PHOTO_REFUSALS: Readonly<Record<RefusalReason, { status: number; reason: string; error: string }>> = {
  consent: { status: 400, reason: "consent", error: "Bitte beide Bestätigungen setzen." },
  licence: { status: 400, reason: "licence", error: "Diese Lizenz wird nicht angeboten." },
  author: { status: 400, reason: "author", error: "Bitte einen Namen für die Nennung angeben." },
  not_an_image: { status: 400, reason: "type", error: "Nur JPEG-, PNG- oder WebP-Bilder." },
  unreadable: { status: 400, reason: "unreadable", error: "Das Bild ließ sich nicht lesen." },
  too_large: { status: 413, reason: "too_large", error: "Das Bild ist zu groß." },
  pending_cap: { status: 429, reason: "too_many", error: "Zu viele Fotos warten schon auf Prüfung." },
  outing: { status: 404, reason: "not_found", error: "Diesen Ort gibt es nicht." },
  not_found: { status: 404, reason: "not_found", error: "Dieses Foto gibt es nicht." },
  not_pending: { status: 409, reason: "not_pending", error: "Dieses Foto ist schon entschieden." },
  not_owner: { status: 403, reason: "not_owner", error: "Nur für die Betreiber." },
  not_yours: { status: 403, reason: "not_yours", error: "Das ist nicht dein Foto." },
};

/**
 * Uploads being read and re-encoded right now, in all and per account. Each holds up to twice
 * `MAX_UPLOAD_BYTES` in memory and a sharp decode on the CPU, and in public mode any Google
 * account may sign in: without a ceiling, a script could run the one process out of memory.
 * Not a rate limit (an honest phone sends one photo at a time and never meets it), a cap on
 * what is in flight at once.
 */
const UPLOADS_IN_FLIGHT_MAX = 4;
const UPLOADS_IN_FLIGHT_PER_USER = 1;
const uploadsInFlight = new Map<number, number>();
let uploadsInFlightTotal = 0;

/** The refusal for `reason`, answered from its table entry. */
function photoRefusal(res: ServerResponse, reason: RefusalReason): void {
  const r = PHOTO_REFUSALS[reason];
  json(res, r.status, { error: r.error, reason: r.reason });
}

/** A `SubmissionRefused` answered by its table entry; anything else goes on to the catch-all. */
function photoRefused(res: ServerResponse, err: unknown): void {
  if (!(err instanceof SubmissionRefused)) throw err;
  photoRefusal(res, err.reason);
}

const num = (v: string | null): number | undefined =>
  v === null || v === "" || Number.isNaN(Number(v)) ? undefined : Number(v);

/**
 * Numeric query parameters, checked: absent ones are left out, and anything that is not a finite
 * number is a sentence for a 400. `num` let `?days=1e400` through as Infinity, which reached
 * SQLite and came back as a 500 carrying its message.
 */
function numberParams<K extends string>(
  q: URLSearchParams,
  names: readonly K[],
): Partial<Record<K, number>> | string {
  const out: Partial<Record<K, number>> = {};
  for (const name of names) {
    const raw = q.get(name);
    if (raw === null || raw === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) return `${name} must be a number`;
    out[name] = n;
  }
  return out;
}

/** Longest `q=` the outings search accepts: a sentence, not a document for the local model. */
const MAX_QUERY_LENGTH = 200;

/**
 * The `town` query parameter, checked: absent or blank is no filter, like the other parameters;
 * too long, or nothing a place name could be made of, is a sentence for a 400. A town nothing
 * matches is NOT an error — it is an empty list, the honest answer to "was ist in Atlantis".
 */
function townParam(q: URLSearchParams): { town?: string } | string {
  const raw = q.get("town")?.trim() ?? "";
  if (raw === "") return {};
  if (raw.length > MAX_TOWN_LENGTH) return `town must be at most ${MAX_TOWN_LENGTH} characters`;
  if (normalizeName(raw) === "") return "town must name a place";
  return { town: raw };
}

/** How long the worth-it list waits for the weather before ranking without it. */
const WEATHER_WAIT_MS = 1500;

/**
 * The weather for `order=worth_it`: the reading `getWeather` gives (cached, never forced), or —
 * when the cache has expired and Bright Sky is slow — an unknown day after `WEATHER_WAIT_MS`, so
 * the tablet's list never waits on an upstream. The fetch carries on and fills the cache for
 * the next request; weather fit then simply moves nothing this once.
 */
async function weatherForRanking(): Promise<WorthItWeather> {
  const unknown: WorthItWeather = { rain_outlook: "unknown", wet_from: null, daylight: null, stale: false };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<WorthItWeather>((resolve) => {
    timer = setTimeout(() => resolve(unknown), WEATHER_WAIT_MS);
  });
  try {
    return await Promise.race([getWeather(db).catch(() => unknown), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `n` held inside [lo, hi]. For the read-token caller's limits; see `READ_ROUTES`. */
const clampTo = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/**
 * The roster's three write endpoints report failure by throwing, so the translation to a
 * status code lives in one place. Anything that is not a PersonError is a bug rather than a
 * bad request and is left to the 500 handler, which is where a bug belongs.
 */
function personFailed(res: ServerResponse, err: unknown): void {
  if (err instanceof PersonError) {
    json(res, err.status, { error: err.message });
    return;
  }
  throw err;
}

/**
 * The four toggles out of a request body, ignoring anything else it happens to carry.
 *
 * A whitelist rather than a pass-through: these names reach a SQL column list, and the set of
 * legal ones is fixed by the notification screen. Absent keys stay absent so a PATCH that
 * mentions one toggle does not silently reset the other three.
 */
function readToggles(raw: Record<string, unknown>): Partial<Record<Kind, boolean>> {
  const toggles: Partial<Record<Kind, boolean>> = {};
  for (const kind of KINDS) {
    if (typeof raw[kind] === "boolean") toggles[kind] = raw[kind];
  }
  return toggles;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  // MapLibre ships as modules only, and a module worker refuses any other type.
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  // Chrome ignores a manifest served as anything else, and the symptom is an app that simply
  // cannot be installed, with no error to explain why.
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const APP_SHELL = join(PUBLIC_DIR, "index.html");
/** `APP_ORIGIN` without a trailing slash, safe inside an HTML attribute. */
const ESCAPED_ORIGIN = APP_ORIGIN.replace(/\/+$/, "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** Serves the built front end, falling back to index.html so client routing works. */
async function serveStatic(
  url: URL,
  res: ServerResponse,
  {
    ifNoneMatch = "",
    acceptEncoding = "",
    shell = true,
  }: { ifNoneMatch?: string; acceptEncoding?: string; shell?: boolean } = {},
): Promise<boolean> {
  const requested = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  // An exact-match list of library files outside `public/`; see `src/api/vendor.ts`.
  const vendored = VENDOR_FILES.get(url.pathname);
  let filePath = vendored ?? join(PUBLIC_DIR, requested);
  if (!vendored && !filePath.startsWith(PUBLIC_DIR)) return false; // path traversal

  try {
    const info = await stat(filePath);
    if (info.isDirectory()) filePath = join(filePath, "index.html");
  } catch {
    // The single-page fallback: any path the router owns (`/heute`, `/liste/…`) is a file that
    // does not exist, and the app shell is the right answer for it.
    //
    // NOT while nobody is signed in. The gate lets a handful of paths through by prefix, and
    // `/fonts/` is one of them — so without this, `GET /fonts/anything` fell into this branch
    // and handed the whole application to a stranger at the public hostname. Measured: 200,
    // text/html, the shell. A miss stays a miss until there is a session.
    if (!shell) return false;
    filePath = join(PUBLIC_DIR, "index.html");
  }

  try {
    let body: Buffer = await readFile(filePath);
    // The share-preview tags need absolute addresses; see `public/index.html`.
    if (filePath === APP_SHELL) body = Buffer.from(body.toString("utf8").replaceAll("%APP_ORIGIN%", ESCAPED_ORIGIN));
    const type = MIME[extname(filePath)] ?? "application/octet-stream";
    // Content-addressed rather than mtime-based: a `docker compose up --build` rewrites every
    // mtime in the image and would invalidate the whole bundle on a build that changed one
    // stylesheet. The hash only changes when the bytes do.
    const etag = `"${createHash("sha1").update(body).digest("base64url")}"`;

    // `no-cache` means "ask before reusing", so the phone DOES ask — and until now the answer
    // was always the whole file again. 657 KB of unchanged JavaScript and CSS came back on
    // every visit, over the house wifi, to a device that already had all of it.
    if (ifNoneMatch === etag) {
      res.writeHead(304, { etag, "cache-control": cacheControl(filePath) });
      res.end();
      return true;
    }

    const headers: Record<string, string> = {
      "content-type": type,
      "cache-control": cacheControl(filePath),
      etag,
      // Two files with the same URL can now differ by encoding, and a cache that does not know
      // that will hand a gzipped body to a client that did not ask for one.
      vary: "Accept-Encoding",
    };

    // Only text, and only when it is big enough to be worth the CPU. The pictures are already
    // compressed formats — gzipping a PNG spends time to make it very slightly larger.
    if (COMPRESSIBLE.test(type) && body.length >= 1024 && /\bgzip\b/.test(acceptEncoding)) {
      const packed = await gzipAsync(body);
      headers["content-encoding"] = "gzip";
      res.writeHead(200, headers);
      res.end(packed);
      return true;
    }

    res.writeHead(200, headers);
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

const gzipAsync = promisify(gzip);

/** Text formats worth compressing. Deliberately not images, video or fonts. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)/;

/**
 * How long a file may be reused without asking again.
 *
 * There was no header here at all, which leaves it to the browser's heuristic — and to
 * whatever a reverse proxy in front decides on its own. Two things make that a real problem
 * rather than a tidiness one:
 *
 *   - `sw.js` IS THE PUSH CLIENT. A stale service worker keeps handling notifications with
 *     old code long after the container was rebuilt, and the symptom is not an error: it is
 *     notifications that quietly behave like last week's build.
 *   - `public/` is bind-mounted read-only precisely so editing a stylesheet is a page refresh
 *     rather than an image rebuild (see docker-compose.yml). A cached CSS file takes that
 *     away and replaces it with a confusing hard-refresh dance.
 *
 * `no-cache` does not mean "do not store" — it means "ask before reusing", which is the
 * correct trade for a household app on its own wifi where a conditional request costs
 * nothing. Pictures are the exception: the icons and photos do not change under a fixed
 * name, and they are the only things here big enough for caching to be worth anything.
 */
/**
 * The photographs, served from our own disk.
 *
 * `/media/<stem>-<width>.webp`, where the stem is a hash of the source URL and the file was
 * rendered once by `photos:store`. Two consequences make this the cheapest route in the app.
 *
 * IT IS IMMUTABLE. A different source URL is a different stem and a different width is a
 * different file, so a name never changes meaning. That earns `immutable` — the phone stops
 * revalidating entirely, where the rest of the bundle still asks and gets a 304.
 *
 * AND IT CANNOT REACH ANYTHING ELSE. The name is matched against a strict pattern rather than
 * being joined to a directory and checked afterwards; there is nothing to normalise, so there
 * is no traversal to get wrong.
 */
const MEDIA_NAME = /^([0-9a-f]{8,40})-(\d{2,4})\.webp$/;

async function serveMedia(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  /** Only renditions of a freely licensed picture: everybody outside the owner household. */
  freeImagesOnly: boolean,
): Promise<void> {
  const m = MEDIA_NAME.exec(path.slice("/media/".length));
  if (!m) {
    json(res, 404, { error: "not found" });
    return;
  }
  const [, stem, width] = m as unknown as [string, string, string];
  /**
   * The stem is a hash of the source URL (`photos-store.ts`), so one file can stand for several
   * image rows; it is served when ANY of them is free, which is what the card readers apply too
   * (each row's own `rights`). Answered with the same 404 as a file not stored yet, before the
   * disk is touched: a stranger learns nothing about which unverified pictures exist.
   */
  const free = db.prepare("SELECT 1 FROM image WHERE local_path = ? AND rights = 'free' LIMIT 1").get(stem) !== undefined;
  if (freeImagesOnly && !free) {
    json(res, 404, { error: "not stored" });
    return;
  }
  const file = join(MEDIA_DIR, stem.slice(0, 2), `${stem}-${width}.webp`);

  /**
   * A WEEK, NOT A YEAR, AND THE NAME IS NOT A PROMISE ABOUT THE BYTES.
   *
   * This used to send `max-age=31536000, immutable` under the claim that "a name never changes
   * meaning". It does. `stemFor` hashes the SOURCE URL, not the file — `src/sync/media.ts` says
   * so outright — and `photos:store --force` re-fetches and re-encodes into the same path. So
   * changing `WIDTHS` or the WebP quality and re-running it left every phone in the house
   * serving the old renditions for up to a year, with no way to clear them short of wiping site
   * data. `immutable` made it worse by forbidding revalidation even on a reload.
   *
   * A week still means the family fetches each picture roughly never, and it bounds being wrong
   * to a week instead of a year. The ETag now covers size and mtime, so once it does revalidate
   * the answer is about the bytes on disk rather than about the file's name.
   */
  // `private` for a picture that is not free: a shared cache in front of this process must never
  // hand the owner household's copy to a stranger.
  const CACHE = `${free ? "public" : "private"}, max-age=604800`;

  let info;
  try {
    info = await stat(file);
  } catch {
    // Not stored yet, or pruned. Answered BEFORE the 304 below on purpose: a phone holding the
    // old ETag for a file that has since been removed would otherwise be told "not modified"
    // forever and would render a broken image instead of falling back. The client holds the
    // remote URL and retries there, so this is a miss rather than a lost picture.
    json(res, 404, { error: "not stored" });
    return;
  }

  const etag = `"${stem}-${width}-${info.size}-${Math.trunc(info.mtimeMs)}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag, "cache-control": CACHE });
    res.end();
    return;
  }

  const body = await readFile(file);
  res.writeHead(200, {
    "content-type": "image/webp",
    "content-length": String(body.length),
    "cache-control": CACHE,
    etag,
  });
  res.end(body);
}

function cacheControl(filePath: string): string {
  const ext = extname(filePath);
  const pictures = [".png", ".jpg", ".webp", ".svg", ".ico"];
  return pictures.includes(ext) ? "public, max-age=86400" : "no-cache";
}

/**
 * What answers while nobody is signed in.
 *
 * Deliberately a list of exact paths and two prefixes rather than "anything static": the app
 * shell and the photographs are things this household would rather a stranger at
 * `https://wohin.<domain>` could not read, and a rule phrased as "everything under /public
 * unless…" is one that quietly gains holes.
 *
 * Most of it is what `public/login.html` actually pulls in: the stylesheet, its own script,
 * and the self-hosted faces `app.css` declares. Its favicon is a data: URI and needs nothing.
 * If the login page ever grows an asset, it belongs here too — a gated stylesheet does not
 * fail loudly, it renders the sign-in page unstyled.
 *
 * The manifest, the icons and the service worker are here for a different reason: the browser
 * fetches them itself, outside the page, and a manifest link carries no cookie unless it says
 * `crossorigin="use-credentials"`. Behind the gate they do not fail loudly either — the install
 * prompt simply never appears. They are safe to hand out: the manifest says no more than the
 * sign-in page title already does, and the icons are the app's own logo.
 *
 * The icons are named one by one rather than opened as an `/icons/` prefix, for the
 * reason the paragraph above gives. Three of them are what `manifest.webmanifest` asks for
 * the fourth is the badge `sw.js` names, and `share.png` is the link preview; another file dropped into `public/icons/` later
 * is not published to the internet by the act of putting it there.
 */
const PUBLIC_PATHS = new Set([
  "/login",
  "/app.css",
  "/js/login.js",
  "/healthz",
  "/manifest.webmanifest",
  "/sw.js",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/badge-96.png",
  "/icons/share.png",
  // Pairing a tablet, which has no session to get past the gate with. See `/koppeln` in `route`.
  "/koppeln",
  "/js/koppeln.js",
  // Joining a household: the invite link may be opened before signing in. See `/haushalt` in `route`.
  "/haushalt",
  "/js/haushalt.js",
  // Impressum, privacy notice and the open-data licence: the law wants them reachable by
  // anybody, signed in or not, public mode or not. See `LEGAL_PAGES`.
  "/impressum",
  "/datenschutz",
  "/daten",
]);
const PUBLIC_PREFIXES = ["/auth/", "/fonts/"];

/**
 * Judged on the path `serveStatic` will actually open, not on the one the request wrote.
 *
 * `/fonts/%2e%2e/js/app.js` arrives with a pathname that still starts with `/fonts/` — the URL
 * parser leaves a percent-encoded `..` alone — and `serveStatic` then decodes and normalises it
 * to `/js/app.js`. Two different answers to "which file is this" is exactly how a prefix rule
 * becomes a way round the gate, so both sides settle it the same way.
 */
const isPublicPath = (path: string): boolean => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false; // not a path we could serve either
  }
  // `normalize` yields backslashes on Windows, and the list is written in URL terms.
  const settled = normalize(decoded).replaceAll("\\", "/");
  return PUBLIC_PATHS.has(settled) || PUBLIC_PREFIXES.some((prefix) => settled.startsWith(prefix));
};

/**
 * The legal pages, by clean URL, and the operator details filled into them.
 *
 * The files hold placeholders only (`#op-name`, `#op-address`, `#op-email`); the real name,
 * address and e-mail come from `WASGEHT_OPERATOR_NAME`, `_ADDRESS` and `_EMAIL` so they are never
 * written into the repository. Read once at boot. Escaped, because they are text and not markup;
 * a newline in the address becomes a line break. An unset variable leaves the placeholder, which
 * says plainly that the detail is missing.
 */
const LEGAL_PAGES: Readonly<Record<string, string>> = {
  "/impressum": "impressum.html",
  "/datenschutz": "datenschutz.html",
  "/daten": "daten.html",
  // The file names too, so a link to the file itself does not show the bare placeholders.
  // They stay behind the gate (not in `PUBLIC_PATHS`); the clean URL is the public one.
  "/impressum.html": "impressum.html",
  "/datenschutz.html": "datenschutz.html",
  "/daten.html": "daten.html",
};

/** The clean URLs of `LEGAL_PAGES`; their trailing-slash forms are redirected here (`route`). */
const LEGAL_CLEAN_URLS: ReadonlySet<string> = new Set(Object.keys(LEGAL_PAGES).filter((p) => !p.endsWith(".html")));

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const OPERATOR: ReadonlyArray<{ id: string; html: string | null }> = [
  { id: "op-name", raw: process.env["WASGEHT_OPERATOR_NAME"] },
  { id: "op-address", raw: process.env["WASGEHT_OPERATOR_ADDRESS"] },
  { id: "op-email", raw: process.env["WASGEHT_OPERATOR_EMAIL"] },
].map(({ id, raw }) => {
  const value = (raw ?? "").trim();
  if (value === "") return { id, html: null };
  if (id === "op-email") return { id, html: guardedEmail(value) };
  // A `.env` file cannot hold a real newline in most tools, so a literal `\n` counts as one.
  const lines = value.split(/\r?\n|\\n/).map((l) => escapeHtml(l.trim()));
  return { id, html: lines.join("<br>") };
});

/**
 * The operator's address, readable and copyable for a person and awkward for an address
 * harvester, without a script (the legal pages carry none). No `mailto:` link, which is what
 * harvesters look for first; every character as a numeric entity, so the plain text "@" never
 * appears in the source; and a decoy inside the domain in a `hidden` span, which a browser
 * neither shows nor copies but a scraper that ignores markup reads as part of the address.
 */
function guardedEmail(address: string): string {
  const entities = (text: string) => [...text].map((c) => `&#${c.codePointAt(0)};`).join("");
  const at = address.lastIndexOf("@");
  if (at <= 0) return escapeHtml(address);
  return `${entities(address.slice(0, at))}&#64;<span hidden>keinspam.</span>${entities(address.slice(at + 1))}`;
}

/** With a name set and no postal address, the address line is left out rather than shown as missing. */
const DROP_ADDRESS = OPERATOR.some((o) => o.id === "op-name" && o.html !== null)
  && OPERATOR.some((o) => o.id === "op-address" && o.html === null);

/** A legal page with the operator details in place of the placeholders that have a value. */
function fillLegalPage(html: string): string {
  let out = DROP_ADDRESS ? html.replace(/\n?<span id="op-address">[^<]*<\/span>/g, "") : html;
  for (const { id, html: value } of OPERATOR) {
    if (value === null) continue;
    // A function, so a `$` in somebody's address is not read as a replacement pattern.
    out = out.replace(new RegExp(`(<span id="${id}">)[^<]*(</span>)`, "g"), (_m, open: string, close: string) =>
      `${open}${value}${close}`,
    );
  }
  return out;
}

/**
 * Whether a request with NO session may pass the gate as an anonymous guest (public mode).
 *
 * Only with `WASGEHT_PUBLIC=on`, and only for a request that carries no `Authorization` header
 * at all: a bearer is somebody claiming to be a token caller, and a refused one must still get
 * the 401 it always got (the household assistant's probe depends on telling "wrong token" from
 * "fine"). Not with a device cookie either: no live device reached here, so that tablet was
 * removed and goes back to `/koppeln` as before rather than quietly turning into a guest.
 *
 * `/api/` and `/auth/` go by `routes.ts`'s `anon` column, deny by default. `/media/` passes, and
 * `serveMedia` then hands a guest freely licensed pictures only. Everything else — pages, the
 * app shell, static assets, `/tiles/` — is the app itself and says nothing about any household.
 */
function guestMay(req: IncomingMessage, path: string): boolean {
  if (auth.publicMode !== true) return false;
  if (req.headers["authorization"] !== undefined) return false;
  if (cookieFrom(req.headers["cookie"], DEVICE_COOKIE) !== null) return false;
  if (path.startsWith("/api/") || path.startsWith("/auth/")) return anonMay(req.method, path);
  return true;
}

/**
 * "Your session ran out", said once (public mode only).
 *
 * A guest page load that still carries a session cookie nothing answers to is a person whose
 * session expired or was ended elsewhere. That load clears the dead cookie, so from then on the
 * browser is cleanly a guest, and sets this short marker in its place, scoped to `/auth/me`.
 * The next `/auth/me` answers `expired: true` and clears the marker, so the app can say
 * "Sitzung abgelaufen" exactly once instead of quietly showing an empty account.
 */
const EXPIRED_COOKIE = "wg_expired";

const expiredCookie = (on: boolean): string => {
  const attrs = [`${EXPIRED_COOKIE}=${on ? "1" : ""}`, "Path=/auth/me", "HttpOnly", "SameSite=Lax", on ? "Max-Age=600" : "Max-Age=0"];
  if (auth.secureCookie) attrs.push("Secure");
  return attrs.join("; ");
};

/**
 * Where the sign-in flow is allowed to put the browser afterwards, or null.
 *
 * "Starts with one slash" is NOT enough. A browser normalises a backslash in a URL to a
 * forward slash, so `/\evil.example` is read as `//evil.example` — a protocol-relative jump to
 * somebody else's origin, carried through `auth_flow.redirect_to` and emitted verbatim by the
 * callback's `Location`. That is an open redirect on the household's own hostname, and the
 * value arrives from the address bar, so it is a stranger's to choose. Control characters go
 * too: a newline in a header value is header injection, and there is no legitimate one.
 *
 * `public/js/login.js` applies the same rule before it puts the value on the sign-in link, but
 * that check is a courtesy — this one is the one that counts.
 */
const sameSitePath = (wanted: string | null): string | null =>
  wanted !== null &&
  wanted.startsWith("/") &&
  !wanted.startsWith("//") &&
  !wanted.includes("\\") &&
  !/[\u0000-\u001f\u007f]/.test(wanted)
    ? wanted
    : null;

/**
 * `/auth/google/start`, `/auth/google/callback`, `/auth/logout`, `/auth/me`.
 *
 * Failures come back to `/login?fehler=<grund>` with a NAMED reason rather than a message. The
 * page owns the German wording (`public/js/login.js`); the server owns only the classification.
 * Nothing about why Google refused is echoed into the URL — an error string put there by a
 * stranger is a stranger's text rendered on our page.
 */
async function routeAuth(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  viewer: Viewer | null,
): Promise<void> {
  if (path === "/auth/me") {
    // The viewer `route` already resolved, rather than a second lookup: two calls would also
    // mean two sliding-expiry writes for one request.
    // `householdMembers` for a device too: a paired tablet cannot read `/api/household`, and the
    // screens need the count to decide whether to mark who wrote an entry.
    // `public` only when it is on, so with public mode off this answer is byte for byte what it was.
    // `expired` once, after a dead session (see `EXPIRED_COOKIE`); both cookies go with it.
    const cookies = req.headers["cookie"];
    const marker = cookieFrom(cookies, EXPIRED_COOKIE) !== null;
    const expired =
      auth.publicMode === true
      && viewer === null
      && (marker || cookieFrom(cookies, SESSION_COOKIE) !== null);
    // The marker goes whenever it is seen, signed in or not: it is news for this answer only.
    if (expired) res.setHeader("set-cookie", [sessionCookie(auth, null), expiredCookie(false)]);
    else if (marker) res.setHeader("set-cookie", expiredCookie(false));
    json(res, 200, {
      mode: auth.mode,
      viewer,
      householdMembers: viewer === null ? null : memberCount(db, viewer.householdId),
      // Whether the photo review is this viewer's (`curatorFor`). Only with sign-in on, so with
      // sign-in off this answer is what it was.
      ...(auth.mode !== "off" ? { reviewer: curatorFor(viewer) } : {}),
      // Whether photo uploads are switched on at all (`WASGEHT_PHOTO_UPLOADS`).
      photoUploads: PHOTO_UPLOADS,
      ...(auth.publicMode === true ? { public: true } : {}),
      ...(expired ? { expired: true } : {}),
    });
    return;
  }

  if (path === "/auth/logout") {
    // POST only. The session cookie is SameSite=Lax, which a browser sends on a top-level
    // cross-site GET navigation — so as a GET this route is a link anybody can put anywhere to
    // sign the household out. Nothing is compromised by that and everything is annoying about
    // it. A logout control has to be a form or a fetch POST.
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Abmelden geht nur per POST." }));
      return;
    }
    endSession(db, req);
    redirect(res, "/login", sessionCookie(auth, null));
    return;
  }

  if (auth.mode === "off") {
    // Nothing to sign into. Say so plainly rather than 404-ing, which reads as a broken build.
    json(res, 404, { error: "sign-in is switched off (WASGEHT_AUTH=off)" });
    return;
  }

  if (path === "/auth/google/start") {
    // Only a same-site path is remembered, so the callback can never bounce the browser to
    // somewhere a link chose.
    const { url: googleUrl, cookie } = beginFlow(auth, sameSitePath(url.searchParams.get("weiter")));
    redirect(res, googleUrl, cookie);
    return;
  }

  if (path === "/auth/google/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (url.searchParams.get("error") !== null) {
      redirect(res, "/login?fehler=abgebrochen");
      return;
    }
    if (code === null || state === null) {
      redirect(res, "/login?fehler=fehler");
      return;
    }
    try {
      const { claims, redirectTo } = await completeFlow(auth, code, state, req.headers["cookie"]);
      const { cookie } = openSession(db, auth, claims, String(req.headers["user-agent"] ?? "") || null);
      redirect(res, redirectTo ?? "/", [sessionCookie(auth, cookie), flowCookie(auth, null)]);
    } catch (err) {
      const why = String((err as Error).message);
      // Carried, not guessed from the message text. See `SignInError`.
      const reason = err instanceof SignInError ? err.reason : "fehler";
      console.error(`[auth] sign-in failed (${reason}): ${why}`);

      // The refused address travels in a cookie, not in the URL. The denied screen has to name
      // the account — that is the whole use of it, since the usual cause is the wrong one of
      // two Google accounts on the same phone — but an address in a query string is written
      // into the browser's history, into any access log in front of this, and into the
      // Referer of anything the page later loads. Two minutes, path-scoped to /login, and
      // login.js clears it as soon as it has read it.
      const denied = err instanceof SignInError ? err.email : null;
      const headers = denied === null ? undefined : deniedCookie(auth, denied);
      redirect(res, `/login?fehler=${reason}`, headers);
    }
    return;
  }

  json(res, 404, { error: "not found" });
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const path = url.pathname;
  const q = url.searchParams;

  /**
   * The corpus push, and why it sits ABOVE the sign-in gate rather than behind it.
   *
   * The client is `pnpm pipeline push` on the laptop: a CLI with no browser, no cookie and no
   * way to complete an OAuth round trip. It authenticates with `WASGEHT_SYNC_TOKEN` instead,
   * compared in constant time, and `routeSync` owns the whole prefix — including 404ing the
   * sub-paths it does not know.
   *
   * Placing it above the gate is deliberate, and so is the fact that it does NOT inherit the
   * gate's "off" behaviour: with `WASGEHT_AUTH=off` every other route answers to anyone, and an
   * endpoint that can rewrite every card the family sees must not become open merely because
   * sign-in is off on a laptop. Its own token is the only thing that opens it, and with no token
   * set the endpoint does not exist at all.
   */
  /**
   * The open data, ABOVE the gate and independent of public mode (ADR 0006): anybody may read
   * it, cookies and bearers are ignored, and with `WASGEHT_PUBLIC` off it answers all the same —
   * publishing the corpus is a separate decision from letting guests browse the app.
   *
   * Links in it are built on `APP_ORIGIN`, as the dumps build theirs, never on the request's
   * Host header: these answers are cached publicly for five minutes and handed on to others,
   * so their addresses must be the canonical ones and not whatever a caller wrote.
   */
  if (await handlePublicMcp(req, res, { db: publicDb, origin: APP_ORIGIN })) return;
  if (handlePublic(req, res, { db: publicDb, origin: APP_ORIGIN, dumpsDir: DUMP_DIR })) return;

  /**
   * Is this container alive? Answered with no session, and saying nothing else.
   *
   * Docker's healthcheck carries no cookie, so it cannot ask anything behind the gate. It used
   * to call `/api/meta`, which the gate now answers with 401 — so a container that was serving
   * the family perfectly well reported itself unhealthy on every probe, and Unraid and
   * watchtower both act on that.
   *
   * The COUNT is the point rather than a bare 200: it opens the database and reads a row, so a
   * boot that restored a broken seed fails the probe instead of passing on the strength of an
   * HTTP listener alone. The number is not returned — a stranger learns only that something is
   * running here.
   */
  if (path === "/healthz") {
    try {
      db.prepare("SELECT count(*) AS n FROM outing").get();
      json(res, 200, { ok: true });
    } catch {
      json(res, 503, { ok: false });
    }
    return;
  }

  if (path.startsWith(SYNC_PREFIX)) {
    await routeSync(path, req, res, db);
    return;
  }

  // `/impressum/` and friends, for everybody and ahead of the gate: a typed or pasted trailing
  // slash must not send a stranger to the sign-in page instead of the page the law wants open.
  const slashless = path.replace(/\/+$/, "");
  if (slashless !== path && LEGAL_CLEAN_URLS.has(slashless) && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(301, { location: `${slashless}${url.search}` });
    res.end();
    return;
  }

  const viewer: Viewer | null = auth.mode === "off" ? null : viewerFor(db, auth, req);

  // `viewerFor` slides the session row forward on use; the browser has to hear about it too, or
  // the cookie expires on the ninetieth day after sign-in however much the phone was used. Set
  // here rather than at each writeHead: headers set this way survive the header objects below.
  if (viewer?.renewed === true) {
    const fresh = renewedCookie(auth, req, viewer.kind);
    if (fresh !== null) res.setHeader("set-cookie", fresh);
  }

  /**
   * The gate.
   *
   * With `WASGEHT_AUTH=off` this is not a branch at all — there is nothing to sign into and
   * the app behaves as it always has. With sign-in on it is the only thing standing between a
   * public hostname and the household's entire database, so it comes before every route that
   * reads anything, `/media/` included.
   *
   * AN API CALL GETS 401 JSON, NOT A REDIRECT TO HTML. The front end has to be able to tell
   * "you are logged out" from "the server is broken", and a 302 to a page of markup answered
   * into `fetch` is indistinguishable from the latter. `/media/` is refused the same way for
   * the same reason: a photograph fetched into an `<img>` cannot do anything with a login
   * page either. A NAVIGATION gets the redirect, and carries where it was going so the
   * callback can put the family back there rather than on the start page.
   */
  // The read token is let through here and nowhere else; with a wrong or missing token the
  // request is refused below exactly as it was before the token existed. `reader` is true only
  // for that caller, and narrows what it may ask for on the three routes it reaches.
  // The assist token likewise, on the read routes and its own writes only. It is checked in both
  // sign-in modes: its write routes exist for nobody else, so with sign-in off they still answer
  // 404 to a request without it. A bearer that is neither env token may be a household key, on
  // the same routes; it acts as its creator in their household (`assistKeyCaller`).
  const envAssist = viewer === null && assistCaller(req, path);
  const readToken = auth.mode !== "off" && viewer === null && readTokenCaller(req, path);
  // Sign-in off: no household key at all, only the env token. With nobody signed in there is
  // no person to have made or revoked a key, so it would be a second, unmanaged credential.
  const assistKey =
    auth.mode !== "off" && viewer === null && !envAssist && !readToken ? assistKeyCaller(req, path) : null;
  if (auth.mode === "off" && !envAssist && isAssistWrite(req.method, path) && bearerFrom(req) !== undefined) {
    json(res, 401, { error: "Bei ausgeschalteter Anmeldung schreibt nur der Assistenz-Token." });
    return;
  }
  const assist = envAssist || assistKey !== null;
  const reader = auth.mode !== "off" && viewer === null && (readToken || assist);
  // Public mode: nobody signed in, no token, and something a guest may read (`guestMay`).
  const guest = auth.mode !== "off" && viewer === null && !reader && guestMay(req, path);
  if (auth.mode !== "off" && viewer === null && !isPublicPath(path) && !reader && !guest) {
    // `/tiles/` too: the map's tile reader is a `fetch` and cannot follow a redirect to a page.
    if (path.startsWith("/api/") || path.startsWith("/media/") || path.startsWith("/tiles/")) {
      // In public mode the front end is told this is a guest asking for something personal,
      // not a signed-out member, so it can offer the sign-in instead of bouncing to it. Not
      // for a bearer or a dead device: those are refused exactly as before.
      const asGuest =
        auth.publicMode === true
        && req.headers["authorization"] === undefined
        && cookieFrom(req.headers["cookie"], DEVICE_COOKIE) === null;
      json(res, 401, asGuest ? { error: "Bitte anmelden.", reason: "guest" } : { error: "Bitte anmelden." });
      return;
    }
    // A tablet whose device was removed (or ran out) has nobody to sign in as with Google: it
    // goes back to the pairing page, which says why, and the dead cookie goes with this answer.
    // No live session reaches here, so the cookie is certainly dead.
    if (cookieFrom(req.headers["cookie"], DEVICE_COOKIE) !== null) {
      redirect(res, "/koppeln?grund=entfernt", clearDeviceCookie());
      return;
    }
    const wanted = `${url.pathname}${url.search}`;
    redirect(res, `/login?weiter=${encodeURIComponent(wanted)}`);
    return;
  }

  /**
   * A paired device (`src/api/devices.ts`) acts as its user, but only on `routes.ts`'s
   * allow-list. Deny by default: an API or sign-in route nobody classified is refused to a
   * device. Pages, `/media/` and `/tiles/` are not routes and stay open to it.
   */
  if (
    viewer?.kind === "device"
    && (path.startsWith("/api/") || path.startsWith("/auth/"))
    && !deviceMay(req.method, path)
  ) {
    json(res, 403, { error: "Auf diesem Gerät nicht möglich." });
    return;
  }

  /**
   * No state change on a cookie session from another site. See `crossSiteWrite`.
   *
   * Asked of every request that carries one of our cookies, and of every write to `/auth/`, where the request may carry no cookie YET: a forged pairing would sign the
   * family's browser in as somebody else's device. The bearer-token callers (sync above the
   * gate, the assistant, the read key) carry no cookie and no browser headers, and pass.
   */
  const cookies = req.headers["cookie"];
  const cookieSession =
    cookieFrom(cookies, SESSION_COOKIE) !== null || cookieFrom(cookies, DEVICE_COOKIE) !== null;
  if ((cookieSession || path.startsWith("/auth/")) && crossSiteWrite(req)) {
    json(res, 403, { error: "Anfrage von einer fremden Seite abgelehnt." });
    return;
  }

  if (viewer !== null && path.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(req.method ?? "")) {
    const retryAfterSeconds = accountWrites(viewer.userId, Date.now());
    if (retryAfterSeconds > 0) {
      res.setHeader("retry-after", String(retryAfterSeconds));
      json(res, 429, { error: "Zu viele Änderungen auf einmal. Bitte kurz warten.", retryAfterSeconds });
      return;
    }
  }

  // Settled: either sign-in is off and this is the household, or the gate above let a real
  // session through, or a token caller, or a guest. No handler below has to ask again.
  //
  // With sign-in on, a request with no session that is not a token caller is NOBODY
  // (`ANON_USER_ID`, no household), never the household's own row: a guest reading as
  // `HOUSEHOLD_USER_ID` would be handed the family's visits, children and lists. The env read
  // and assist tokens keep reading as the household, as they always did.
  const anonymous = auth.mode !== "off" && viewer === null && !reader;
  const userId = viewer?.userId ?? assistKey?.userId ?? (anonymous ? ANON_USER_ID : HOUSEHOLD_USER_ID);
  // Every viewer — the owner's family, guests, other families, devices and tokens — is shown
  // freely licensed pictures only. Pictures without a licence are not shown to anyone; the
  // launch purge (`photos:purge-unverified`) deletes them, and this keeps any that a pipeline
  // stage writes again off every screen.
  const freeImagesOnly = true;
  const curator = curatorFor(viewer);
  /** Spread into every picture read. */
  const pictures = { freeImagesOnly };
  // What a paired device writes is marked as its own; computed from the viewer, never the body.
  const via = viewer?.kind === "device" ? `device:${viewer.deviceId}` : undefined;

  // Everything still running here without a session got through on the public list, and none
  // of those paths may be answered with the app shell. See `serveStatic`.
  // A guest in public mode is not "signed out" in that sense: the app shell is theirs to load.
  const signedOut = auth.mode !== "off" && viewer === null && !guest;

  // A guest page load still carrying a dead session cookie: cleared here, and `/auth/me` is told
  // once. See `EXPIRED_COOKIE`. A page, not an asset or an API call: only a navigation is the
  // moment the visitor arrives, and an `<img>` or `fetch` cannot pass the news on.
  if (
    guest
    && req.method === "GET"
    && path !== "/login"
    && !path.startsWith("/api/") && !path.startsWith("/auth/") && !path.startsWith("/media/") && !path.startsWith("/tiles/")
    && String(req.headers["accept"] ?? "").includes("text/html")
    && cookieFrom(req.headers["cookie"], SESSION_COOKIE) !== null
  ) {
    res.setHeader("set-cookie", [sessionCookie(auth, null), expiredCookie(true)]);
  }

  // Ahead of `serveStatic`, which falls back to index.html for anything it cannot find: a
  // missing picture would otherwise be answered with the whole app as an `image/webp`.
  if (path.startsWith("/media/")) {
    await serveMedia(path, req, res, freeImagesOnly);
    return;
  }
  if (path.startsWith("/tiles/")) {
    await serveTiles(path, req, res, TILES_DIR);
    return;
  }

  // ---- pairing a device (`/koppeln`, `POST /auth/device/redeem`) -----------
  // Both answer while nobody is signed in (`PUBLIC_PATHS`, `/auth/`): the tablet has no session.
  // The code travels in the link's FRAGMENT and in a POST body only, never in a path or query,
  // and is never logged: no line below prints the body, and nothing that parses it can throw a
  // message out to the catch-all (V8's JSON.parse quotes the input it choked on).
  // `/haushalt` likewise: a household invite link (`#code=`), opened signed in or not. The page
  // holds no data; it hands the code to the settings after sign-in.
  if (path === "/koppeln" || path === "/haushalt") {
    try {
      const html = await readFile(join(PUBLIC_DIR, path === "/koppeln" ? "koppeln.html" : "haushalt.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": html.length,
        // The page is opened with a code in the address bar: it must not tell the next site
        // where it came from, and no cache needs a copy.
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      });
      res.end(html);
    } catch {
      json(res, 404, { error: "not found" });
    }
    return;
  }

  // ---- the legal pages, open to everybody (`PUBLIC_PATHS`) -------------------
  const legal = LEGAL_PAGES[path];
  if (legal !== undefined && (req.method === "GET" || req.method === "HEAD")) {
    try {
      const html = Buffer.from(fillLegalPage(await readFile(join(PUBLIC_DIR, legal), "utf8")));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": html.length,
        "cache-control": "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : html);
    } catch {
      json(res, 404, { error: "not found" });
    }
    return;
  }

  if (path === "/auth/device/redeem") {
    if (auth.mode === "off") {
      // No sign-in, so no device viewer either: a cookie set here would never be read.
      json(res, 404, { error: "sign-in is switched off (WASGEHT_AUTH=off)" });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Koppeln geht nur per POST." }));
      return;
    }
    // Before the code is read: a device cookie is Secure, and over plain http the browser would
    // drop it while the code was already spent.
    if (!requestIsSecure(req)) {
      json(res, 403, { error: "Koppeln geht nur über die sichere Adresse (https).", reason: "insecure" });
      return;
    }
    // A browser somebody is signed in on is not turned into a device behind their back: a
    // pairing link is a link anybody can send anybody, and redeeming it here would sign that
    // person out and have them carry on in the sender's account. They sign out first, on
    // purpose. Neither the code nor the failure limit is touched; a dead session cookie is no
    // session and does not stop anything.
    if (viewer?.kind === "user") {
      json(res, 409, { error: "Auf diesem Gerät ist jemand angemeldet. Bitte zuerst abmelden.", reason: "signed-in" });
      return;
    }
    const now = Date.now();
    const caller = clientAddress(req);
    const waiting = redeemFailureLimit.waitFor(caller, now);
    if (waiting > 0) {
      const retryAfterSeconds = waiting;
      res.setHeader("retry-after", String(retryAfterSeconds));
      json(res, 429, { error: "Zu viele Versuche.", retryAfterSeconds });
      return;
    }
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      json(res, 415, { error: "body must be JSON" });
      return;
    }
    let code: unknown = null;
    try {
      const body = await readJsonBody(req);
      code = typeof body === "object" && body !== null ? body.code : null;
    } catch {
      code = null; // answered below exactly like a wrong code, and counted like one
    }
    const paired = redeem(db, code);
    if (paired === null) {
      // Wrong, expired, used, revoked and unreadable all look the same from outside. Only
      // failures count: a household pairing five tablets in a row is not an attack.
      const retryAfterSeconds = redeemFailureLimit.fail(caller, now);
      if (retryAfterSeconds > 0) {
        res.setHeader("retry-after", String(retryAfterSeconds));
        json(res, 429, { error: "Zu viele Versuche.", retryAfterSeconds });
        return;
      }
      json(res, 400, { error: "Der Code ist abgelaufen oder falsch." });
      return;
    }
    // Nobody is signed in here (refused above), but a session cookie that no longer opens
    // anything may still be lying around; it goes in the same response.
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": [deviceCookie(paired.token), sessionCookie(auth, null)],
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---- sign-in -----------------------------------------------------------
  // Ahead of the static route, and ahead of the API gate: these three are the only paths that
  // have to answer while nobody is signed in.
  if (path.startsWith("/auth/")) {
    await routeAuth(path, req, res, url, viewer);
    return;
  }

  // `/login` is the one route that must NOT fall through to the app shell. `serveStatic` answers
  // anything it cannot find with index.html, so without this the error redirects below would
  // hand back the whole application and the reason for the refusal would never be shown.
  if (path === "/login") {
    const page = new URL(url.href);
    page.pathname = "/login.html";
    const conditional = {
      ifNoneMatch: String(req.headers["if-none-match"] ?? ""),
      acceptEncoding: String(req.headers["accept-encoding"] ?? ""),
      shell: !signedOut,
    };
    if (await serveStatic(page, res, conditional)) return;
    json(res, 404, { error: "not found" });
    return;
  }

  if (!path.startsWith("/api/")) {
    const conditional = {
      ifNoneMatch: String(req.headers["if-none-match"] ?? ""),
      acceptEncoding: String(req.headers["accept-encoding"] ?? ""),
      shell: !signedOut,
    };
    if (await serveStatic(url, res, conditional)) return;
    json(res, 404, { error: "not found" });
    return;
  }

  // ---- the voice assistant's writes ---------------------------------------
  // Only for the assist caller, which `assistCaller` grants on exactly `ASSIST_WRITES`. Anybody
  // else asking for these paths falls through to the 404 at the end.
  if (assist && isAssistWrite(req.method, path)) {
    // The env token writes as nobody a signed-in person can see; with sign-in on, a household key.
    if (assistKey === null && auth.mode !== "off") {
      json(res, 403, { error: ENV_ASSIST_WRITE_REFUSED });
      return;
    }
    const gate = assistKey === null ? assistLimit(Date.now()) : assistKeyLimit(assistKey.limitId, Date.now());
    if (!gate.ok) {
      res.setHeader("retry-after", String(gate.retryAfterSeconds));
      json(res, 429, { error: "too many writes", retryAfterSeconds: gate.retryAfterSeconds });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      json(res, 400, { error: "body must be JSON" });
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "body must be a JSON object" });
      return;
    }
    const answer = assistWrite(db, userId, path, body, new Date());
    json(res, answer.status, answer.body);
    return;
  }

  // ---- devices ("Geräte") ------------------------------------------------
  // A signed-in PERSON manages the tablets that browse as them. Three layers refuse everybody
  // else: the gate (nobody, a bearer token: 401), the device allow-list (a device: 403), and the
  // `kind` check here, which also answers sign-in off, where there is no person to own a device.
  // A code is in the answer exactly once and never in a log line; see `api/devices.ts`.
  if (path === "/api/devices" || path.startsWith("/api/devices/")) {
    if (viewer?.kind !== "user") {
      json(res, 403, { error: "Geräte verwaltet nur eine angemeldete Person." });
      return;
    }
    const owner = viewer.userId;
    const withCode = (id: number, name: string, pairing: { code: string; expiresAt: string }) => ({
      id,
      name,
      code: pairing.code,
      // The configured public address, never the request's Host: the tablet has to reach it.
      link: `${APP_ORIGIN.replace(/\/+$/, "")}/koppeln#${pairing.code}`,
      expiresAt: pairing.expiresAt,
    });
    const unknownDevice = () => json(res, 404, { error: "Dieses Gerät gibt es nicht (mehr)." });

    if (req.method === "GET" && path === "/api/devices") {
      const devices = listDevices(db, owner).map((d) => ({ ...d, pending: d.pairingExpiresAt !== null }));
      json(res, 200, { devices });
      return;
    }

    if (req.method === "POST" && path === "/api/devices") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        json(res, 400, { error: "Die Anfrage ist kein gültiges JSON." });
        return;
      }
      const name = typeof body === "object" && body !== null ? (body as Record<string, unknown>)["name"] : undefined;
      try {
        const made = createDevice(db, owner, name);
        json(res, 201, withCode(made.id, made.name, made));
      } catch (err) {
        if (!(err instanceof DeviceError)) throw err;
        json(res, err.reason === "limit" ? 409 : 400, { error: err.message });
      }
      return;
    }

    const pairingMatch = /^\/api\/devices\/(\d+)\/pairing$/.exec(path);
    if (req.method === "POST" && pairingMatch?.[1]) {
      const id = Number(pairingMatch[1]);
      const device = listDevices(db, owner).find((d) => d.id === id);
      const pairing = device === undefined ? null : newPairing(db, owner, id);
      if (device === undefined || pairing === null) {
        unknownDevice();
        return;
      }
      json(res, 200, withCode(id, device.name, pairing));
      return;
    }

    const deviceMatch = /^\/api\/devices\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && deviceMatch?.[1]) {
      if (!revoke(db, owner, Number(deviceMatch[1]))) {
        unknownDevice();
        return;
      }
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }

    json(res, 404, { error: "not found" });
    return;
  }

  // ---- household ("Haushalt") -----------------------------------------------
  // Same three layers as devices: the gate (nobody, a bearer token: 401), the device allow-list
  // (a device: 403), and the `kind` check here, which also answers sign-in off. An invite code
  // or an assistant key is in its one answer and never in a log line: nothing below prints a
  // body, and an unreadable body is answered here rather than thrown to the catch-all (V8's
  // JSON.parse quotes the input it choked on). See `api/household-api.ts`.
  if (path === "/api/household" || path.startsWith("/api/household/")) {
    if (viewer?.kind !== "user") {
      json(res, 403, { error: "Den Haushalt verwaltet nur eine angemeldete Person.", reason: "user" });
      return;
    }
    const me = viewer.userId;
    const now = Date.now();
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        const parsed: unknown = await readJsonBody(req);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        json(res, 400, { error: "Die Anfrage ist kein gültiges JSON.", reason: "body" });
        return;
      }
    }
    const send = (answer: Answer): void => {
      if (answer.retryAfterSeconds !== undefined) res.setHeader("retry-after", String(answer.retryAfterSeconds));
      if (answer.body === undefined) {
        res.writeHead(answer.status, { "cache-control": "no-store" });
        res.end();
        return;
      }
      json(res, answer.status, answer.body);
    };

    if (req.method === "GET" && path === "/api/household") {
      send(householdView(db, me, now));
      return;
    }
    if (req.method === "POST" && path === "/api/household/invites") {
      send(inviteCreate(db, me, now, APP_ORIGIN));
      return;
    }
    const inviteMatch = /^\/api\/household\/invites\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && inviteMatch?.[1]) {
      send(inviteCancel(db, me, Number(inviteMatch[1])));
      return;
    }
    if (req.method === "POST" && path === "/api/household/invite/preview") {
      send(invitePreview(db, inviteFailureLimit, clientAddress(req), me, body, now));
      return;
    }
    if (req.method === "POST" && path === "/api/household/join") {
      send(householdJoin(db, inviteFailureLimit, clientAddress(req), me, body, now));
      return;
    }
    if (req.method === "POST" && path === "/api/household/leave") {
      send(householdLeave(db, me, now));
      return;
    }
    const memberMatch = /^\/api\/household\/members\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && memberMatch?.[1]) {
      send(memberRemove(db, me, Number(memberMatch[1]), now));
      return;
    }
    if (req.method === "POST" && path === "/api/household/assist-keys") {
      send(assistKeyCreate(db, me, body, now));
      return;
    }
    const keyMatch = /^\/api\/household\/assist-keys\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && keyMatch?.[1]) {
      send(assistKeyRevoke(db, me, Number(keyMatch[1]), now));
      return;
    }
    json(res, 404, { error: "not found" });
    return;
  }

  // ---- photos people took of a place, held for the owner's review ---------------------
  // Uploading is for a person signed in with Google, or the household itself with sign-in off.
  // The gate refuses a guest (401 `guest`) and any bearer, the device allow-list a tablet (403),
  // and `uploads` here whatever else is left. Review — the queue, the private preview, approve
  // and reject — is the owner household's alone (`curator`); `submissions.ts` checks that again.
  // The cross-site check runs on every write here, with or without a cookie: with sign-in off
  // there is no cookie for the check above to see, and an upload is still a write.
  const uploads = auth.mode === "off" || viewer?.kind === "user";
  const reviews = curator;
  const photoUpload = /^\/api\/outings\/(\d+)\/photos$/.exec(path);
  const photoPreview = /^\/api\/photos\/(\d+)\/preview$/.exec(path);
  const photoApprove = /^\/api\/photos\/(\d+)\/approve$/.exec(path);
  const photoReject = /^\/api\/photos\/(\d+)\/reject$/.exec(path);
  const photoOne = /^\/api\/photos\/(\d+)$/.exec(path);
  if (
    photoUpload || photoPreview || photoApprove || photoReject || photoOne
    || path === "/api/photos/mine" || path === "/api/photos/pending"
  ) {
    if (!PHOTO_UPLOADS) {
      json(res, 404, { error: "Foto-Uploads sind ausgeschaltet.", reason: "uploads_off" });
      return;
    }
    const method =
      photoUpload || photoApprove || photoReject ? "POST" : photoOne ? "DELETE" : "GET";
    if (req.method !== method) {
      res.writeHead(405, { allow: method, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: `Nur per ${method}.` }));
      return;
    }
    if (method !== "GET" && crossSiteWrite(req)) {
      json(res, 403, { error: "Anfrage von einer fremden Seite abgelehnt." });
      return;
    }
    if (!uploads) {
      json(res, 403, { error: "Fotos kann nur eine angemeldete Person schicken.", reason: "user" });
      return;
    }
    const ownerOnly = photoPreview || photoApprove || photoReject || path === "/api/photos/pending";
    if (ownerOnly && !reviews) {
      photoRefusal(res, "not_owner");
      return;
    }

    try {
      if (photoUpload?.[1]) {
        const mine = uploadsInFlight.get(userId) ?? 0;
        if (mine >= UPLOADS_IN_FLIGHT_PER_USER || uploadsInFlightTotal >= UPLOADS_IN_FLIGHT_MAX) {
          res.setHeader("retry-after", "10");
          res.setHeader("connection", "close");
          json(res, 429, { error: "Gerade wird schon ein Foto verarbeitet. Bitte gleich noch einmal.", reason: "busy" });
          return;
        }
        if (!UPLOAD_TYPES.test(String(req.headers["content-type"] ?? ""))) {
          photoRefusal(res, "not_an_image");
          return;
        }
        uploadsInFlight.set(userId, mine + 1);
        uploadsInFlightTotal++;
        try {
          let bytes: Buffer;
          try {
            bytes = await readRawBody(req, MAX_UPLOAD_BYTES);
          } catch (err) {
            if (!(err instanceof BodyTooLarge)) throw err;
            res.setHeader("connection", "close");
            photoRefusal(res, "too_large");
            return;
          }
          const licence = q.get("licence") ?? "";
          const created = await createSubmission(db, {
            userId,
            outingId: Number(photoUpload[1]),
            bytes,
            licence: UPLOAD_LICENCES[licence] ?? licence,
            authorName: q.get("author") ?? "",
            consentOwn: q.get("own") === "1",
            consentPeople: q.get("people") === "1",
          });
          json(res, 201, { id: created.id, status: created.status });
          // The admins hear of it on their phones; nobody else's app changes. The link opens
          // the review page, which is not in any menu.
          if (created.status === "pending") {
            const place = db.prepare("SELECT name FROM outing WHERE id = ?").get(Number(photoUpload[1])) as
              { name: string } | undefined;
            void notifyAdmins(db, `Neues Foto wartet auf Prüfung${place ? `: ${place.name}` : ""}`, {
              vapid,
              adminEmails: OWNER_EMAILS,
              path: "/#/fotos-pruefen",
              title: "Neues Foto",
              webhook: ATTENTION_WEBHOOK.url,
            });
          }
          return;
        } finally {
          uploadsInFlightTotal--;
          const left = (uploadsInFlight.get(userId) ?? 1) - 1;
          if (left > 0) uploadsInFlight.set(userId, left);
          else uploadsInFlight.delete(userId);
        }
      }

      if (path === "/api/photos/mine") {
        json(
          res,
          200,
          listMine(db, userId).map((s) => ({
            id: s.id,
            outing_id: s.outingId,
            outing_name: s.outingName,
            status: s.status,
            created_at: s.createdAt,
            reject_reason: s.rejectReason,
          })),
        );
        return;
      }

      if (path === "/api/photos/pending") {
        const emailOf = db.prepare("SELECT email FROM app_user WHERE id = ?");
        json(
          res,
          200,
          listPending(db).map((s) => {
            const email = (emailOf.get(s.userId) as { email: string } | undefined)?.email;
            return {
              id: s.id,
              outing_id: s.outingId,
              outing_name: s.outingName,
              author_name: s.authorName,
              licence: s.licence,
              width: s.width,
              height: s.height,
              bytes: s.bytes,
              created_at: s.createdAt,
              ...(email !== undefined ? { uploader_email: email } : {}),
            };
          }),
        );
        return;
      }

      if (photoPreview?.[1]) {
        let file: Buffer;
        try {
          file = await readFile(previewPath(db, Number(photoPreview[1]), reviews));
        } catch (err) {
          // Decided between the lookup and the read: the private file is gone with the verdict.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          photoRefusal(res, "not_found");
          return;
        }
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": file.length,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(file);
        return;
      }

      if (photoApprove?.[1]) {
        json(res, 200, { image_id: await approve(db, Number(photoApprove[1]), userId, reviews) });
        return;
      }

      if (photoReject?.[1]) {
        let body: Record<string, unknown> = {};
        try {
          body = await readJsonBody(req);
        } catch (err) {
          // The reason is optional, so unreadable JSON is no reason; a body that never
          // arrived whole is no request, and nothing is decided on it.
          if (err instanceof BodyTooLarge) {
            photoRefusal(res, "too_large");
            return;
          }
          if (!(err instanceof SyntaxError)) return;
        }
        const reason = typeof body["reason"] === "string" ? body["reason"] : null;
        await reject(db, Number(photoReject[1]), userId, reason, reviews);
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }

      if (photoOne?.[1]) {
        await withdraw(db, Number(photoOne[1]), userId);
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }
    } catch (err) {
      photoRefused(res, err);
      return;
    }
  }

  // ---- a guest's browser store, taken into the account at sign-in -------------
  // A signed-in PERSON only: the gate refuses a guest (401 `guest`) and a bearer, the device
  // allow-list a tablet (403), and the `kind` check here everything else, sign-in off included,
  // where there is no account to import into. The cross-site check above has already run. Its
  // own body limit, larger than the usual one: a full store at its caps is about a megabyte.
  // An unreadable body is answered here, never thrown to the catch-all (V8's JSON.parse quotes
  // the input it choked on, and this one holds the guest's notes).
  if (path === "/api/guest/import") {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Nur per POST." }));
      return;
    }
    if (viewer?.kind !== "user") {
      json(res, 403, { error: "Übernehmen kann nur eine angemeldete Person.", reason: "user" });
      return;
    }
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      json(res, 415, { error: "body must be JSON" });
      return;
    }
    let payload: unknown;
    try {
      payload = await readJsonBody(req, GUEST_IMPORT_MAX_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLarge) json(res, 413, { error: "Die Daten sind zu groß.", reason: "too_large" });
      else json(res, 400, { error: "Die Anfrage ist kein gültiges JSON.", reason: "payload" });
      return;
    }
    try {
      json(res, 200, importGuest(db, { userId: viewer.userId, payload }));
    } catch (err) {
      if (!(err instanceof GuestImportError)) throw err;
      json(res, err.reason === "too_large" ? 413 : 400, { error: err.message, reason: err.reason });
    }
    return;
  }

  // ---- reads -------------------------------------------------------------

  if (req.method === "GET" && path === "/api/meta") {
    // A guest has no roster. `listPeople` would already find nothing for `ANON_USER_ID`; said
    // here too, so the answer does not rest on a subquery coming back NULL.
    const people = userId === ANON_USER_ID ? [] : listPeople(db, userId);
    json(res, 200, {
      ...metadata(db, userId),
      // `kids` and `ages` are the view of the roster the front end already reads, kept
      // exactly as they were; `people` is the fuller answer the editable roster needs.
      // Both now come from the `person` table, so they cannot describe different families.
      // A kid with no birth year still counts as a kid — `age` is null and says so, where
      // leaving them out of `kids` would quietly under-report the household. `ages`, which
      // is a list of numbers, has no way to say that and drops them.
      family: {
        kids: people
          .filter((p) => p.guest === 0 && p.role === "kid")
          .map((p) => ({ name: p.name, age: p.age })),
        ages: userId === ANON_USER_ID ? [] : kidAgesFrom(db, userId),
        people,
      },
      discardReasons: {
        permanent: HARD_REASONS,
        reversible: SOFT_REASONS,
      },
      writableFacts: WRITABLE_FACTS,
    });
    return;
  }

  /**
   * What the sky is doing, from Deutscher Wetterdienst open data via Bright Sky.
   *
   * Cheap enough for every app open: the payloads behind it are cached for twenty minutes
   * (the observation) and an hour (the hourly rows), so the common answer costs two SQLite
   * reads and no network at all.
   *
   * It answers 200 even when Bright Sky is unreachable. That is the point rather than
   * laxity — `stale` says the reading is the last one we held, `reason` says what went
   * wrong, and every field the source did not state is null. See `core/weather.ts` for why
   * there is no branch that invents a forecast.
   *
   * `?force=1` skips the cache, for looking at the upstream by hand.
   */
  if (req.method === "GET" && path === "/api/weather") {
    // Not for a token caller: a read-only credential must not drive upstream calls and cache
    // writes on demand. It gets the cached reading under the normal rules. Nor for a guest or
    // a family outside the owner household, for the same reason: strangers do not get to drive
    // Bright Sky through this server.
    json(res, 200, await getWeather(db, { force: curator && !reader && q.get("force") === "1" }));
    return;
  }

  if (req.method === "GET" && path === "/api/outings") {
    const n = numberParams(q, ["maxDrive", "ring", "limit", "offset"] as const);
    const town = townParam(q);
    if (typeof n === "string" || typeof town === "string") {
      json(res, 400, { error: typeof n === "string" ? n : town });
      return;
    }
    // The read key alone (not the assist key, not a session) is held to what it always got.
    const household = !reader || assist;
    // The read token gets a page, not the corpus: at most 50, also when it does not ask. An
    // anonymous guest is held to the same page (not a rate limit: the same cap).
    const limit = reader || anonymous ? clampTo(n.limit ?? 50, 1, 50) : n.limit;
    // `exclude=12,40`: the places a guest snoozed or discarded, which live in their browser
    // (`public/js/guest.js`). Anything that is not an id is ignored, as `excludeIds` does.
    const exclude = (q.get("exclude") ?? "").split(",").filter((t) => /^\d{1,15}$/.test(t)).map(Number);
    const payoff = q.get("payoff");
    const query = q.get("q");
    if (query && query.length > MAX_QUERY_LENGTH) {
      json(res, 400, { error: `q must be at most ${MAX_QUERY_LENGTH} characters` });
      return;
    }

    // Semantic first: the family types what they want to do, not what the place is called.
    // When the local model is unavailable this returns null and `q` falls through to the
    // substring match below, which is worse but honest.
    let ranked: number[] | null = null;
    if (query && q.get("semantic") !== "0") {
      const hits = await semanticSearch(db, query, {
        limit: 120,
        maxDriveMinutes: n.maxDrive ?? 60,
      });
      if (hits) ranked = hits.map((h) => h.outing_id);
    }

    const filter = {
      maxDriveMinutes: n.maxDrive ?? 60,
        ...(n.ring === undefined ? {} : { ring: n.ring }),
        ...(payoff ? { payoff: payoff.split(",").filter(Boolean) } : {}),
        cool: q.get("cool") === "1",
        unvisitedOnly: q.get("unvisited") === "1",
        includeLookAtOnly: q.get("lookAtOnly") === "1",
        includeSnoozed: q.get("snoozed") === "1",
        // "Einer unserer Favoriten", "wo waren wir schon", "wo waren wir lange nicht mehr".
        // For the assist key and a session only: the read key never learned the family's
        // favourites, so for it these are ignored and its answer stays what it was.
        ...(household && q.get("visited") === "1" ? { visitedOnly: true } : {}),
        ...(household && q.get("favourites") === "1" ? { favouritesOnly: true } : {}),
        ...(household && q.get("order") === "longest_ago" ? { order: "longest_ago" as const } : {}),
        ...town,
      ...(ranked
        ? { ids: ranked, preserveIdOrder: true }
        : query
          ? { q: query }
          : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(n.offset === undefined ? {} : { offset: n.offset }),
        ...(exclude.length === 0 ? {} : { excludeIds: exclude }),
        ...pictures,
    };
    // "Lohnt sich heute", the tablet's list: the same callers as `longest_ago`, the same filters
    // deciding which places qualify, ranked for today and each with its `reason` tag. Snoozed
    // places stay out whatever `snoozed` says. The weather is never forced, and a reading that
    // needs a slow upstream fetch is not waited for: see `weatherForRanking`.
    // Not for an anonymous guest: the ranking reads the household's favourites and visits, and a
    // guest has none to rank by.
    const worthIt = household && !anonymous && q.get("order") === "worth_it"
      ? listWorthIt(db, userId, filter, await weatherForRanking(), new Date())
      : null;
    // `total` is the size of the whole result set, not of this page: the deck shows
    // "noch 87 offen" and paging through 661 outings on a phone would be absurd.
    const items = worthIt ? worthIt.items : listOutings(db, userId, filter);
    // The assistant's yes/no answers about the household, for the assist key only: the read
    // key's answer stays exactly what it was. See `withHousehold`.
    const favourites = assist ? favouriteIds(db, userId) : null;
    json(res, 200, {
      total: worthIt ? worthIt.total : countOutings(db, userId, filter),
      items: favourites ? items.map((o) => withHousehold(o, favourites)) : items,
      // So the UI can say "Volltextsuche" when the local model is off rather than pretending:
      // `text` when tags or summaries matched too, `name` when only names did.
      search: query
        ? (ranked ? "semantic" : textSearchMode(db, userId, worthIt ? { ...filter, includeSnoozed: false } : filter))
        : null,
    });
    return;
  }

  /**
   * What is on, soonest first.
   *
   * A separate endpoint rather than a flag on `/api/outings`, for the reason the core module
   * gives: outings are ranked on how good they are and events on how soon they are, and one
   * `ORDER BY` cannot answer both. The deck fetches this alongside the stack and puts the
   * result in front.
   *
   * `includeFull=1` is how the calendar asks for the events the source says are sold out. It
   * is a query parameter rather than the default because the deck is a recommendation and the
   * calendar is a record, and only one of those may show a workshop nobody can still join.
   *
   * `host=` narrows to one Veranstalter, and the narrowing happens in SQL — see
   * `core/hosts.ts`. An id nothing matches answers an empty list rather than the whole
   * calendar.
   */
  if (req.method === "GET" && path === "/api/events") {
    // `from`/`to`: an exact range of days in place of `days`. See `eventRange`.
    const range = eventRange(q.get("from"), q.get("to"));
    const n = numberParams(q, ["maxDrive", "days", "limit"] as const);
    const town = townParam(q);
    if (typeof range === "string" || typeof n === "string" || typeof town === "string") {
      json(res, 400, { error: typeof range === "string" ? range : typeof n === "string" ? n : town });
      return;
    }
    // The read token is held to 200 rows and 60 days. The app's own calendar asks for 400 rows,
    // so the bounds are for that caller only.
    // An anonymous guest is held to the same bounds as the read token.
    const capped = reader || anonymous;
    const days = n.days !== undefined && capped ? clampTo(n.days, 1, 60) : n.days;
    const limit = n.limit !== undefined && capped ? clampTo(n.limit, 1, 200) : n.limit;
    json(res, 200, {
      items: listEvents(db, {
        maxDriveMinutes: n.maxDrive ?? 60,
        ...(days === undefined ? {} : { withinDays: days }),
        ...(range ?? {}),
        ...(limit === undefined ? {} : { limit }),
        ...(q.get("host") ? { hostId: q.get("host")! } : {}),
        ...town,
        // Opt-in, so the deck — which does not ask — cannot recommend a full event.
        includeFull: q.get("includeFull") === "1",
        ...pictures,
      }),
    });
    return;
  }

  /**
   * Who puts Termine on, and how many each has in the window the caller asks about.
   *
   * The same query parameters as `/api/events` on purpose: the count printed beside a name
   * has to be the number of rows that come back when the family taps it, and the only way to
   * guarantee that is to ask both questions through one window (`core/events.ts`).
   *
   * Every organiser is returned, including the ones with nothing on — `count_label` says
   * `zurzeit nichts` for those. `letter` is the A–Z section the row belongs in, computed on
   * this side so the phone does not have to know that `Öpfingen` files under O; the list is
   * already in that order, so the client groups consecutive rows and nothing else.
   */
  if (req.method === "GET" && path === "/api/hosts") {
    const hosts = listHosts(db, {
      maxDriveMinutes: num(q.get("maxDrive")) ?? 60,
      ...(num(q.get("days")) === undefined ? {} : { withinDays: num(q.get("days"))! }),
      includeFull: q.get("includeFull") === "1",
    });
    json(res, 200, {
      kinds: HOST_KINDS,
      total: hosts.length,
      withEvents: hosts.filter((h) => h.events > 0).length,
      events: hosts.reduce((sum, h) => sum + h.events, 0),
      items: hosts.map((h) => ({ ...h, count_label: countLabel(h.events) })),
    });
    return;
  }

  /**
   * One event, for its detail sheet.
   *
   * By id only — an event has no slug, because it has no permanent identity to name. A row
   * whose day has passed answers 404 rather than a card, so a link kept from a reminder
   * cannot turn into an invitation to drive somewhere on the wrong weekend.
   */
  const eventMatch = /^\/api\/events\/(\d+)$/.exec(path);
  if (req.method === "GET" && eventMatch?.[1]) {
    const found = getEvent(db, Number(eventMatch[1]), new Date(), pictures);
    if (!found) {
      json(res, 404, { error: "no such event" });
      return;
    }
    json(res, 200, found);
    return;
  }

  const outingMatch = /^\/api\/outings\/([^/]+)$/.exec(path);
  if (req.method === "GET" && outingMatch?.[1]) {
    // Accept either an id or a slug: the UI links by slug, tooling holds ids.
    const key = decodeURIComponent(outingMatch[1]);
    const found = getOuting(db, userId, /^\d+$/.test(key) ? Number(key) : key, pictures);
    if (!found) {
      json(res, 404, { error: "no such outing" });
      return;
    }
    json(res, 200, found);
    return;
  }

  // The selection page: the places and events one link names, in its order. A session only —
  // neither token reaches it, because neither is in `READ_ROUTES`. See `api/auswahl.ts`.
  if (req.method === "GET" && path === "/api/auswahl") {
    const refs = parseSelection(q.get("ids"));
    if (typeof refs === "string") {
      json(res, 400, { error: refs });
      return;
    }
    json(res, 200, { items: selection(db, userId, refs, new Date(), pictures) });
    return;
  }

  // "Zuletzt angesehen": the user's last opened items as cards, through the selection page's
  // lookup; anything gone since is left out. A session only, like `/api/auswahl`.
  if (req.method === "GET" && path === "/api/interactions/recent") {
    const opened = recentOpened(db, userId);
    const cards = selection(db, userId, opened, new Date(), pictures);
    const items = cards.flatMap((item, i) =>
      "missing" in item
        ? []
        : [{ ...item, at: opened[i]!.at, deviceName: opened[i]!.deviceName, recordedBy: opened[i]!.recordedBy }],
    );
    json(res, 200, { items: items.slice(0, RECENT_LIMIT) });
    return;
  }

  // Who is coming. Server-side rather than on the phone because there are two phones and
  // one household, and a guest added on one of them has to exist on the other.
  if (req.method === "GET" && path === "/api/people") {
    json(res, 200, { people: listPeople(db, userId) });
    return;
  }

  if (req.method === "GET" && path === "/api/collections") {
    json(res, 200, { collections: listCollections(db, userId) });
    return;
  }

  const itemsMatch = /^\/api\/collections\/(\d+)\/items$/.exec(path);
  if (req.method === "GET" && itemsMatch?.[1]) {
    json(res, 200, { items: collectionItems(db, userId, Number(itemsMatch[1]), pictures) });
    return;
  }

  // What has been ruled out, and whether it can be undone. Without this the interface can
  // only show what the phone in your hand happened to discard.
  if (req.method === "GET" && path === "/api/discarded") {
    json(res, 200, { items: listDiscarded(db, userId, { limit: num(q.get("limit")) ?? 200 }) });
    return;
  }

  // ---- notifications -----------------------------------------------------

  /**
   * What the phone needs before it can subscribe.
   *
   * The VAPID PUBLIC key is handed out here, which is what it is for: the browser passes it
   * to `pushManager.subscribe()` so the push service can later verify that a message came
   * from this server. The private key never leaves the process.
   *
   * `enabled: false` is a normal answer, not an error — it is how the notification screen
   * knows to say push is not configured rather than offering a switch that cannot work.
   */
  if (req.method === "GET" && path === "/api/push/config") {
    json(res, 200, {
      enabled: vapid !== null,
      publicKey: vapid ? b64u(vapid.publicKey) : null,
      kinds: KINDS,
      origin: requestOrigin(req, APP_ORIGIN),
      // Service workers and the Push API do not exist outside a secure context, so a phone on
      // a plain-http origin cannot subscribe at all. Saying so is more useful than a
      // permission dialog that never appears. Taken from THIS request — see `requestIsSecure`
      // for why one process behind a proxy cannot answer this from a single env var.
      secureOrigin: requestIsSecure(req),
    });
    return;
  }

  /** The registered devices, so the family can see which phones are switched on. */
  if (req.method === "GET" && path === "/api/push/subscriptions") {
    json(res, 200, { subscriptions: listSubscriptions(db, userId) });
    return;
  }

  /** Today's messages, for the in-app tray. Older ones are not kept — that is the rule. */
  if (req.method === "GET" && path === "/api/notifications") {
    json(res, 200, { items: todaysNotifications(db, userId) });
    return;
  }

  /** The bell state, for rendering the calendar. */
  if (req.method === "GET" && path === "/api/bookmarks") {
    json(res, 200, { ids: bookmarkedIds(db, userId), items: listBookmarks(db, userId, new Date(), pictures) });
    return;
  }

  // ---- writes ------------------------------------------------------------

  if (req.method === "POST") {
    const body = await readJsonBody(req);

    if (path === "/api/visits") {
      const outingId = Number(body["outingId"]);
      if (!Number.isInteger(outingId)) {
        json(res, 400, { error: "outingId required" });
        return;
      }
      const visit = addVisit(db, userId, {
        outingId,
        ...(typeof body["clientRef"] === "string" ? { clientRef: body["clientRef"] } : {}),
        ...(typeof body["visitedOn"] === "string" ? { visitedOn: body["visitedOn"] } : {}),
        // `null` has to mean "not rated", not zero. The phone sends `rating || null` for an
        // untapped star, and `Number(null)` is 0 — which then counts in `avg_rating`, drags a
        // 5/5 place under the fallback's `>= 4` threshold, and does it in `visit`, the one
        // table this project cannot rebuild from a pipeline run.
        rating: body["rating"] === undefined || body["rating"] === null
          ? null
          : Number(body["rating"]),
        kidsAges: Array.isArray(body["kidsAges"]) ? (body["kidsAges"] as number[]) : null,
        weather: typeof body["weather"] === "string" ? body["weather"] : null,
        note: typeof body["note"] === "string" ? body["note"] : null,
      }, via);
      json(res, visit.duplicate ? 200 : 201, visit);
      return;
    }

    // The browsing log behind "Zuletzt angesehen". A session only (no token reaches it), and
    // never logged: it is where the family looked. See `core/interactions.ts`.
    if (path === "/api/interactions") {
      const parsed = parseInteractions(body);
      if (typeof parsed === "string") {
        json(res, 400, { error: parsed });
        return;
      }
      recordInteractions(db, { userId, deviceId: viewer?.deviceId ?? null, ...parsed }, new Date());
      res.writeHead(204);
      res.end();
      return;
    }

    // Before the per-id routes so the shape of the URL reads as what it is. It cannot
    // actually collide with them — those all require digits — but a reader should not have
    // to check that to be sure.
    if (path === "/api/outings/unsnooze-all") {
      json(res, 200, { cleared: unsnoozeAll(db, userId) });
      return;
    }

    const snoozeMatch = /^\/api\/outings\/(\d+)\/snooze$/.exec(path);
    if (snoozeMatch?.[1]) {
      const days = Number(body["days"] ?? 60);
      const until = snooze(
        db,
        userId,
        Number(snoozeMatch[1]),
        days,
        typeof body["reason"] === "string" ? body["reason"] : undefined,
        via,
      );
      json(res, 200, { until });
      return;
    }

    const unsnoozeMatch = /^\/api\/outings\/(\d+)\/unsnooze$/.exec(path);
    if (unsnoozeMatch?.[1]) {
      unsnooze(db, userId, Number(unsnoozeMatch[1]));
      json(res, 200, { ok: true });
      return;
    }

    // Permanent. The interface is required to make this take more than one gesture
    // (ADR 0004) — the API cannot enforce that, so it is documented here and in the brief.
    const discardMatch = /^\/api\/outings\/(\d+)\/discard$/.exec(path);
    if (discardMatch?.[1]) {
      const outingId = Number(discardMatch[1]);
      const found = getOuting(db, userId, outingId);
      if (!found) {
        json(res, 404, { error: "no such outing" });
        return;
      }
      const reason = String(body["reason"] ?? "dull_for_kids");
      const valid = [...HARD_REASONS, ...SOFT_REASONS] as readonly string[];
      if (!valid.includes(reason)) {
        // The reason decides whether the discard is permanent, so an unrecognised one must
        // not be waved through into the database as if it meant something.
        json(res, 400, { error: "unknown reason", allowed: valid });
        return;
      }
      /**
       * WHOSE DISCARD THIS IS.
       *
       * The owner is the household: their judgement about a place IS the corpus, so it is
       * written unowned, the pipeline reads it and stops spending on the place, and the row
       * is retired for everybody — exactly what this endpoint has always done, and exactly
       * what it still does with `WASGEHT_AUTH=off`, where the viewer IS the owner.
       *
       * Anybody else — the test account this whole change exists for — writes a discard that
       * carries their user id. It hides the card for them (`core/outings.ts` filters on the
       * `outing_id` key) and touches nothing anyone else reads: not `outing.status`, not the
       * exclusions the next harvest consults. A tester cannot delete a place from the family's
       * app, which is the point.
       *
       * AND ONLY FOR A REASON ABOUT THE PLACE (`OWNER_CORPUS_REASONS`). "Not an outing", "dull
       * for kids", "no public access", "gone" and "junk source" are statements about the place,
       * true for every family. "Too far" and "unverifiable" are often this household's own
       * circumstance, and once strangers read the app they must not lose a place because it is
       * far from Eningen. So the owner's other discards are private household exclusions,
       * written exactly as anybody else's. With sign-in off nothing changes: every discard
       * there is the corpus's.
       *
       * Who curates is asked of the mode and the viewer, never of a missing viewer: with sign-in
       * on, "no viewer" is a guest or a token, and neither of those is the owner. "The owner" is
       * a person in the owner household (`curator`), not the `is_owner` flag, which no Google
       * account carries.
       */
      const curates = curator;
      if (typeof body["note"] === "string") checkText("Notiz", body["note"], MAX_NOTE_LENGTH);
      // With sign-in off (the owner's own laptop and pipeline install) every discard is the
      // corpus's, whatever the reason, exactly as before: there are no strangers to protect.
      const corpusWide =
        auth.mode === "off" || (curates && (OWNER_CORPUS_REASONS as readonly string[]).includes(reason));
      const result = discard(
        db,
        { outingId, lat: found.lat, lon: found.lon, name: found.name },
        reason as Reason,
        {
          ...(typeof body["note"] === "string" ? { note: body["note"] } : {}),
          decidedBy: "human",
          userId: corpusWide ? null : userId,
        },
      );
      if (corpusWide) {
        db.prepare("UPDATE outing SET status = 'rejected', updated_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          outingId,
        );
      }
      json(res, 200, result);
      return;
    }

    // Undo, for the reversible half only. A permanent discard stays permanent by design
    // (ADR 0004) and is reported as such rather than silently doing nothing.
    const undiscardMatch = /^\/api\/outings\/(\d+)\/undiscard$/.exec(path);
    if (undiscardMatch?.[1]) {
      const outingId = Number(undiscardMatch[1]);
      const row = db
        .prepare("SELECT id, lat, lon, name FROM outing WHERE id = ?")
        .get(outingId) as { id: number; lat: number; lon: number; name: string } | undefined;
      if (!row) {
        json(res, 404, { error: "no such outing" });
        return;
      }
      // The mirror of the discard above: the owner undoes the corpus's decision AND their
      // household's own (a soft discard of theirs is private, see the discard route); anybody
      // else undoes their own and only their own. Nobody else can reach the corpus's.
      const curates = curator;
      const keys = subjectKeys({ outingId, lat: row.lat, lon: row.lon, name: row.name });
      const own = reopen(db, keys, userId);
      const corpus = curates ? reopen(db, keys, null) : { removed: 0, permanent: 0 };
      const removed = own.removed + corpus.removed;
      const permanent = own.permanent + corpus.permanent;
      if (removed === 0 && permanent > 0) {
        json(res, 409, {
          error: "this discard is permanent and cannot be undone here",
          permanent,
        });
        return;
      }
      /**
       * Nothing of this account's was hiding the card, so the card is hidden by the corpus —
       * `listDiscarded` shows every rejected outing to everybody, because a corpus rejection
       * really does hide it for them too. Undoing it is not theirs to do.
       *
       * Said out loud rather than answered `{ ok: true, removed: 0 }`: that reads as success,
       * the card stays gone, and nothing explains why. A silent no-op that looks like it
       * worked is the failure mode `reopen`'s permanence count exists to prevent, and this is
       * the same failure by a different route.
       */
      if (removed === 0 && !curates) {
        json(res, 403, {
          error: "Das wurde für alle aussortiert — das lässt sich hier nicht zurückholen.",
        });
        return;
      }
      // Only when the corpus's decision was lifted, or nothing private was: undoing a private
      // discard never touches what everybody sees.
      if (curates && (corpus.removed > 0 || own.removed === 0)) {
        db.prepare(
          "UPDATE outing SET status = 'published', updated_at = ? WHERE id = ? AND status = 'rejected'",
        ).run(new Date().toISOString(), outingId);
      }
      json(res, 200, { ok: true, removed });
      return;
    }

    if (path === "/api/people") {
      try {
        json(res, 201, createPerson(db, userId, body));
      } catch (err) {
        personFailed(res, err);
      }
      return;
    }

    /**
     * Register a phone, or refresh the registration it already has.
     *
     * The body is what `PushSubscription.toJSON()` produces, plus an optional device label and
     * the four toggles. Upserted on the endpoint, so a page reload is not a new device.
     */
    if (path === "/api/push/subscribe") {
      const keys = (body["keys"] ?? {}) as Record<string, unknown>;
      try {
        json(res, 201, {
          subscription: subscribe(db, userId, {
            endpoint: String(body["endpoint"] ?? ""),
            p256dh: String(keys["p256dh"] ?? ""),
            auth: String(keys["auth"] ?? ""),
            deviceLabel:
              typeof body["deviceLabel"] === "string" ? body["deviceLabel"] : null,
            ...(body["toggles"] && typeof body["toggles"] === "object"
              ? { toggles: readToggles(body["toggles"] as Record<string, unknown>) }
              : {}),
          }),
        });
      } catch (err) {
        if (err instanceof SubscriptionError) json(res, err.status, { error: err.message });
        else throw err;
      }
      return;
    }

    if (path === "/api/push/unsubscribe") {
      const endpoint = String(body["endpoint"] ?? "");
      json(res, unsubscribe(db, userId, endpoint) ? 200 : 404, { ok: true });
      return;
    }

    /**
     * Send one notification to every registered phone, to prove the path works.
     *
     * Not a fake reminder: it says it is a test. The first time this is set up, the question
     * "did the phone get it" needs an answer that does not involve waiting until six o'clock,
     * and every other way of getting one would mean inventing a Termin.
     */
    if (path === "/api/push/test") {
      if (!vapid) {
        json(res, 503, { error: "push is not configured: no VAPID keypair in the environment" });
        return;
      }
      const testGate = pushTestLimit(String(userId), Date.now());
      if (!testGate.ok) {
        res.setHeader("retry-after", String(testGate.retryAfterSeconds));
        json(res, 429, { error: "Zu viele Tests. Bitte später noch einmal.", retryAfterSeconds: testGate.retryAfterSeconds });
        return;
      }
      const result = await fanOut(
        db,
        listSubscriptions(db, userId),
        {
          title: "was-geht",
          body: "Test — Benachrichtigungen funktionieren.",
          path: "/",
          tag: "test",
          kind: "test",
        },
        vapid,
      );
      json(res, 200, result);
      return;
    }

    const bookmarkMatch = /^\/api\/events\/(\d+)\/bookmark$/.exec(path);
    if (bookmarkMatch?.[1]) {
      const event = addBookmark(db, userId, Number(bookmarkMatch[1]), new Date(), via, pictures);
      if (!event) {
        // Either no such event or one that has already finished; `getEvent` cannot tell them
        // apart and neither answer would let the family do anything different.
        json(res, 404, { error: "no such event" });
        return;
      }
      json(res, 201, { bookmarked: true, event });
      return;
    }

    // The star's list. Finds this account's favourites list, or makes it with the fixed name
    // and kind, and answers its id; the place then goes in through `/items` like any other.
    // Separate from creating a list so a paired device may star a place on an account that has
    // never favourited anything, without being able to make any list it names.
    if (path === "/api/favourites") {
      json(res, 200, { id: favouritesCollection(db, userId, true) });
      return;
    }

    if (path === "/api/collections") {
      const name = String(body["name"] ?? "").trim();
      if (!name) {
        json(res, 400, { error: "name required" });
        return;
      }
      const kind = body["kind"] === "favourites" ? "favourites" : "list";
      try {
        json(res, 201, { id: createCollection(db, userId, name, kind) });
      } catch (err) {
        if (!(err instanceof CollectionConflict)) throw err;
        json(res, 409, { error: err.message });
      }
      return;
    }

    const collectionItemMatch = /^\/api\/collections\/(\d+)\/items$/.exec(path);
    if (collectionItemMatch?.[1]) {
      // A list id that is not this account's inserts nothing, and is reported as a list that
      // does not exist — which, from where this caller is standing, it does not.
      const added = addToCollection(
        db,
        userId,
        Number(collectionItemMatch[1]),
        Number(body["outingId"]),
        via,
      );
      if (!added) {
        json(res, 404, { error: "no such collection" });
        return;
      }
      json(res, 201, { ok: true });
      return;
    }
  }

  if (req.method === "PATCH") {
    /**
     * Turn one of the four kinds on or off for one phone.
     *
     * Per subscription rather than per household: the toggles are the answer to "does THIS
     * handset buzz", which is the one piece of notification state that is legitimately per
     * device. What is bookmarked, by contrast, is shared (ADR 0003).
     */
    if (path === "/api/push/toggles") {
      const body = await readJsonBody(req);
      const endpoint = String(body["endpoint"] ?? "");
      const updated = setToggles(db, userId, endpoint, readToggles(body));
      if (!updated) {
        json(res, 404, { error: "no such subscription" });
        return;
      }
      json(res, 200, { subscription: updated });
      return;
    }

    const personMatch = /^\/api\/people\/(\d+)$/.exec(path);
    if (personMatch?.[1]) {
      const body = await readJsonBody(req);
      try {
        json(res, 200, updatePerson(db, userId, Number(personMatch[1]), body));
      } catch (err) {
        personFailed(res, err);
      }
      return;
    }

    // The one endpoint that *creates* knowledge rather than deriving it: what the family
    // observed standing in front of the place. See core/facts.ts.
    const m = /^\/api\/outings\/(\d+)\/facts$/.exec(path);
    if (m?.[1]) {
      const outingId = Number(m[1]);
      const exists = db.prepare("SELECT 1 FROM outing WHERE id = ?").get(outingId);
      if (!exists) {
        json(res, 404, { error: "no such outing" });
        return;
      }
      const body = await readJsonBody(req);
      const result = setFacts(db, userId, outingId, body);
      if (result.updated.length === 0 && result.cleared.length === 0) {
        json(res, 400, { error: "nothing writable in that patch", ...result });
        return;
      }
      json(res, 200, result);
      return;
    }
  }

  if (req.method === "DELETE") {
    const bookmarkMatch = /^\/api\/events\/(\d+)\/bookmark$/.exec(path);
    if (bookmarkMatch?.[1]) {
      json(res, removeBookmark(db, userId, Number(bookmarkMatch[1])) ? 200 : 404, { bookmarked: false });
      return;
    }

    const personMatch = /^\/api\/people\/(\d+)$/.exec(path);
    if (personMatch?.[1]) {
      try {
        deletePerson(db, userId, Number(personMatch[1]));
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
      } catch (err) {
        personFailed(res, err);
      }
      return;
    }

    const m = /^\/api\/collections\/(\d+)\/items\/(\d+)$/.exec(path);
    if (m?.[1] && m[2]) {
      removeFromCollection(db, userId, Number(m[1]), Number(m[2]));
      json(res, 200, { ok: true });
      return;
    }
  }

  json(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  // Nobody may show this app inside their own page: framed, a confirm button (join a
  // household, pair a device) could be clicked through a disguise. Set once here, for every
  // page, asset and API answer; the CSP is for current browsers, X-Frame-Options for old ones.
  res.setHeader("content-security-policy", "frame-ancestors 'none'");
  res.setHeader("x-frame-options", "DENY");
  route(req, res).catch((err: unknown) => {
    if (err instanceof LimitError && !res.headersSent) {
      json(res, err.status, { error: err.message });
      return;
    }
    console.error("request failed", err);
    if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`was-geht api on http://${HOST}:${PORT}`);
  console.log(`serving static from ${PUBLIC_DIR}`);
  console.log(syncBootLine());
  console.log(readBootLine());
  console.log(assistBootLine());

  // Says which of the two gates is in force. "I added the address and nothing changed" is
  // otherwise a question that needs somebody to read the container's environment: an unset
  // WASGEHT_ALLOWED_EMAILS is not an error and looks identical from the outside to a set one
  // whose name was typed wrong. The addresses themselves are NOT printed — a log line is the
  // wrong place to keep a list of the family's mailboxes.
  if (auth.mode === "off") {
    console.log("sign-in: off — every request is the household");
  } else if (auth.publicMode === true) {
    console.log(
      "sign-in: google, PUBLIC — guests read without signing in, any verified Google account may sign up" +
        (auth.allowedEmails === null ? "" : " (WASGEHT_ALLOWED_EMAILS is set and ignored)"),
    );
  } else if (auth.allowedEmails === null) {
    console.log(
      "sign-in: google, no allowlist — any account Google admits may sign in. " +
        "Set WASGEHT_ALLOWED_EMAILS to a comma-separated list to narrow it.",
    );
  } else {
    console.log(`sign-in: google, ${auth.allowedEmails.size} address(es) allowed`);
  }
  console.log(PHOTO_UPLOADS ? "photo uploads: on" : "photo uploads: off — set WASGEHT_PHOTO_UPLOADS=on to let families send photos");
  if (auth.mode !== "off") {
    if (OWNER_EMAILS.length === 0) {
      console.warn("WASGEHT_ADMIN_EMAILS is not set: no Google account can review uploaded photos");
    } else {
      console.log(`admins: ${OWNER_EMAILS.length} address(es) on WASGEHT_ADMIN_EMAILS review uploaded photos`);
    }
  }

  if (ATTENTION_WEBHOOK.error) console.error(`attention: ${ATTENTION_WEBHOOK.error}`);
  else if (ATTENTION_WEBHOOK.url) console.log("attention: notices also go to WASGEHT_ATTENTION_WEBHOOK");

  // The nightly event refresh. Before the push block, which returns early without VAPID keys.
  const refresh = refreshSettingsFromEnv();
  if (refresh.error) console.error(`events refresh: ${refresh.error}`);
  const backup = backupSettingsFromEnv();
  if (backup.error) console.error(`backup: ${backup.error}`);
  // The night's notice goes to the admins' phones; without VAPID keys it is a log warning.
  const adminEmails = adminEmailsFromEnv();
  startEventsRefresh(db, refresh.settings, backup.settings, (text) =>
    notifyAdmins(db, text, { vapid, adminEmails, webhook: ATTENTION_WEBHOOK.url }),
  );
  console.log(
    refresh.settings.enabled
      ? `events refresh: nightly at ${refresh.settings.at}`
      : "events refresh: off — set WASGEHT_EVENTS_REFRESH=on to harvest events every night",
  );
  console.log(
    backup.settings.dir !== null
      ? `backup: nightly at ${refresh.settings.at} into ${backup.settings.dir}, newest ${backup.settings.keep} kept`
      : "backup: off — set WASGEHT_BACKUP_DIR to a mounted directory to copy the database every night",
  );

  // The self-hosted map's files: fetched on an empty volume, the tiles refreshed monthly.
  const mapFiles = mapFilesSettingsFromEnv();
  if (mapFiles.error) console.error(`map: ${mapFiles.error}`);
  startMapFiles(
    mapFiles.settings,
    TILES_DIR,
    bashRunner(SCRIPTS_DIR, { ...process.env, WASGEHT_TILES_DIR: TILES_DIR }),
  );
  console.log(
    mapFiles.settings.enabled
      ? `map download: on, into ${TILES_DIR}, tiles refreshed every 30 days`
      : "map download: off — set WASGEHT_MAP_DOWNLOAD=on to fetch the map files into the volume",
  );

  if (!vapid) {
    console.log(
      "push: disabled — set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT to enable it",
    );
    return;
  }

  // A hint at startup, not a verdict. Behind a reverse proxy this process is reached over
  // plain http on the inside while the phone is on https on the outside, so an http
  // APP_ORIGIN is a perfectly normal thing to see and the check cannot tell that case from a
  // genuinely insecure deployment. The real answer is per-request and lives in
  // `requestIsSecure`; this line only points at the likely cause when nothing works.
  if (!APP_ORIGIN.startsWith("https://") && !APP_ORIGIN.startsWith("http://localhost")) {
    console.warn(
      `push: APP_ORIGIN is ${APP_ORIGIN}. If that is also what the phone types, no phone can ` +
        "subscribe — service workers need https. If a reverse proxy terminates TLS in front " +
        "of this process, ignore this and set APP_ORIGIN to the public https address.",
    );
  }

  // The always-on clock. There is no browser-side way to wake a closed page at 18:00.
  startScheduler(db, vapid);
  console.log(`push: scheduler running (origin ${APP_ORIGIN})`);
});
