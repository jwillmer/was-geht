import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_COOKIE } from "./auth.ts";
import { DEVICE_COOKIE } from "./devices.ts";

/**
 * `POST /api/guest/import` through a real server: a signed-in person only, the usual cross-site
 * check, its own body limit, the importer's refusals as 400/413, and a replay that writes nothing.
 * The merge rules themselves are `core/guest-import.test.ts`'s.
 */

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "server.ts");
const running: ChildProcess[] = [];
const dirs: string[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** No upstream in tests. */
const OFFLINE = `--import=data:text/javascript,${encodeURIComponent(
  `globalThis.fetch = async () => { throw new Error("offline in tests"); };`,
)}`;

type Instance = { origin: string; dbPath: string };

async function startServer(env: Record<string, string>): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-import-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", OFFLINE, serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      WASGEHT_DB: dbPath,
      WASGEHT_TILES_DIR: join(dir, "tiles"),
      WASGEHT_PUBLIC: "",
      WASGEHT_ALLOWED_EMAILS: "",
      WASGEHT_READ_TOKEN: "",
      WASGEHT_ASSIST_TOKEN: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.push(child);
  await new Promise<void>((resolve, reject) => {
    const fail = setTimeout(() => reject(new Error("the server did not come up in 20s")), 20_000);
    let seen = "";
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
  return { origin: `http://127.0.0.1:${port}`, dbPath };
}

after(() => {
  for (const child of running) child.kill();
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the operating system will get to it */
    }
  }
});

const PUBLIC = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: "http://localhost:8735",
  WASGEHT_PUBLIC: "on",
};
/** A string of the shape the token gates demand. Not a credential. */
const READ_TOKEN = "r".repeat(20) + "e".repeat(20) + "a".repeat(24);

function open(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** Account 2 in a household of its own, signed in; and two published places. */
function seed(dbPath: string): string {
  const raw = randomBytes(24).toString("base64url");
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  add.run(9001, "eins", "Eins", "eins", now, now);
  add.run(9002, "zwei", "Zwei", "zwei", now, now);
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, 'sub-2', 'u2@example.org', 'Gast Familie', 0, ?, ?)`,
  ).run(now, now);
  const household = Number(
    db.prepare("INSERT INTO household (name, created_at, created_by) VALUES ('Gast', ?, 2)").run(now).lastInsertRowid,
  );
  db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (2, ?, 'owner', ?)").run(household, now);
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, 2, ?, '2099-01-01T00:00:00Z', ?, NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"), now, now);
  db.close();
  return `${SESSION_COOKIE}=${raw}`;
}

function pairDevice(dbPath: string): string {
  const token = randomBytes(32).toString("base64url");
  const db = open(dbPath);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
     VALUES (2, 'Tablet', ?, ?, ?, ?)`,
  ).run(createHash("sha256").update(token).digest("hex"), now, now, now);
  db.close();
  return `${DEVICE_COOKIE}=${token}`;
}

const store = (over: Record<string, unknown> = {}) => ({
  version: 1,
  importId: "3f0e8c1e-0000-4000-8000-000000000001",
  favourites: [9001],
  visits: [{ clientRef: "v-1", outingId: 9001, visitedOn: "2026-10-01", rating: 5 }],
  discards: [{ outingId: 9002, reason: "too_far" }],
  ...over,
});

const post = (origin: string, headers: Record<string, string>, body: unknown) =>
  fetch(`${origin}/api/guest/import`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

function counts(dbPath: string): Record<string, number> {
  const db = open(dbPath);
  const out: Record<string, number> = {};
  for (const t of ["visit", "collection_item", "exclusion", "guest_import", "household"]) {
    out[t] = (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  }
  db.close();
  return out;
}

test("a signed-in person imports their guest store once; a replay answers the same and writes nothing", async () => {
  const app = await startServer(PUBLIC);
  const me = seed(app.dbPath);

  const first = await post(app.origin, { cookie: me }, store());
  assert.equal(first.status, 200);
  const result = (await first.json()) as { importId: string; imported: Record<string, number> };
  assert.equal(result.importId, store().importId);
  assert.equal(result.imported["visits"], 1);
  assert.equal(result.imported["discards"], 1);
  const after1 = counts(app.dbPath);
  assert.equal(after1["visit"], 1);
  assert.equal(after1["guest_import"], 1);

  const again = await post(app.origin, { cookie: me }, store());
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), result, "the stored answer");
  assert.deepEqual(counts(app.dbPath), after1, "nothing written twice");

  // The visit is the household's now.
  const list = (await (await fetch(`${app.origin}/api/outings?visited=1`, { headers: { cookie: me } })).json()) as {
    items: Array<{ id: number }>;
  };
  assert.deepEqual(list.items.map((o) => o.id), [9001]);
});

test("everybody but a signed-in person is refused, and nothing is written", async () => {
  const app = await startServer({ ...PUBLIC, WASGEHT_READ_TOKEN: READ_TOKEN });
  const me = seed(app.dbPath);
  const before = counts(app.dbPath);

  const guest = await post(app.origin, {}, store());
  assert.equal(guest.status, 401);
  assert.equal(((await guest.json()) as { reason?: string }).reason, "guest");

  const device = await post(app.origin, { cookie: pairDevice(app.dbPath) }, store());
  assert.equal(device.status, 403, "a paired tablet");

  const token = await post(app.origin, { authorization: `Bearer ${READ_TOKEN}` }, store());
  assert.equal(token.status, 401, "a token caller");

  const forged = await post(app.origin, { cookie: me, "sec-fetch-site": "cross-site", origin: "https://evil.example" }, store());
  assert.equal(forged.status, 403, "from another site");

  assert.equal((await fetch(`${app.origin}/api/guest/import`, { headers: { cookie: me } })).status, 405);
  assert.deepEqual(counts(app.dbPath), before);

  const off = await startServer({ WASGEHT_AUTH: "off" });
  assert.equal((await post(off.origin, {}, store())).status, 403, "sign-in off: no account to import into");
});

test("a bad payload is 400, a too large one 413, with the importer's reason", async () => {
  const app = await startServer(PUBLIC);
  const me = seed(app.dbPath);
  const before = counts(app.dbPath);

  const cases: Array<[unknown, number, string]> = [
    ["{not json", 400, "payload"],
    [store({ version: 2 }), 400, "version"],
    [store({ importId: "" }), 400, "payload"],
    [store({ visits: "lots" }), 400, "payload"],
    [store({ favourites: Array.from({ length: 2001 }, () => 9001) }), 413, "too_large"],
    // Over the body limit itself: 2.1 MB of note.
    [store({ discards: [{ outingId: 9002, reason: "too_far", note: "x".repeat(2_100_000) }] }), 413, "too_large"],
  ];
  for (const [body, status, reason] of cases) {
    const res = await post(app.origin, { cookie: me }, body);
    assert.equal(res.status, status, reason);
    assert.equal(((await res.json()) as { reason?: string }).reason, reason);
  }
  const plain = await fetch(`${app.origin}/api/guest/import`, {
    method: "POST",
    headers: { cookie: me, "content-type": "text/plain" },
    body: JSON.stringify(store()),
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(counts(app.dbPath), before);

  // A store over the usual 1 MB API limit but under its own is accepted.
  const big = await post(app.origin, { cookie: me }, store({ discards: [{ outingId: 9002, reason: "too_far", note: "y".repeat(1_200_000) }] }));
  assert.equal(big.status, 200);
});
