import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DB_PATH } from "../db/index.ts";
import { type VapidKeys, vapidFromEnv } from "../push/crypto.ts";
import { attentionWebhookFromEnv } from "../pipeline/attention.ts";
import { dumpSettingsFromEnv } from "../pipeline/dumps.ts";
import type { SubmissionDirs } from "../core/submissions.ts";
import { assistGateFrom, MIN_SYNC_TOKEN_LENGTH, readGateFrom, type SyncGate, syncGateFrom } from "../sync/token.ts";
import { ASSIST_WRITES } from "./assist.ts";
import { type AuthConfig, authFromEnv } from "./auth.ts";
import { legalPageFiller } from "./legal.ts";

/**
 * What the server is told from outside, read once at boot (`configFromEnv`) and handed to
 * `createApp`. No request reads the environment.
 */

/** A bearer token's door: open with its token, or shut with the reason for the boot log. */
export type TokenGate = { on: true; token: string } | { on: false; why: string };

export type Config = {
  port: number;
  host: string;
  publicDir: string;
  scriptsDir: string;
  dbPath: string;

  /**
   * The rendition store `photos:store` writes into.
   *
   * Derived from the database path rather than configured separately, because the two must live
   * on the same volume: `data/` is the bind mount, and a media directory anywhere else would be
   * inside the image and would vanish on the next `--build`.
   */
  mediaDir: string;

  /**
   * The map tiles `scripts/tiles.sh` writes, next to the database for the same reason as
   * `mediaDir`: on the bind-mounted volume, so a refreshed file needs no image rebuild.
   */
  tilesDir: string;

  /** Where the nightly dumps land; the same setting the scheduler writes with. */
  dumpDir: string;

  /** Where uploaded photos wait for review, beside the renditions and never inside them. */
  submissionDirs: SubmissionDirs;

  /**
   * Where this app is served from, as the phones see it.
   *
   * Read once from the environment rather than written into the manifest or the service worker,
   * because the domain is a deployment decision and appears in three places that must agree.
   * Nothing in the request path depends on it — deep links are relative and the service worker
   * resolves them against whatever origin is actually serving it, which is the only origin that
   * can be right. It is used to say out loud, at startup, whether push can work at all.
   */
  appOrigin: string;

  /**
   * The VAPID keypair, or null.
   *
   * Null is a supported state: the app runs, the notification screen says push is unavailable,
   * and nothing throws. A household that has not generated keys should not get a container that
   * refuses to start.
   */
  vapid: VapidKeys | null;

  /**
   * Google sign-in, off unless `WASGEHT_AUTH=google`.
   *
   * Off is the default so that `pnpm api` on a laptop, the test suite and the container all keep
   * working with no credentials configured. `authFromEnv` throws rather than silently falling back
   * when the mode is `google` and a credential is missing — a server that believes it is locked and
   * is not is the one failure here worth refusing to boot over.
   */
  auth: AuthConfig;

  /** The corpus push from the pipeline's machine, `WASGEHT_SYNC_TOKEN`; see `sync.ts`. */
  syncGate: SyncGate;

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
  readGate: TokenGate;

  /**
   * The voice assistant's env key, `WASGEHT_ASSIST_TOKEN`: everything the read token opens, plus
   * exactly `ASSIST_WRITES` (`api/assist.ts`), as `HOUSEHOLD_USER_ID`. Same rules as the read token,
   * and off when it equals either other token — one string must never open two doors.
   *
   * With sign-in ON it only reads: nobody signed in sees what the sentinel writes, so its writes
   * are refused with a pointer to the household key (`assistKeyCaller`), which replaces it.
   */
  assistGate: TokenGate;

  /**
   * Whether families may send photos, `WASGEHT_PHOTO_UPLOADS=on`. Off by default: the feature is
   * built but parked (decided 2026-12-11). Off, every `/api/photos/…` route answers 404, `/auth/me`
   * says `photoUploads: false`, and the app shows no photo button and no "Meine Fotos". Photos
   * already approved stay on their cards.
   */
  photoUploads: boolean;

  /** Where the admins' notices also go, besides push (`WASGEHT_ATTENTION_WEBHOOK`). */
  attentionWebhook: { url: string | null; error: string | null };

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
  ownerEmails: readonly string[];

  /** Puts the operator's name and address into a legal page. */
  fillLegalPage: (html: string) => string;
};

