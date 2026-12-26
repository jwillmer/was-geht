import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { ANON_USER_ID, type Db, HOUSEHOLD_USER_ID } from "../db/index.ts";
import {
  addToCollection,
  collectionItems,
  countOutings,
  favouriteIds,
  listDiscarded,
  addVisit,
  CollectionConflict,
  createCollection,
  deleteCollection,
  deleteVisit,
  favouritesCollection,
  getOuting,
  listCollections,
  listOutings,
  metadata,
  renameCollection,
  removeFromCollection,
  snooze,
  matchingIds,
  textSearchMode,
  unsnooze,
  unsnoozeAll,
} from "../core/outings.ts";
import {
  discard,
  HARD_REASONS,
  hiddenByHand,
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
import { publicEvent } from "../core/public.ts";
import { eventRange, getEvent, listEvents, listHosts } from "../core/events.ts";
import { MAX_TOWN_LENGTH } from "../core/town.ts";
import { normalizeName } from "../lib/geo.ts";
import { countLabel, HOST_KINDS } from "../core/hosts.ts";
import { getWeather } from "../core/weather.ts";
import { listWorthIt, type WorthItWeather } from "../core/worth-it.ts";
import { readingsOf } from "../core/search.ts";
import { semanticSearch } from "../core/semantic.ts";
import { addBookmark, bookmarkedIds, listBookmarks, removeBookmark } from "../core/bookmarks.ts";
import { b64u } from "../push/crypto.ts";
import {
  KINDS,
  type Kind,
  listSubscriptions,
  setToggles,
  subscribe,
  SubscriptionError,
  unsubscribe,
} from "../push/subscriptions.ts";
import { todaysNotifications } from "../push/schedule.ts";
import { notifyAdmins } from "../pipeline/attention.ts";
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
import {
  type AuthConfig,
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
import { anonMay, deviceMay, ROUTE_CLASSES, routeMatcher } from "./routes.ts";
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
import { type Config, READ_ROUTES, type TokenGate } from "./config.ts";
import { routeSync, SYNC_PREFIX } from "./sync.ts";
import { bearerFrom, tokenAccepted } from "../sync/token.ts";
import {
  ASSIST_WRITES_PER_HOUR,
  assistWrite,
  isAssistWrite,
  keyedRateLimiter,
  rateLimiter,
  withHousehold,
} from "./assist.ts";
import { assistScope, memberCount } from "../core/household.ts";
import { checkText, MAX_NOTE_LENGTH } from "../core/limits.ts";
import { writeLimiter } from "./write-limit.ts";
import { sha256hex } from "./codes.ts";
import { parseSelection, selection } from "./auswahl.ts";
import { createDevice, DeviceError, listDevices, newPairing, revoke } from "./devices.ts";
import { parseInteractions, recentOpened, recordInteractions, RECENT_LIMIT } from "../core/interactions.ts";
import {
  answerError,
  BodyTooLarge,
  BodyUnreadable,
  decodePath,
  HttpError,
  json,
  numberParams,
  readJsonBody,
  readRawBody,
  requestUrl,
} from "./http.ts";
import { llmsTxt, robotsLine, sitemapXml, withHomeText } from "./discovery.ts";
import { eventIcs } from "./ics.ts";
import { overviewPage } from "./overview.ts";
import { handleWellKnown } from "./well-known.ts";
import { entryPage, withPage } from "./pages.ts";
import { LEGAL_CLEAN_URLS, LEGAL_PAGES } from "./legal.ts";
import { createStaticFiles, serveMedia, type StaticFiles } from "./static.ts";
import { serveTiles } from "./tiles.ts";
import { handlePublic } from "./public.ts";
import { handlePublicMcp } from "../mcp/public.ts";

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

/** What every handler works with. */
type App = {
  config: Config;
  db: Db;
  /**
   * The open data (`/api/public/v1`, `/mcp`; ADR 0006), read through a connection that cannot
   * write.
   */
  publicDb: Db;
  files: StaticFiles;
  /**
   * Whether this household is the owner's: the one the `is_owner` account belongs to, or one with
   * a member whose address is on `WASGEHT_ADMIN_EMAILS`. Its people curate (`curatorFor`): they
   * review uploaded photos and discard a place for everybody. It sees the same pictures as
   * everybody else. Read per request, like the viewer's household itself, so a join or a removal
   * takes effect on the next one. The address is the one Google last vouched for
   * (`email_verified`, refreshed at every sign-in).
   */
  ownerHousehold: (householdId: number) => boolean;
  /** 30 writes an hour; see `rateLimiter`. The env token's own window. */
  assistLimit: ReturnType<typeof rateLimiter>;
  /** The same 30 an hour, for each household key apart. */
  assistKeyLimit: ReturnType<typeof keyedRateLimiter>;
  /** Failed pairing codes: 20 an hour per caller address, 1000 an hour in all. See `pairingFailureLimit`. */
  redeemFailureLimit: ReturnType<typeof pairingFailureLimit>;
  /** Wrong household invite codes (preview and join together), the same limits, counted apart. */
  inviteFailureLimit: ReturnType<typeof pairingFailureLimit>;
  /** Everything a signed-in account or its devices write, and apart from it what the pages report by themselves. */
  accountWrites: ReturnType<typeof writeLimiter>;
  accountReports: ReturnType<typeof writeLimiter>;
  /** Test notifications: 5 in ten minutes for each account. */
  pushTestLimit: ReturnType<typeof keyedRateLimiter>;
  /** Uploads in flight: see `UPLOADS_IN_FLIGHT_MAX`. */
  uploads: { perUser: Map<number, number>; total: number };
};

/**
 * The whole app as one request handler, on the settings and the database it is given. It opens
 * no port, reads no environment and starts no timer; `server.ts` does.
 */
export function createApp(config: Config, db: Db, { publicDb }: { publicDb: Db }): RequestListener {
  const { ownerEmails } = config;
  const ownerHouseholdQuery = db.prepare(
    `SELECT 1 FROM household_member m JOIN app_user u ON u.id = m.user_id
      WHERE m.household_id = ?
        AND (u.is_owner = 1${ownerEmails.length > 0 ? ` OR lower(unseal(u.email)) IN (${ownerEmails.map(() => "?").join(", ")})` : ""})
      LIMIT 1`,
  );
  const app: App = {
    config,
    db,
    publicDb,
    files: createStaticFiles({ publicDir: config.publicDir, origin: config.appOrigin }),
    ownerHousehold: (householdId) => ownerHouseholdQuery.get(householdId, ...ownerEmails) !== undefined,
    assistLimit: rateLimiter(ASSIST_WRITES_PER_HOUR, 3_600_000),
    assistKeyLimit: keyedRateLimiter(ASSIST_WRITES_PER_HOUR, 3_600_000),
    redeemFailureLimit: pairingFailureLimit(),
    inviteFailureLimit: pairingFailureLimit(),
    accountWrites: writeLimiter(),
    accountReports: writeLimiter(),
    pushTestLimit: keyedRateLimiter(5, 600_000),
    uploads: { perUser: new Map(), total: 0 },
  };
  return (req, res) => {
    // Nobody may show this app inside their own page: framed, a confirm button (join a
    // household, pair a device) could be clicked through a disguise. Set once here, for every
    // page, asset and API answer; the CSP is for current browsers, X-Frame-Options for old ones.
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
    res.setHeader("x-frame-options", "DENY");
    // A file is what its type says, and another site learns our address but not the page.
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
    route(app, req, res).catch((err: unknown) => answerError(req, res, err));
  };
}

/** Whether this request is the read-token caller on one of its routes. Never logs the header. */
const readTokenCaller = (readGate: TokenGate, req: IncomingMessage, path: string): boolean =>
  readGate.on
  && req.method === "GET"
  && READ_ROUTES.has(path)
  && tokenAccepted(bearerFrom(req), readGate.token);

/** The assistant's routes: the read token's GETs and exactly `ASSIST_WRITES`. */
const assistRoute = (req: IncomingMessage, path: string): boolean =>
  (req.method === "GET" && READ_ROUTES.has(path)) || isAssistWrite(req.method, path);

/** Whether this request is the env assist caller on one of its routes. Never logs the header. */
const assistCaller = (assistGate: TokenGate, req: IncomingMessage, path: string): boolean =>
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
function assistKeyCaller(db: Db, req: IncomingMessage, path: string): AssistKeyViewer | null {
  if (!assistRoute(req, path)) return null;
  const key = bearerFrom(req);
  if (key === undefined) return null;
  const scope = assistScope(db, key, new Date().toISOString());
  if (scope === null) return null;
  return { userId: scope.userId, householdId: scope.householdId, via: "assist", limitId: sha256hex(key) };
}

/**
 * WHO SPEAKS FOR THE CORPUS — reviews uploaded photos, and discards a place for everybody:
 * sign-in off, or a PERSON in the owner household (`ownerHousehold`). Not
 * `viewer.isOwner` alone: that flag sits only on the `local:household` row, which no Google
 * account ever becomes (`openSession`), so with sign-in on it would leave nobody to curate.
 * Never a device or a token: a wall tablet and the voice assistant may not publish a photo or
 * retire a place for everybody.
 */
const curatorFor = (app: App, viewer: Viewer | null): boolean =>
  app.config.auth.mode === "off" || (viewer?.kind === "user" && app.ownerHousehold(viewer.householdId));

/** The most `POST /api/guest/import` reads: a guest store at its row caps, with room to spare. */
const GUEST_IMPORT_MAX_BYTES = 2_000_000;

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

/** The id of a place there is, out of a body or an address. */
function knownOuting(db: Db, raw: unknown): number {
  const id = Number(raw ?? NaN);
  if (!Number.isSafeInteger(id)) throw new HttpError(400, "Es fehlt, um welchen Ort es geht.");
  if (db.prepare("SELECT 1 FROM outing WHERE id = ?").get(id) === undefined) {
    throw new HttpError(404, "Diesen Ort gibt es nicht.");
  }
  return id;
}

/** An id out of an address. More digits than SQLite can bind name a row nobody has. */
const rowId = (digits: string): number => (Number.isSafeInteger(Number(digits)) ? Number(digits) : 0);

/** A whole number from `lo` to `hi`, or the sentence that says what is allowed. */
function wholeNumber(raw: unknown, lo: number, hi: number, otherwise: string): number {
  const n = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new HttpError(400, otherwise);
  return n;
}

/** How long the worth-it list waits for the weather before ranking without it. */
const WEATHER_WAIT_MS = 1500;

/**
 * The weather for `order=worth_it`: the reading `getWeather` gives (cached, never forced), or —
 * when the cache has expired and Bright Sky is slow — an unknown day after `WEATHER_WAIT_MS`, so
 * the tablet's list never waits on an upstream. The fetch carries on and fills the cache for
 * the next request; weather fit then simply moves nothing this once.
 */
async function weatherForRanking(db: Db): Promise<WorthItWeather> {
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
  "/ki",
  // What search engines and AI assistants ask for by these names. Without guests the site map
  // answers 404 and the other two name nothing but what is open anyway.
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
]);
const PUBLIC_PREFIXES = ["/auth/", "/fonts/"];

/**
 * Judged on the path `static.ts` will actually open, not on the one the request wrote.
 *
 * `/fonts/%2e%2e/js/app.js` arrives with a pathname that still starts with `/fonts/` — the URL
 * parser leaves a percent-encoded `..` alone — and `static.ts` then decodes and normalises it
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
function guestMay(auth: AuthConfig, req: IncomingMessage, path: string): boolean {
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

const expiredCookie = (auth: AuthConfig, on: boolean): string => {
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
  app: App,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  viewer: Viewer | null,
): Promise<void> {
  const { config, db } = app;
  const { auth } = config;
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
    if (expired) res.setHeader("set-cookie", [sessionCookie(auth, null), expiredCookie(auth, false)]);
    else if (marker) res.setHeader("set-cookie", expiredCookie(auth, false));
    json(res, 200, {
      mode: auth.mode,
      viewer,
      householdMembers: viewer === null ? null : memberCount(db, viewer.householdId),
      // Whether the photo review is this viewer's (`curatorFor`). Only with sign-in on, so with
      // sign-in off this answer is what it was.
      ...(auth.mode !== "off" ? { reviewer: curatorFor(app, viewer) } : {}),
      // Whether photo uploads are switched on at all (`WASGEHT_PHOTO_UPLOADS`).
      photoUploads: config.photoUploads,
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
    // Google sends the browser back to APP_ORIGIN, and the cookie that remembers this sign-in is
    // only there if it was set there. So a sign-in begun under another address (the home network's,
    // an alias) moves over first. Once only: a proxy that rewrites Host must not make it a loop.
    const home = new URL(auth.redirectUri);
    if (req.headers.host !== home.host && !url.searchParams.has("hier")) {
      const start = new URL("/auth/google/start?hier=1", home);
      const wanted = sameSitePath(url.searchParams.get("weiter"));
      if (wanted !== null) start.searchParams.set("weiter", wanted);
      redirect(res, start.href);
      return;
    }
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

/**
 * The API and sign-in paths answered without asking who is calling: the open data and the corpus
 * push. Every other one is behind the gate, whatever anybody adds to `routeAboveGate`.
 */
export const ABOVE_GATE = ["/api/public", SYNC_PREFIX] as const;

const CLASSIFIED = [...new Set(ROUTE_CLASSES.map((r) => r.path))].map(routeMatcher);

/**
 * What answers before anybody is asked who they are. True when it did.
 */
async function routeAboveGate(app: App, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { config, db } = app;
  const path = url.pathname;

  /**
   * The open data, ABOVE the gate and independent of public mode (ADR 0006): anybody may read
   * it, cookies and bearers are ignored, and with `WASGEHT_PUBLIC` off it answers all the same —
   * publishing the corpus is a separate decision from letting guests browse the app.
   *
   * Links in it are built on `APP_ORIGIN`, as the dumps build theirs, never on the request's
   * Host header: these answers are cached publicly for five minutes and handed on to others,
   * so their addresses must be the canonical ones and not whatever a caller wrote.
   */
  if (handleWellKnown(req, res, config.appOrigin)) return true;
  if (await handlePublicMcp(req, res, { db: app.publicDb, origin: config.appOrigin })) return true;
  if (handlePublic(req, res, { db: app.publicDb, origin: config.appOrigin, dumpsDir: config.dumpDir })) return true;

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
    return true;
  }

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
  if (path.startsWith(SYNC_PREFIX)) {
    await routeSync(path, req, res, db, config.syncGate);
    return true;
  }

  // `/impressum/` and friends, for everybody and ahead of the gate: a typed or pasted trailing
  // slash must not send a stranger to the sign-in page instead of the page the law wants open.
  const slashless = path.replace(/\/+$/, "");
  if (slashless !== path && LEGAL_CLEAN_URLS.has(slashless) && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(301, { location: `${slashless}${url.search}` });
    res.end();
    return true;
  }

  return false;
}

