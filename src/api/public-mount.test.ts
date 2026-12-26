import { test } from "node:test";
import assert from "node:assert/strict";
import { SESSION_COOKIE } from "./auth.ts";
import { GOOGLE, openTestDb, sessionCookieFor, startApp } from "./test-server.ts";

/**
 * The open data (`/api/public/v1`, `/mcp`) as `app.ts` mounts it: above the sign-in gate,
 * answering with public mode off as well as on, and the same answer whoever asks — no cookie, a
 * live session, a dead one, or a bearer token. What the handlers return is `public-api.test.ts`'s
 * and `mcp-public.test.ts`'s; this is only about whether the server lets them answer.
 */

const APP_ORIGIN = "https://was-geht.example";

/** One published place, and a signed-in account 2; returns that account's cookie. */
function seed(dbPath: string): string {
  const db = openTestDb(dbPath);
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (9001, 'eins', 'Eins', 'eins', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, 'sub-2', 'u2@example.org', 'Zwei', 0, ?, ?)`,
  ).run(now, now);
  db.close();
  return sessionCookieFor(dbPath, 2);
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
    const { origin, dbPath } = await startApp({ ...GOOGLE, APP_ORIGIN, WASGEHT_ALLOWED_EMAILS: "u2@example.org", ...env });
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
