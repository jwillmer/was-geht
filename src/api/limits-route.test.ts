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