async function route(app: App, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { config, db } = app;
  const { auth } = config;
  const url = requestUrl(req);
  const path = url.pathname;
  const q = url.searchParams;

  // A handler for a new `/api/` path cannot end up above the gate by where it was written: for
  // those paths nothing up there is asked, unless `ABOVE_GATE` names them.
  const isRoute = path.startsWith("/api/") || path.startsWith("/auth/");
  if ((!isRoute || ABOVE_GATE.some((p) => path.startsWith(p))) && await routeAboveGate(app, req, res, url)) return;

  const viewer: Viewer | null = auth.mode === "off" ? null : viewerFor(db, auth, req);

  // `viewerFor` slides the session row forward on use; the browser has to hear about it too, or
  // the cookie expires on the ninetieth day after sign-in however much the phone was used. Set
  // here rather than at each writeHead: headers set this way survive the header objects below.
  // Never on a file: those may be kept by caches on the way, and whatever is kept there is handed
  // to the next visitor, cookie and all. The page itself and every API answer still carry it.
  if (viewer?.renewed === true && (isRoute || !/^\/(media|tiles)\/|\.[a-z0-9]+$/i.test(path))) {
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
  const envAssist = viewer === null && assistCaller(config.assistGate, req, path);
  const readToken = auth.mode !== "off" && viewer === null && readTokenCaller(config.readGate, req, path);
  // Sign-in off: no household key at all, only the env token. With nobody signed in there is
  // no person to have made or revoked a key, so it would be a second, unmanaged credential.
  const assistKey =
    auth.mode !== "off" && viewer === null && !envAssist && !readToken ? assistKeyCaller(db, req, path) : null;
  if (auth.mode === "off" && !envAssist && isAssistWrite(req.method, path) && bearerFrom(req) !== undefined) {
    json(res, 401, { error: "Bei ausgeschalteter Anmeldung schreibt nur der Assistenz-Token." });
    return;
  }
  const assist = envAssist || assistKey !== null;
  const reader = auth.mode !== "off" && viewer === null && (readToken || assist);
  // Public mode: nobody signed in, no token, and something a guest may read (`guestMay`).
  const guest = auth.mode !== "off" && viewer === null && !reader && guestMay(auth, req, path);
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
   * No route without a decision about who may use it. One missing from `ROUTE_CLASSES`
   * (`routes.ts`) does not exist, wherever its handler is written.
   */
  if (isRoute && !CLASSIFIED.some((re) => re.test(path))) {
    json(res, 404, { error: "not found" });
    return;
  }

  /**
   * No state change on a cookie session from another site. See `crossSiteWrite`.
   *
   * Asked of every request that carries one of our cookies, and of every write to `/auth/`, where the
   * request may carry no cookie YET: a forged pairing would sign the family's
   * browser in as somebody else's device. The bearer-token callers (sync above the gate, the assistant, the read key) carry no cookie and no browser headers, and pass.
   */
  const cookies = req.headers["cookie"];
  const cookieSession =
    cookieFrom(cookies, SESSION_COOKIE) !== null || cookieFrom(cookies, DEVICE_COOKIE) !== null;
  if ((cookieSession || path.startsWith("/auth/")) && crossSiteWrite(req)) {
    json(res, 403, { error: "Anfrage von einer fremden Seite abgelehnt." });
    return;
  }

  if (viewer !== null && path.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(req.method ?? "")) {
    const retryAfterSeconds = (path === "/api/interactions" ? app.accountReports : app.accountWrites)(viewer.userId, Date.now());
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
  const curator = curatorFor(app, viewer);
  /** Spread into every picture read. */
  const pictures = { freeImagesOnly };
  // What a paired device writes is marked as its own; computed from the viewer, never the body.
  const via = viewer?.kind === "device" ? `device:${viewer.deviceId}` : undefined;

  // Everything still running here without a session got through on the public list, and none
  // of those paths may be answered with the app shell. See `static.ts`.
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
    res.setHeader("set-cookie", [sessionCookie(auth, null), expiredCookie(auth, true)]);
  }

  // Ahead of `static.ts`, which falls back to index.html for anything it cannot find: a
  // missing picture would otherwise be answered with the whole app as an `image/webp`.
  if (path.startsWith("/media/")) {
    await serveMedia(path, req, res, db, config.mediaDir, freeImagesOnly);
    return;
  }
  if (path.startsWith("/tiles/")) {
    await serveTiles(path, req, res, config.tilesDir);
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
      const html = Buffer.from(await app.files.page(path === "/koppeln" ? "koppeln.html" : "haushalt.html"));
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
      const html = Buffer.from(config.fillLegalPage(await app.files.page(legal)));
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
    const waiting = app.redeemFailureLimit.waitFor(caller, now);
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
      code = (await readJsonBody(req)).code;
    } catch {
      code = null; // answered below exactly like a wrong code, and counted like one
    }
    const paired = redeem(db, code);
    if (paired === null) {
      // Wrong, expired, used, revoked and unreadable all look the same from outside. Only
      // failures count: a household pairing five tablets in a row is not an attack.
      const retryAfterSeconds = app.redeemFailureLimit.fail(caller, now);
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
    await routeAuth(app, path, req, res, url, viewer);
    return;
  }

  // `/login` is the one route that must NOT fall through to the app shell. `static.ts` answers
  // anything it cannot find with index.html, so without this the error redirects below would
  // hand back the whole application and the reason for the refusal would never be shown.
  if (path === "/login") {
    const page = new URL(url.href);
    page.pathname = "/login.html";
    if (await app.files.serve(page, req, res, { shell: !signedOut })) return;
    json(res, 404, { error: "not found" });
    return;
  }

  // A Termin for the phone's calendar. Behind the gate, so it is as public as the app is.
  const ics = /^\/termine\/(\d+)\.ics$/.exec(path);
  if (ics?.[1] && (req.method === "GET" || req.method === "HEAD")) {
    const event = publicEvent(app.publicDb, rowId(ics[1]), { origin: config.appOrigin });
    if (event === null) {
      json(res, 404, { error: "Diesen Termin gibt es nicht oder nicht mehr." });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `inline; filename="termin-${event.id}.ics"`,
      "cache-control": "no-cache",
    });
    res.end(eventIcs(event, new Date()));
    return;
  }

  // What search engines and assistants look for by name. The site map lists the app's pages, so it
  // exists only where a stranger may open them.
  if (req.method === "GET" || req.method === "HEAD") {
    const listed = auth.publicMode === true;
    // The page about assistants, named only where it is there to be read.
    const ki = existsSync(join(config.publicDir, "ki.html"));
    if (path === "/llms.txt") {
      await app.files.answer(req, res, llmsTxt(config.appOrigin, listed), { type: "text/plain; charset=utf-8" });
      return;
    }
    if (path === "/sitemap.xml") {
      if (listed) await app.files.answer(req, res, sitemapXml(app.publicDb, config.appOrigin, ki), { type: "application/xml; charset=utf-8" });
      else json(res, 404, { error: "not found" });
      return;
    }
    if (path === "/robots.txt" && listed) {
      const robots = `${(await app.files.page("robots.txt")).trimEnd()}\n\n${robotsLine(config.appOrigin)}\n`;
      await app.files.answer(req, res, robots, { type: "text/plain; charset=utf-8" });
      return;
    }
    const overview = listed && !signedOut ? overviewPage(app.publicDb, path, config.appOrigin) : null;
    if (overview !== null) {
      await app.files.answer(req, res, overview);
      return;
    }
    if (/^\/ausfluege(\/|$)/.test(path) && listed && !signedOut) {
      json(res, 404, { error: "not found" });
      return;
    }
    if (path === "/" && listed && !signedOut) {
      const shell = await app.files.page("index.html");
      await app.files.answer(req, res, withHomeText(shell, app.publicDb, config.appOrigin, ki));
      return;
    }
  }

  // A place or a Termin by its address, with what a link preview, a search engine or an assistant
  // reads before any script runs. Only where strangers may use the app; the app itself starts
  // from the same page either way.
  if (auth.publicMode === true && !signedOut && (req.method === "GET" || req.method === "HEAD")) {
    const page = entryPage(app.publicDb, path, { origin: config.appOrigin });
    if (page !== null) {
      const shell = await app.files.page("index.html");
      await app.files.answer(req, res, withPage(shell, page), { status: page.found ? 200 : 404 });
      return;
    }
  }

  if (!path.startsWith("/api/")) {
    if (await app.files.serve(url, req, res, { shell: !signedOut })) return;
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
    const gate = assistKey === null ? app.assistLimit(Date.now()) : app.assistKeyLimit(assistKey.limitId, Date.now());
    if (!gate.ok) {
      res.setHeader("retry-after", String(gate.retryAfterSeconds));
      json(res, 429, { error: "too many writes", retryAfterSeconds: gate.retryAfterSeconds });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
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
      link: `${config.appOrigin.replace(/\/+$/, "")}/koppeln#${pairing.code}`,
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
      send(inviteCreate(db, me, now, config.appOrigin));
      return;
    }
    const inviteMatch = /^\/api\/household\/invites\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && inviteMatch?.[1]) {
      send(inviteCancel(db, me, Number(inviteMatch[1])));
      return;
    }
    if (req.method === "POST" && path === "/api/household/invite/preview") {
      send(invitePreview(db, app.inviteFailureLimit, clientAddress(req), me, body, now));
      return;
    }
    if (req.method === "POST" && path === "/api/household/join") {
      send(householdJoin(db, app.inviteFailureLimit, clientAddress(req), me, body, now));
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
    if (!config.photoUploads) {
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
        const mine = app.uploads.perUser.get(userId) ?? 0;
        if (mine >= UPLOADS_IN_FLIGHT_PER_USER || app.uploads.total >= UPLOADS_IN_FLIGHT_MAX) {
          res.setHeader("retry-after", "10");
          res.setHeader("connection", "close");
          json(res, 429, { error: "Gerade wird schon ein Foto verarbeitet. Bitte gleich noch einmal.", reason: "busy" });
          return;
        }
        if (!UPLOAD_TYPES.test(String(req.headers["content-type"] ?? ""))) {
          photoRefusal(res, "not_an_image");
          return;
        }
        app.uploads.perUser.set(userId, mine + 1);
        app.uploads.total++;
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
          }, config.submissionDirs);
          json(res, 201, { id: created.id, status: created.status });
          // The admins hear of it on their phones; nobody else's app changes. The link opens
          // the review page, which is not in any menu.
          if (created.status === "pending") {
            const place = db.prepare("SELECT name FROM outing WHERE id = ?").get(Number(photoUpload[1])) as
              { name: string } | undefined;
            void notifyAdmins(db, `Neues Foto wartet auf Prüfung${place ? `: ${place.name}` : ""}`, {
              vapid: config.vapid,
              adminEmails: config.ownerEmails,
              path: "/#/fotos-pruefen",
              title: "Neues Foto",
              webhook: config.attentionWebhook.url,
            });
          }
          return;
        } finally {
          app.uploads.total--;
          const left = (app.uploads.perUser.get(userId) ?? 1) - 1;
          if (left > 0) app.uploads.perUser.set(userId, left);
          else app.uploads.perUser.delete(userId);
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
        const emailOf = db.prepare("SELECT unseal(email) AS email FROM app_user WHERE id = ?");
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
          file = await readFile(previewPath(db, Number(photoPreview[1]), reviews, config.submissionDirs));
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
        json(res, 200, { image_id: await approve(db, Number(photoApprove[1]), userId, reviews, config.submissionDirs) });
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
          if (!(err instanceof BodyUnreadable)) return;
        }
        const reason = typeof body["reason"] === "string" ? body["reason"] : null;
        await reject(db, Number(photoReject[1]), userId, reason, reviews, config.submissionDirs);
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }

      if (photoOne?.[1]) {
        await withdraw(db, Number(photoOne[1]), userId, config.submissionDirs);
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
      // Whom to tell about a mistake. Only where strangers use the app: at home everybody knows.
      ...(auth.publicMode === true && config.operatorEmail !== null ? { contact: config.operatorEmail.split("@") } : {}),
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
    const n = numberParams(q, ["maxDrive", "ring", "limit", "offset"]);
    const town = townParam(q);
    if (typeof town === "string") {
      json(res, 400, { error: town });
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
        indoor: q.get("indoor") === "1",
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
      ? listWorthIt(db, userId, filter, await weatherForRanking(db), new Date())
      : null;
    // `total` is the size of the whole result set, not of this page: the deck shows
    // "noch 87 offen" and paging through 661 outings on a phone would be absurd.
    const items = worthIt ? worthIt.items : listOutings(db, userId, filter);
    // The assistant's yes/no answers about the household, for the assist key only: the read
    // key's answer stays exactly what it was. See `withHousehold`.
    const favourites = assist ? favouriteIds(db, userId) : null;
    // The rows `total` counts, page or not; the worth-it list never holds a snoozed one.
    const found = worthIt ? { ...filter, includeSnoozed: false } : filter;
    const search = query ? (ranked ? "semantic" : textSearchMode(db, userId, found)) : null;
    json(res, 200, {
      total: worthIt ? worthIt.total : countOutings(db, userId, filter),
      items: favourites ? items.map((o) => withHousehold(o, favourites)) : items,
      // So the UI can say "Volltextsuche" when the local model is off rather than pretending:
      // `text` when tags or summaries matched too, `name` when only names did, `synonym` when an
      // everyday word stood for something else, and `read_as` then says for what.
      search,
      ...(query && search === "synonym"
        ? { read_as: readingsOf(db, userId, query, matchingIds(db, userId, found)) }
        : {}),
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
    const n = numberParams(q, ["maxDrive", "days", "limit"]);
    const town = townParam(q);
    if (typeof range === "string" || typeof town === "string") {
      json(res, 400, { error: typeof range === "string" ? range : town });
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
        includeFull: q.get("includeFull") === "1", bookmarkedBy: userId,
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
    const n = numberParams(q, ["maxDrive", "days"]);
    const hosts = listHosts(db, {
      maxDriveMinutes: n.maxDrive ?? 60,
      ...(n.days === undefined ? {} : { withinDays: n.days }),
      includeFull: q.get("includeFull") === "1", bookmarkedBy: userId,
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
    const key = decodePath(outingMatch[1]);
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
    json(res, 200, { items: listDiscarded(db, userId, {
      limit: numberParams(q, ["limit"]).limit ?? 200,
      // With sign-in off every discard is written as the corpus's, and this household makes them all.
      corpusIsOwn: auth.mode === "off",
      curates: curator,
    }) });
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
      enabled: config.vapid !== null,
      publicKey: config.vapid ? b64u(config.vapid.publicKey) : null,
      kinds: KINDS,
      origin: requestOrigin(req, config.appOrigin),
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
      const outingId = knownOuting(db, body["outingId"]);
      const visit = addVisit(db, userId, {
        outingId,
        ...(typeof body["clientRef"] === "string" ? { clientRef: body["clientRef"] } : {}),
        ...(typeof body["visitedOn"] === "string" ? { visitedOn: body["visitedOn"] } : {}),
        // `null` has to mean "not rated", not zero. The phone sends `rating || null` for an
        // untapped star, and `Number(null)` is 0 — which then counts in `avg_rating`, drags a
        // 5/5 place under the fallback's `>= 4` threshold, and does it in `visit`, the one
        // table this project cannot rebuild from a pipeline run.
        rating: body["rating"] === undefined || body["rating"] === null ? null : Number(body["rating"]),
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
      const days = wholeNumber(body["days"] ?? 60, 1, 3650, "Bitte zwischen einem Tag und zehn Jahren wählen.");
      const until = snooze(
        db,
        userId,
        knownOuting(db, snoozeMatch[1]),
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

    // Undo of what this household hid itself, whatever the reason. A hard discard of the
    // pipeline's stays permanent by design (ADR 0004) and is reported as such rather than
    // silently doing nothing.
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
      // household's own (some of theirs are private, see the discard route); anybody
      // else undoes their own and only their own. Nobody else can reach the corpus's.
      const curates = curator;
      const keys = subjectKeys({ outingId, lat: row.lat, lon: row.lon, name: row.name });
      const own = reopen(db, keys, userId);
      const byHand = curates
        && db.prepare(`SELECT 1 FROM outing o WHERE o.id = ? AND ${hiddenByHand("o.id")}`).get(outingId) !== undefined;
      const corpus = curates ? reopen(db, keys, null, byHand) : { removed: 0, permanent: 0 };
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
      // discard never touches what everybody sees. And only when no hard one is left (ADR 0004).
      if (curates && corpus.permanent === 0 && (corpus.removed > 0 || own.removed === 0)) {
        db.prepare(
          "UPDATE outing SET status = 'published', updated_at = ? WHERE id = ? AND status = 'rejected'",
        ).run(new Date().toISOString(), outingId);
      }
      // Their own entry is gone, and the place stays away all the same: the page has to say so.
      const gone = db.prepare("SELECT 1 FROM outing WHERE id = ? AND status = 'rejected'").get(outingId) !== undefined;
      json(res, 200, { ok: true, removed, ...(gone ? { stillHidden: true } : {}) });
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
      if (!config.vapid) {
        json(res, 503, { error: "push is not configured: no VAPID keypair in the environment" });
        return;
      }
      const testGate = app.pushTestLimit(String(userId), Date.now());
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
        config.vapid,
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
        knownOuting(db, body["outingId"]),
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

    const listMatch = /^\/api\/collections\/(\d+)$/.exec(path);
    if (listMatch?.[1]) {
      const id = rowId(listMatch[1]);
      const { name: wanted } = await readJsonBody(req);
      const name = typeof wanted === "string" ? wanted.trim() : "";
      if (!name) throw new HttpError(400, "Bitte einen Namen für die Liste angeben.");
      try {
        if (!renameCollection(db, userId, id, name)) throw new HttpError(404, "Diese Liste gibt es nicht.");
      } catch (err) {
        if (!(err instanceof CollectionConflict)) throw err;
        throw new HttpError(409, err.message);
      }
      json(res, 200, { id, name });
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
      // `ageMs` comes with an answer that waited in a phone's outbox; see `setFacts`.
      const { ageMs, ...answers } = await readJsonBody(req);
      const result = setFacts(db, userId, outingId, answers, ageMs);
      if (result.updated.length === 0 && result.cleared.length === 0) {
        json(res, 400, { error: "nothing writable in that patch", ...result });
        return;
      }
      json(res, 200, result);
      return;
    }
  }

  if (req.method === "DELETE") {
    const visitMatch = /^\/api\/visits\/(\d+)$/.exec(path);
    if (visitMatch?.[1]) {
      if (!deleteVisit(db, userId, rowId(visitMatch[1]))) throw new HttpError(404, "Diesen Besuch gibt es nicht.");
      json(res, 200, { ok: true });
      return;
    }

    const listMatch = /^\/api\/collections\/(\d+)$/.exec(path);
    if (listMatch?.[1]) {
      if (!deleteCollection(db, userId, rowId(listMatch[1]))) throw new HttpError(404, "Diese Liste gibt es nicht.");
      json(res, 200, { ok: true });
      return;
    }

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
