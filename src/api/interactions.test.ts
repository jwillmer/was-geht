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
import { createHouseholdOfOne } from "../core/household.ts";

/**
 * What a paired device does is recorded under its user, marked as the device's: `via` on the
 * four writes it may make, and the interaction log behind "Zuletzt angesehen". Driven through a
 * real server, like `gate.test.ts`, because who the writer is comes from the viewer the gate
 * resolved, never from the body.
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

type Instance = { origin: string; dbPath: string };

async function startServer(env: Record<string, string>): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-interactions-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", serverPath], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", WASGEHT_DB: dbPath, ...env },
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

const GOOGLE = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: "http://localhost:8735",
};
// Long random-looking strings of the shape the token rules demand. Not credentials: they exist
// for the length of one child process.
const READ_TOKEN = "a".repeat(20) + "b".repeat(20) + "c".repeat(20);
const ASSIST_TOKEN = "d".repeat(20) + "e".repeat(20) + "f".repeat(20);

const NOW = "2026-09-02T00:00:00Z";

function open(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** A session cookie for `userId`, creating that account if it is not user 1. */
function signIn(dbPath: string, userId = 1): string {
  const raw = randomBytes(24).toString("base64url");
  const db = open(dbPath);
  db.prepare(
    `INSERT OR IGNORE INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, 'B', 0, ?, ?)`,
  ).run(userId, `sub-${userId}`, `u${userId}@example.com`, NOW, NOW);
  createHouseholdOfOne(db, userId, "B", NOW);
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, '2099-01-01T00:00:00Z', ?, NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"), userId, NOW, NOW);
  db.close();
  return `${SESSION_COOKIE}=${raw}`;
}

/** A paired device of user 1 named "Wohnzimmer"; only the sha256 is stored, as `redeem` does. */
function pairDevice(dbPath: string): { cookie: string; id: number } {
  const token = randomBytes(32).toString("base64url");
  const db = open(dbPath);
  const now = new Date().toISOString();
  const id = Number(
    db.prepare(
      `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
       VALUES (1, 'Wohnzimmer', ?, ?, ?, ?)`,
    ).run(createHash("sha256").update(token).digest("hex"), now, now, now).lastInsertRowid,
  );
  db.close();
  return { cookie: `${DEVICE_COOKIE}=${token}`, id };
}

