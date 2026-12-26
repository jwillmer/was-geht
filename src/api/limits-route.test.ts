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
import { createHouseholdOfOne } from "../core/household.ts";

/**
 * What one signed-in account may do to the server everybody shares, asked of a real one: the
 * limits only count where the request passes them.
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

async function startServer(): Promise<{ origin: string; dbPath: string }> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-limits-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      WASGEHT_DB: dbPath,
      WASGEHT_AUTH: "google",
      GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "not-a-real-secret",
      APP_ORIGIN: "http://localhost:8735",
      // The published example pair of RFC 8291, not anybody's keys.
      VAPID_PUBLIC_KEY: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
      VAPID_PRIVATE_KEY: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      VAPID_SUBJECT: "mailto:jan@example.invalid",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.push(child);
  await new Promise<void>((resolve, reject) => {
    const fail = setTimeout(() => reject(new Error("the server did not come up in 30s")), 30_000);
    let seen = "";
    const read = (chunk: Buffer): void => {
      seen += chunk.toString();
      if (seen.includes("was-geht api on")) {
        clearTimeout(fail);
        resolve();
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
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

const NOW = "2026-09-02T00:00:00Z";

/** A new account with a session, as a stranger signing up has one. Returns its cookie. */
function signUp(dbPath: string, userId: number): string {
  const raw = randomBytes(24).toString("base64url");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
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

const app = await startServer();
const post = (cookie: string, path: string, body: unknown = {}) =>
  fetch(`${app.origin}${path}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("test notifications are limited for each account apart", async () => {
  const ben = signUp(app.dbPath, 12);
  const eva = signUp(app.dbPath, 13);
  for (let i = 0; i < 5; i++) assert.equal((await post(ben, "/api/push/test")).status, 200);
  const refused = await post(ben, "/api/push/test");
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.equal((await post(eva, "/api/push/test")).status, 200, "somebody else's phone is not affected");
});

/** A published place, for the writes that need one. */
function place(dbPath: string, slug = "teich"): number {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const id = Number(
    db.prepare(
      `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, field_layers, extras, created_at, updated_at)
       VALUES (?, 'Teich', 'teich', 48.5, 9.2, 'u0w0000', 'published', 'manual', 10, '{}', '{}', ?, ?)`,
    ).run(slug, NOW, NOW).lastInsertRowid,
  );
  db.close();
  return id;
}

test("a visit nobody could have made is refused with a sentence, a long note is not", async () => {
  const cookie = signUp(app.dbPath, 20);
  const outingId = place(app.dbPath);
  const visit = (over: object) =>
    post(cookie, "/api/visits", { outingId, visitedOn: "2026-09-12", rating: 4, note: "schön", ...over });

  assert.equal((await visit({})).status, 201);
  assert.equal((await visit({ note: "x".repeat(5_000), rating: null, kidsAges: [1, 3, 6] })).status, 201);
  assert.equal((await visit({ kidsAges: [3, null] })).status, 201, "a child without a birth year");
  for (const bad of [
    { note: "x".repeat(5_001) },
    { weather: "x".repeat(5_001) },
    { clientRef: "x".repeat(201) },
    { rating: 99 },
    { rating: "abc" },
    { visitedOn: "gestern" },
    { visitedOn: "2026-02-31" },
    { kidsAges: Array(101).fill(3) },
    { kidsAges: ["x".repeat(1000)] },
  ]) {
    const res = await visit(bad);
    assert.equal(res.status, 400, JSON.stringify(bad).slice(0, 60));
    assert.match(((await res.json()) as { error: string }).error, /ungültig|höchstens|von 1 bis 5/);
  }
  assert.equal((await post(cookie, `/api/outings/${outingId}/snooze`, { days: 1, reason: "x".repeat(201) })).status, 400);
  assert.equal((await post(cookie, `/api/outings/${outingId}/discard`, { reason: "too_far", note: "x".repeat(5_001) })).status, 400);
  assert.equal((await post(cookie, "/api/collections", { name: "x".repeat(101) })).status, 400);
});

test("one account can fill neither the lists nor the roster without end, and others are not affected", async () => {
  const cookie = signUp(app.dbPath, 21);
  const partner = signUp(app.dbPath, 22);
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
     INSERT INTO collection (user_id, household_id, name, slug, kind, created_at)
     SELECT 21, (SELECT household_id FROM household_member WHERE user_id = 21), 'L' || i, 'l' || i, 'list', '${NOW}' FROM n;
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
     INSERT INTO person (user_id, household_id, name, role, guest, likes, sort_order, created_at, updated_at)
     SELECT 21, (SELECT household_id FROM household_member WHERE user_id = 21), 'P' || i, 'adult', 0, '[]', i, '${NOW}', '${NOW}' FROM n;`,
  );
  db.close();

  const refused = await post(cookie, "/api/collections", { name: "Eine mehr" });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /200 Listen/);
  assert.equal((await post(cookie, "/api/people", { name: "Noch jemand", role: "adult" })).status, 409);
  assert.equal((await post(cookie, "/api/favourites")).status, 200, "the star still works");
  assert.equal((await post(partner, "/api/collections", { name: "Herbst" })).status, 201);
});

test("full lists take no new place, but the star and what is already there still work", async () => {
  const cookie = signUp(app.dbPath, 24);
  const outingId = place(app.dbPath, "see");
  const { id: list } = (await (await post(cookie, "/api/collections", { name: "Voll" })).json()) as { id: number };
  const { id: star } = (await (await post(cookie, "/api/favourites")).json()) as { id: number };
  const add = (id: number, outing: number) => post(cookie, `/api/collections/${id}/items`, { outingId: outing });
  assert.equal((await add(list, outingId)).status, 201);

  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF");
  db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
     INSERT INTO collection_item (collection_id, outing_id, added_at) SELECT ?, 100000 + i, ? FROM n`,
  ).run(list, NOW);
  db.close();

  const other = place(app.dbPath, "wald");
  assert.equal((await add(list, other)).status, 409);
  assert.equal((await add(list, outingId)).status, 201, "already on it");
  assert.equal((await add(star, other)).status, 201);
});

test("an account that writes without pause is told to wait; reading goes on", async () => {
  const cookie = signUp(app.dbPath, 23);
  let status = 0;
  let sent = 0;
  // The bucket refills by one a second, so on a slow machine it takes a few more than 300.
  for (; status !== 429 && sent < 5_000; sent++) {
    const res = await post(cookie, "/api/push/unsubscribe", { endpoint: "x" });
    status = res.status;
    if (status === 429) assert.ok(Number(res.headers.get("retry-after")) >= 1);
    await res.arrayBuffer();
  }
  assert.equal(status, 429);
  assert.ok(sent > 300, `a hundred parked entries fit easily (${sent})`);
  assert.equal((await fetch(`${app.origin}/api/collections`, { headers: { cookie } })).status, 200);
});