export const READ_ROUTES: ReadonlySet<string> = new Set(["/api/events", "/api/outings", "/api/weather"]);

export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  const port = Number(env.PORT ?? 8735);
  const appOrigin = env.APP_ORIGIN ?? `http://localhost:${port}`;
  const dataDir = dirname(resolve(env.WASGEHT_DB ?? "data/was-geht.db"));
  const mediaDir = env.WASGEHT_MEDIA ? env.WASGEHT_MEDIA : join(dataDir, "media");

  const syncGate = syncGateFrom(env);
  const readGate = ((): TokenGate => {
    const gate = readGateFrom(env);
    if (gate.on && syncGate.on && gate.token === syncGate.token) return { on: false, why: "same-as-sync" };
    return gate;
  })();
  const assistGate = ((): TokenGate => {
    const gate = assistGateFrom(env);
    if (gate.on && syncGate.on && gate.token === syncGate.token) return { on: false, why: "same-as-sync" };
    // Against the configured read token rather than `readGate`, which may itself be off.
    const read = readGateFrom(env);
    if (gate.on && read.on && gate.token === read.token) return { on: false, why: "same-as-read" };
    return gate;
  })();

  const ownerEmails = [
    ...new Set(
      (env["WASGEHT_ADMIN_EMAILS"] ?? "")
        .split(/[,;\s]+/)
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.length > 0),
    ),
  ];
  for (const entry of ownerEmails) {
    if (entry.split("@").length !== 2) {
      console.warn(
        `[auth] WASGEHT_ADMIN_EMAILS entry ${JSON.stringify(entry)} is not an address. ` +
          "It will match nobody. Separate addresses with commas.",
      );
    }
  }

  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    publicDir: resolve(fileURLToPath(import.meta.url), "../../../public"),
    scriptsDir: resolve(fileURLToPath(import.meta.url), "../../../scripts"),
    dbPath: env.WASGEHT_DB ?? DB_PATH,
    mediaDir,
    tilesDir: env.WASGEHT_TILES_DIR ?? join(dataDir, "tiles"),
    dumpDir: dumpSettingsFromEnv(env).dir,
    submissionDirs: { submissions: env.WASGEHT_SUBMISSIONS ?? join(dataDir, "submissions"), media: mediaDir },
    appOrigin,
    vapid: vapidFromEnv(env),
    auth: authFromEnv(env, appOrigin),
    syncGate,
    readGate,
    assistGate,
    photoUploads: (env["WASGEHT_PHOTO_UPLOADS"] ?? "").trim().toLowerCase() === "on",
    attentionWebhook: attentionWebhookFromEnv(env),
    ownerEmails,
    fillLegalPage: legalPageFiller(env),
  };
}

/** One line for the boot log: whether the assistant's env key opens anything, and if not, why. */
export const assistBootLine = ({ auth, assistGate }: Config): string => {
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

/** The same for the read token. */
export const readBootLine = ({ readGate }: Config): string => {
  if (readGate.on) return `read token: enabled for GET ${[...READ_ROUTES].join(", ")}`;
  if (readGate.why === "too-short") {
    return `read token: DISABLED — WASGEHT_READ_TOKEN is shorter than ${MIN_SYNC_TOKEN_LENGTH} characters`;
  }
  if (readGate.why === "same-as-sync") {
    return "read token: DISABLED — WASGEHT_READ_TOKEN must differ from WASGEHT_SYNC_TOKEN";
  }
  return "read token: off";
};
