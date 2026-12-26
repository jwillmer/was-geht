import { createServer } from "node:http";
import type { Socket } from "node:net";
import { openDb } from "../db/index.ts";
import { dataKey } from "../db/seal.ts";
import { keyChangedUnderneath } from "../db/seal-state.ts";
import { startScheduler } from "../push/schedule.ts";
import { refreshSettingsFromEnv, startEventsRefresh } from "../pipeline/events-schedule.ts";
import { backupSettingsFromEnv } from "../pipeline/backup.ts";
import { notifyAdmins } from "../pipeline/attention.ts";
import { syncStartupLine } from "../sync/token.ts";
import { createApp } from "./app.ts";
import { assistBootLine, configFromEnv, readBootLine } from "./config.ts";
import { bashRunner, mapFilesSettingsFromEnv, startMapFiles } from "./map-files.ts";
import { openReadOnlyDb } from "./public.ts";

/**
 * The process: reads the settings, opens the database and the port, starts the clocks, and puts
 * all of it down again when it is told to stop. What a request gets is `app.ts`'s.
 */

const config = configFromEnv(process.env);
const { auth, vapid } = config;
const db = openDb(config.dbPath);
// Opened after `openDb`, which creates and migrates the file.
const publicDb = openReadOnlyDb(config.dbPath);
const answer = createApp(config, db, { publicDb });

/** The connections open right now, each with whether a request on it is being answered. */
const connections = new Map<Socket, boolean>();
const server = createServer((req, res) => {
  const { socket } = req;
  connections.set(socket, true);
  res.on("close", () => {
    if (!connections.has(socket)) return;
    connections.set(socket, false);
    if (stopping) socket.destroySoon();
  });
  answer(req, res);
});
server.on("connection", (socket) => {
  connections.set(socket, false);
  socket.on("close", () => connections.delete(socket));
});

/** Undoes what the start below set going; each clock adds its own. */
const clocks: Array<() => void> = [];

/** How long what is under way may still take once the process is told to stop. */
const STOP_WITHIN_MS = 5_000;

/**
 * A clean stop. In the container this is process 1, and Linux drops a signal process 1 does not
 * handle: without this every update waited out Docker's ten seconds and was then killed.
 *
 * Nothing new is taken on, and the process ends by itself once nothing is left to do. That covers
 * the requests under way and also what no request waits for: a reminder already handed to the
 * push service must be written down as sent, or the next start sends it a second time. A second
 * signal, or `STOP_WITHIN_MS`, ends it there and then: the journal undoes a half-written change.
 */
let stopping = false;
function stop(signal: string): void {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`${signal}: stopping`);
  for (const stopClock of clocks) stopClock();
  server.close();
  // A connection nothing is being answered on would keep the process up for as long as the other
  // side likes, also one opened ahead of time that never asked anything. Node's own
  // `closeIdleConnections` leaves the latter alone.
  for (const [socket, answering] of connections) if (!answering) socket.destroy();
  setTimeout(() => {
    console.error(`stopping: not everything was finished after ${STOP_WITHIN_MS / 1000}s`);
    process.exit(1);
  }, STOP_WITHIN_MS).unref();
  process.on("exit", (code) => {
    publicDb.close();
    db.close();
    if (code === 0) console.log("stopped");
  });
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

/** `data-key --apply` cannot see a server in another container, so the server looks too. */
const KEY_LOOK_MS = 5_000;
const key = dataKey();
const keyClock = setInterval(() => {
  const why = keyChangedUnderneath(db, key);
  if (why === null || stopping) return;
  console.error(`[db] ${why}`);
  process.exitCode = 1;
  stop("data key");
}, KEY_LOOK_MS);
clocks.push(() => clearInterval(keyClock));

server.listen(config.port, config.host, () => {
  console.log(`was-geht api on http://${config.host}:${config.port}`);
  console.log(`serving static from ${config.publicDir}`);
  console.log(syncStartupLine(config.syncGate));
  console.log(readBootLine(config));
  console.log(assistBootLine(config));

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
  console.log(config.photoUploads ? "photo uploads: on" : "photo uploads: off — set WASGEHT_PHOTO_UPLOADS=on to let families send photos");
  if (auth.mode !== "off") {
    if (config.ownerEmails.length === 0) {
      console.warn("WASGEHT_ADMIN_EMAILS is not set: no Google account can review uploaded photos");
    } else {
      console.log(`admins: ${config.ownerEmails.length} address(es) on WASGEHT_ADMIN_EMAILS review uploaded photos`);
    }
  }

  if (config.attentionWebhook.error) console.error(`attention: ${config.attentionWebhook.error}`);
  else if (config.attentionWebhook.url) console.log("attention: notices also go to WASGEHT_ATTENTION_WEBHOOK");

  // The nightly event refresh. Before the push block, which returns early without VAPID keys.
  const refresh = refreshSettingsFromEnv();
  if (refresh.error) console.error(`events refresh: ${refresh.error}`);
  const backup = backupSettingsFromEnv();
  if (backup.error) console.error(`backup: ${backup.error}`);
  // The night's notice goes to the admins' phones; without VAPID keys it is a log warning.
  const nightly = startEventsRefresh(db, refresh.settings, backup.settings, (text) =>
    notifyAdmins(db, text, { vapid, adminEmails: config.ownerEmails, webhook: config.attentionWebhook.url }),
  );
  if (nightly) clocks.push(() => clearInterval(nightly));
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
  const mapRefresh = startMapFiles(
    mapFiles.settings,
    config.tilesDir,
    bashRunner(config.scriptsDir, { ...process.env, WASGEHT_TILES_DIR: config.tilesDir }),
  );
  clocks.push(mapRefresh.stop);
  console.log(
    mapFiles.settings.enabled
      ? `map download: on, into ${config.tilesDir}, tiles refreshed every 30 days`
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
  if (!config.appOrigin.startsWith("https://") && !config.appOrigin.startsWith("http://localhost")) {
    console.warn(
      `push: APP_ORIGIN is ${config.appOrigin}. If that is also what the phone types, no phone can ` +
        "subscribe — service workers need https. If a reverse proxy terminates TLS in front " +
        "of this process, ignore this and set APP_ORIGIN to the public https address.",
    );
  }

  // The always-on clock. There is no browser-side way to wake a closed page at 18:00.
  const reminders = startScheduler(db, vapid);
  clocks.push(() => clearInterval(reminders));
  console.log(`push: scheduler running (origin ${config.appOrigin})`);
});