/** Places 9001..9004 and one event far enough ahead that the clock never retires it. */
function seed(dbPath: string): void {
  const db = open(dbPath);
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  for (const id of [9001, 9002, 9003, 9004]) add.run(id, `o-${id}`, `Ort ${id}`, `ort ${id}`, NOW, NOW);
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (7001, 'test', 'x1', 'Eningen unter Achalm', 'Laternenlauf', 'laternenlauf',
             '2099-12-01T17:00:00', 1, 48.5, 9.3, 10, ?, ?)`,
  ).run(NOW, NOW);
  db.close();
}

const send = (origin: string, method: string, path: string, cookie: string, body?: unknown) =>
  fetch(`${origin}${path}`, {
    method,
    headers: { cookie, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test("a device's visit, bookmark, snooze and list entry carry its mark; a person's carry none", async () => {
  const app = await startServer(GOOGLE);
  seed(app.dbPath);
  const user = signIn(app.dbPath);
  const device = pairDevice(app.dbPath);
  const created = await send(app.origin, "POST", "/api/collections", user, { name: "Sommer" });
  assert.equal(created.status, 201);
  const list = ((await created.json()) as { id: number }).id;

  // The body tries to set `via` on every write; the server must ignore it.
  const forged = { via: "assist" };
  for (const [cookie, outing] of [[device.cookie, 9001], [user, 9002]] as const) {
    const visit = await send(app.origin, "POST", "/api/visits", cookie, { outingId: outing, ...forged });
    assert.equal(visit.status, 201);
    assert.equal((await send(app.origin, "POST", `/api/outings/${outing}/snooze`, cookie, { days: 3, ...forged })).status, 200);
    assert.equal((await send(app.origin, "POST", `/api/collections/${list}/items`, cookie, { outingId: outing, ...forged })).status, 201);
  }
  assert.equal((await send(app.origin, "POST", "/api/events/7001/bookmark", device.cookie, forged)).status, 201);

  const db = open(app.dbPath);
  const mark = `device:${device.id}`;
  const via = (sql: string, ...args: number[]) =>
    (db.prepare(sql).get(...args) as { via: string | null } | undefined)?.via;
  assert.equal(via("SELECT via FROM visit WHERE outing_id = ?", 9001), mark);
  assert.equal(via("SELECT via FROM snooze WHERE outing_id = ?", 9001), mark);
  assert.equal(via("SELECT via FROM collection_item WHERE outing_id = ?", 9001), mark);
  assert.equal(via("SELECT via FROM event_bookmark WHERE event_id = ?", 7001), mark);
  assert.equal(via("SELECT via FROM visit WHERE outing_id = ?", 9002), null);
  assert.equal(via("SELECT via FROM snooze WHERE outing_id = ?", 9002), null);
  assert.equal(via("SELECT via FROM collection_item WHERE outing_id = ?", 9002), null);
  db.close();

  // A person's bookmark of the same event: deleted and set again by the user, unmarked.
  assert.equal((await send(app.origin, "DELETE", "/api/events/7001/bookmark", user)).status, 200);
  assert.equal((await send(app.origin, "POST", "/api/events/7001/bookmark", user, forged)).status, 201);
  const again = open(app.dbPath);
  const row = again.prepare("SELECT via FROM event_bookmark WHERE event_id = ?").get(7001) as { via: string | null };
  assert.equal(row.via, null);
  again.close();
});

test("interactions are recorded once per ten minutes, with the device, and bad input is a 400", async () => {
  const app = await startServer(GOOGLE);
  seed(app.dbPath);
  const user = signIn(app.dbPath);
  const device = pairDevice(app.dbPath);

  const post = (cookie: string, body: unknown) => send(app.origin, "POST", "/api/interactions", cookie, body);
  assert.equal((await post(device.cookie, { kind: "opened", items: ["o9001", "e7001", "o404"] })).status, 204);
  assert.equal((await post(device.cookie, { kind: "opened", items: ["o9001"] })).status, 204);
  assert.equal((await post(user, { kind: "shown", items: ["o9001", "o9002"] })).status, 204);
  for (const bad of [
    { kind: "opened", items: ["x1"] },
    { kind: "seen", items: ["o9001"] },
    { kind: "opened", items: Array.from({ length: 21 }, (_, i) => `o${i}`) },
    { kind: "opened" },
  ]) {
    assert.equal((await post(user, bad)).status, 400, JSON.stringify(bad));
  }

  const db = open(app.dbPath);
  const rows = db
    .prepare("SELECT device_id, kind, outing_id, event_id FROM interaction ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  db.close();
  assert.deepEqual(rows, [
    { device_id: device.id, kind: "opened", outing_id: 9001, event_id: null },
    { device_id: device.id, kind: "opened", outing_id: null, event_id: 7001 },
    { device_id: null, kind: "shown", outing_id: 9001, event_id: null },
    { device_id: null, kind: "shown", outing_id: 9002, event_id: null },
  ]);
});

test("recently viewed: newest first, with cards and the device's name, and only one's own", async () => {
  const app = await startServer(GOOGLE);
  seed(app.dbPath);
  const user = signIn(app.dbPath);
  const other = signIn(app.dbPath, 2);
  const device = pairDevice(app.dbPath);
  const db = open(app.dbPath);
  const add = db.prepare(
    "INSERT INTO interaction (user_id, household_id, device_id, kind, outing_id, event_id, at) VALUES (1, 1, ?, ?, ?, ?, ?)",
  );
  add.run(null, "opened", 9001, null, "2026-11-01T10:00:00Z");
  add.run(device.id, "opened", null, 7001, "2026-11-01T11:00:00Z");
  add.run(null, "shown", 9003, null, "2026-11-01T12:00:00Z"); // shown is not "viewed"
  add.run(device.id, "opened", 9002, null, "2026-11-01T09:00:00Z");
  add.run(null, "opened", 9002, null, "2026-11-01T13:00:00Z");
  // An event that has since finished is left out, not shown as a gap.
  db.prepare(
    `INSERT INTO event (id, source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES (7002, 'test', 'x2', 'Eningen unter Achalm', 'Vorbei', 'vorbei',
             '2001-01-01T17:00:00', 1, 48.5, 9.3, 10, ?, ?)`,
  ).run(NOW, NOW);
  add.run(null, "opened", null, 7002, "2026-11-01T14:00:00Z");
  db.close();

  const res = await send(app.origin, "GET", "/api/interactions/recent", user);
  assert.equal(res.status, 200);
  const { items } = (await res.json()) as {
    items: Array<{ ref: string; kind: string; at: string; deviceName: string | null; card: Record<string, unknown> }>;
  };
  assert.deepEqual(items.map((i) => [i.ref, i.kind, i.at, i.deviceName]), [
    ["o9002", "outing", "2026-11-01T13:00:00Z", null],
    ["e7001", "event", "2026-11-01T11:00:00Z", "Wohnzimmer"],
    ["o9001", "outing", "2026-11-01T10:00:00Z", null],
  ]);
  assert.equal(items[0]?.card["name"], "Ort 9002");
  assert.equal(items[1]?.card["title"], "Laternenlauf");

  // The device sees its user's history; another account sees none of it.
  assert.equal(((await (await send(app.origin, "GET", "/api/interactions/recent", device.cookie)).json()) as { items: unknown[] }).items.length, 3);
  const theirs = await send(app.origin, "GET", "/api/interactions/recent", other);
  assert.equal(theirs.status, 200);
  assert.deepEqual(await theirs.json(), { items: [] });
});

test("neither the read nor the assist token reaches the browsing log", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seed(app.dbPath);
  for (const token of [READ_TOKEN, ASSIST_TOKEN]) {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const read = await fetch(`${app.origin}/api/interactions/recent`, { headers });
    assert.equal(read.status, 401);
    const write = await fetch(`${app.origin}/api/interactions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "opened", items: ["o9001"] }),
    });
    assert.equal(write.status, 401);
  }
  const db = open(app.dbPath);
  assert.equal((db.prepare("SELECT count(*) AS n FROM interaction").get() as { n: number }).n, 0);
  db.close();
});
