import { after } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../db/index.ts";
import { dataKey, installSeal, SEALED, SEALED_COLUMNS } from "../db/seal.ts";
import { createApp } from "./app.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { configFromEnv } from "./config.ts";
import { DEVICE_COOKIE } from "./devices.ts";
import { openReadOnlyDb } from "./public.ts";

/**
 * A server to test against, on an empty database of its own, and the people who call it.
 *
 * Everything the server would read from the developer's shell is blanked, so what a test asserts
 * depends on the settings it names and nothing else. No request leaves the machine: see
 * `fakeUpstream`.
 */

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "server.ts");
const running: ChildProcess[] = [];
const stops: Array<() => void> = [];
const dirs: string[] = [];

/** A directory that is gone after the test file. */
export function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wg-api-"));
  dirs.push(dir);
  return dir;
}

/** A port the operating system has just confirmed is free. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * What the outside world answers. Weather gets a plausible reading, now and for every hour from
 * yesterday to the day after tomorrow, which the cache accepts as fresh. Google signs in one
 * new account whatever the code. Anything else is refused. Written without types it could not shed: its own source is what the child process runs.
 */
async function fakeUpstream(address: string): Promise<Response> {
  if (address === "https://oauth2.googleapis.com/token") {
    const claims = {
      iss: "accounts.google.com", aud: "1234.apps.googleusercontent.com", exp: 4000000000,
      sub: "77", email: "neu@example.com", email_verified: true, name: "Neu",
    };
    return new Response(JSON.stringify({ id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` }));
  }
  if (!address.includes("brightsky")) throw new Error("offline in tests");
  const h = 3600000;
  const base = Math.floor(Date.now() / h) * h;
  if (address.includes("current_weather")) {
    return new Response(JSON.stringify({ weather: { timestamp: new Date(base).toISOString(), temperature: 10 } }));
  }
  const rows = [];
  for (let i = -24; i <= 72; i++) rows.push({ timestamp: new Date(base + i * h).toISOString(), temperature: 10 });
  return new Response(JSON.stringify({ weather: rows }));
}

/** Everything the app under test asked the outside world for, in this process. */
export const upstreamCalls: string[] = [];

/** The test's own servers; `fetch` reaches these and nothing else. */
const ours = new Set<string>();
export const reachable = (origin: string): string => {
  ours.add(origin);
  return origin;
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input);
  if (ours.has(new URL(address).origin)) return realFetch(input, init);
  upstreamCalls.push(address);
  return fakeUpstream(address);
};

const OFFLINE = `--import=data:text/javascript,${encodeURIComponent(
  `const answer = ${fakeUpstream.toString()}; const real = globalThis.fetch;
   globalThis.fetch = (input, init) => 
     process.env.WG_PUSH_SERVICE && String(input).startsWith("https://fcm.googleapis.com/")
       ? real(process.env.WG_PUSH_SERVICE, init) : answer(String(input));`,
)}`;

export type Env = Record<string, string | undefined>;

/** What the server reads, blank, with every path inside `dir`. */
function cleanEnv(dir: string): Env {
  const blank = [
    "WASGEHT_AUTH", "WASGEHT_PUBLIC", "WASGEHT_ALLOWED_EMAILS", "WASGEHT_ADMIN_EMAILS",
    "WASGEHT_READ_TOKEN", "WASGEHT_ASSIST_TOKEN", "WASGEHT_SYNC_TOKEN", "WASGEHT_PHOTO_UPLOADS",
    "WASGEHT_OPERATOR_NAME", "WASGEHT_OPERATOR_ADDRESS", "WASGEHT_OPERATOR_EMAIL",
    "WASGEHT_ATTENTION_WEBHOOK", "WASGEHT_EVENTS_REFRESH", "WASGEHT_BACKUP_DIR", "WASGEHT_DUMPS",
    "WASGEHT_MAP_DOWNLOAD", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT",
  ];
  return {
    ...Object.fromEntries(blank.map((name) => [name, ""])),
    APP_ORIGIN: undefined,
    HOST: "127.0.0.1",
    WASGEHT_DB: join(dir, "was-geht.db"),
    WASGEHT_TILES_DIR: join(dir, "tiles"),
    WASGEHT_MEDIA: join(dir, "media"),
    WASGEHT_SUBMISSIONS: join(dir, "submissions"),
    WASGEHT_DUMP_DIR: join(dir, "dumps"),
  };
}

export type Instance = {
  origin: string;
  dbPath: string;
  /** The directory the database, tiles, media and submissions live in. */
  dir: string;
};
export type ProcessInstance = Instance & { child: ChildProcess; output: () => string };

/**
 * Makes the app's own connection refuse to write a personal value open. Temporary triggers belong
 * to one connection, so a test may still seed plain rows through `openTestDb`. This is what makes
 * a run of the suite with `WASGEHT_DATA_KEY` set find a statement that forgot `seal`.
 */
function refuseOpenValues(db: DatabaseSync): void {
  for (const { table, columns, same = [] } of SEALED_COLUMNS) {
    // The pipeline's own notes stay open: a push carries them.
    const only = table === "exclusion" ? "NEW.decided_by <> 'pipeline' AND " : "";
    for (const c of [...columns, ...same]) {
      const open = `${only}NEW.${c} IS NOT NULL AND substr(NEW.${c}, 1, ${SEALED.length}) <> '${SEALED}'`;
      const refuse = `BEGIN SELECT RAISE(ABORT, '${table}.${c} is written without seal'); END`;
      db.exec(`CREATE TEMP TRIGGER sealed_insert_${table}_${c} BEFORE INSERT ON main.${table} WHEN ${open} ${refuse};
               CREATE TEMP TRIGGER sealed_update_${table}_${c} BEFORE UPDATE OF ${c} ON main.${table}
                 WHEN NEW.${c} IS NOT OLD.${c} AND ${open} ${refuse}`);
    }
  }
}

/** The app on the settings in `env`, in this process: `createApp` behind a port. */
export async function startApp(env: Env): Promise<Instance> {
  const dir = scratchDir();
  const config = configFromEnv({ ...cleanEnv(dir), ...env });
  const db = openDb(config.dbPath);
  if (dataKey() !== null) refuseOpenValues(db);
  const publicDb = openReadOnlyDb(config.dbPath);
  const server = createServer(createApp(config, db, { publicDb }));
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  stops.push(() => {
    server.close();
    server.closeAllConnections();
    publicDb.close();
    db.close();
  });
  return { origin: reachable(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), dbPath: config.dbPath, dir };
}

/**
 * `server.ts` as a process of its own: for what it prints and how it starts and stops. With
 * `WG_PUSH_SERVICE` set to an address of the test's, what is sent to Google's push service goes there.
 */
export async function startServer(env: Env): Promise<ProcessInstance> {
  const port = await freePort();
  const dir = scratchDir();
  const settings: Env = { ...process.env, ...cleanEnv(dir), PORT: String(port), ...env };
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", OFFLINE, serverPath], {
    env: settings,
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.push(child);
  let seen = "";
  await new Promise<void>((resolve, reject) => {
    const fail = setTimeout(() => reject(new Error(`the server did not come up in 30s: ${seen}`)), 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      seen += chunk.toString();
      if (seen.includes("was-geht api on")) {
        clearTimeout(fail);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      seen += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(fail);
      reject(new Error(`the server exited with ${code}: ${seen}`));
    });
  });
  return { origin: reachable(`http://127.0.0.1:${port}`), dbPath: join(dir, "was-geht.db"), dir, child, output: () => seen };
}

after(() => {
  for (const stop of stops) stop();
  for (const child of running) child.kill("SIGKILL");
  // Windows holds the SQLite file for a moment after the process it belonged to is gone, and
  // a temp directory left behind is not worth failing a suite over.
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the operating system will get to it */
    }
  }
});

/**
 * Enough configuration for `authFromEnv` to accept the mode. Nothing ever talks to Google: every
 * test stops at the gate, which is decided before any round trip.
 */
export const GOOGLE = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: "http://localhost:8735",
};

/** Sign-in on, and guests may read. */
export const PUBLIC = { ...GOOGLE, WASGEHT_PUBLIC: "on" };

/** Strings of the shape the token gates demand. Not credentials. */
export const READ_TOKEN = "r".repeat(20) + "e".repeat(20) + "a".repeat(24);
export const ASSIST_TOKEN = "s".repeat(20) + "i".repeat(20) + "t".repeat(24);

export const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** Seals what a test wrote in plain, so that a read which forgot `unseal` answers `enc1:…`. */
function sealSeeds(db: DatabaseSync): void {
  for (const { table, columns, same = [] } of SEALED_COLUMNS) {
    // One test drops a table, to see what the app says then.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined) continue;
    const only = table === "exclusion" ? "decided_by <> 'pipeline' AND " : "";
    for (const c of [...columns, ...same]) {
      const seal = same.includes(c) ? "seal_same" : "seal";
      db.exec(`UPDATE ${table} SET ${c} = ${seal}(${c}) WHERE ${only}substr(${c}, 1, ${SEALED.length}) <> '${SEALED}'`);
    }
  }
}

/**
 * The server's database, for a test to seed or look into while the server runs. With a key set,
 * what was seeded is sealed when the handle is closed.
 */
export function openTestDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  installSeal(db);
  db.exec("PRAGMA busy_timeout = 5000");
  if (dataKey() !== null) {
    const close = db.close.bind(db);
    db.close = () => {
      sealSeeds(db);
      close();
    };
  }
  return db;
}

const hash = (raw: string): string => createHash("sha256").update(raw).digest("hex");

/** A live session for `userId`, minted the way `openSession` does: the `Cookie` header's value. */
export function sessionCookieFor(dbPath: string, userId = 1): string {
  const raw = randomBytes(24).toString("base64url");
  const db = openTestDb(dbPath);
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, '2026-09-02T00:00:00Z', '2099-01-01T00:00:00Z', '2026-09-02T00:00:00Z', NULL)`,
  ).run(hash(raw), userId);
  db.close();
  return `${SESSION_COOKIE}=${raw}`;
}

/** A paired device of `userId`: the `Cookie` header's value and its row. */
export function pairedDevice(dbPath: string, userId = 1, name = "Tablet"): { cookie: string; id: number } {
  const token = randomBytes(32).toString("base64url");
  const db = openTestDb(dbPath);
  const now = new Date().toISOString();
  const id = Number(
    db.prepare(
      `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(userId, name, hash(token), now, now, now).lastInsertRowid,
  );
  db.close();
  return { cookie: `${DEVICE_COOKIE}=${token}`, id };
}

export const deviceCookieFor = (dbPath: string, userId = 1): string => pairedDevice(dbPath, userId).cookie;
