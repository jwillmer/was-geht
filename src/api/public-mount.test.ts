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

/**
 * The open data (`/api/public/v1`, `/mcp`) as `server.ts` mounts it: above the sign-in gate,
 * answering with public mode off as well as on, and the same answer whoever asks — no cookie, a
 * live session, a dead one, or a bearer token. What the handlers return is `public-api.test.ts`'s
 * and `mcp-public.test.ts`'s; this is only about whether the server lets them answer.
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

const APP_ORIGIN = "https://was-geht.example";

async function startServer(env: Record<string, string>): Promise<{ origin: string; dbPath: string }> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-public-mount-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", OFFLINE, serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      WASGEHT_DB: dbPath,
      WASGEHT_TILES_DIR: join(dir, "tiles"),
      WASGEHT_DUMP_DIR: join(dir, "dumps"),
      WASGEHT_DUMPS: "",
      WASGEHT_PUBLIC: "",
      // An https APP_ORIGIN with sign-in on refuses to boot without an allow-list.
      WASGEHT_ALLOWED_EMAILS: "u2@example.org",
      WASGEHT_READ_TOKEN: "",
      WASGEHT_ASSIST_TOKEN: "",
      WASGEHT_AUTH: "google",
      GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "not-a-real-secret",
      APP_ORIGIN,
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

/** One published place, and a signed-in account 2; returns that account's cookie. */
function seed(dbPath: string): string {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (9001, 'eins', 'Eins', 'eins', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, 'sub-2', 'u2@example.org', 'Zwei', 0, ?, ?)`,
  ).run(now, now);
  const raw = randomBytes(24).toString("base64url");
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, 2, ?, '2099-01-01T00:00:00Z', ?, NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"), now, now);
  db.close();
  return `${SESSION_COOKIE}=${raw}`;
}

/** Each way of asking that must change nothing. */
const callers = (cookie: string): Array<[string, Record<string, string>]> => [
  ["nobody", {}],
  ["a live session", { cookie }],
  ["a dead session", { cookie: `${SESSION_COOKIE}=nothing-answers-to-this` }],
  ["a bearer token", { authorization: `Bearer ${"x".repeat(48)}` }],
];

async function places(origin: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${origin}/api/public/v1/places`, { headers, redirect: "manual" });
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

async function mcp(origin: string, headers: Record<string, string>, method: string, params?: unknown): Promise<any> {
  const res = await fetch(`${origin}/mcp`, {
    method: "POST",
    redirect: "manual",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  assert.equal(res.status, 200, `${method}: ${await res.clone().text()}`);
  return res.json();
}

for (const [mode, env] of [
  ["public mode off", { WASGEHT_PUBLIC: "" }],
  ["public mode on", { WASGEHT_PUBLIC: "on" }],
] as const) {
  test(`${mode}: the open API and the MCP answer anybody, the same way`, async () => {
    const { origin, dbPath } = await startServer(env);
    const cookie = seed(dbPath);

    // The gate is still in force around them: a household read is refused to nobody.
    assert.equal((await fetch(`${origin}/api/people`, { redirect: "manual" })).status, 401);

    let first: unknown;
    for (const [who, headers] of callers(cookie)) {
      const { status, body } = await places(origin, headers);
      assert.equal(status, 200, `${who}: ${String(body)}`);
      assert.equal(body.licence.id, "ODbL-1.0", who);
      assert.deepEqual(body.data.items.map((p: any) => p.id), [9001], who);
      // Links on the canonical origin, never on the Host this request wrote.
      assert.ok(body.data.items[0].app_url.startsWith(APP_ORIGIN), `${who}: ${body.data.items[0].app_url}`);
      if (first === undefined) first = body;
      else assert.deepEqual(body, first, `${who} was answered differently`);

      const listed = await mcp(origin, headers, "tools/list");
      assert.ok(listed.result.tools.some((t: any) => t.name === "search_places"), who);
      const info = await mcp(origin, headers, "tools/call", { name: "dataset_info", arguments: {} });
      const text = info.result.content[0].text as string;
      assert.ok(text.includes(`${APP_ORIGIN}/api/public/v1`), `${who}: ${text}`);
    }

    // Not a page and not a redirect to sign-in, whatever the method.
    const get = await fetch(`${origin}/mcp`, { redirect: "manual" });
    assert.equal(get.status, 405);
    const post = await fetch(`${origin}/api/public/v1/places`, { method: "POST", redirect: "manual" });
    assert.equal(post.status, 405);
  });
}
