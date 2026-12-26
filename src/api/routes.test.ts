import { test } from "node:test";
import assert from "node:assert/strict";
import { createAssistKey } from "../core/household.ts";
import { ABOVE_GATE } from "./app.ts";
import { ASSIST_WRITES } from "./assist.ts";
import { ROUTE_CLASSES, anonMay, deviceMay } from "./routes.ts";
import { bearer, deviceCookieFor, GOOGLE, type Instance, openTestDb, sessionCookieFor, startApp } from "./test-server.ts";

/**
 * `ROUTE_CLASSES` decides who may use what, so it has to be about the routes there are. The
 * server itself refuses to answer an `/api/` or `/auth/` path that is not on it (`route` in
 * `app.ts`), wherever its handler was written; these drive the running app through the list and
 * check that the two agree in the other direction as well.
 */

const PERSON = { WASGEHT_PHOTO_UPLOADS: "on", ...GOOGLE };
const REFUSED = "Auf diesem Gerät nicht möglich.";

async function ask(app: Instance, method: string, path: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  const write = method !== "GET";
  const res = await fetch(`${app.origin}${path}`, {
    method,
    redirect: "manual",
    headers: { ...(write ? { "content-type": "application/json" } : {}), ...headers },
    ...(write ? { body: "{}" } : {}),
  });
  return { status: res.status, text: await res.text() };
}

test("every route on the list is answered", async () => {
  const app = await startApp(PERSON);
  const db = openTestDb(app.dbPath);
  const { key } = createAssistKey(db, 1, "Küche", new Date().toISOString());
  db.close();
  for (const r of ROUTE_CLASSES) {
    // A session each time: signing out is on the list too.
    const headers = r.path.startsWith("/api/assist/") ? bearer(key) : { cookie: sessionCookieFor(app.dbPath) };
    const { status, text } = await ask(app, r.method, sample(r.path), headers);
    assert.ok(status < 500 || r.path === "/api/push/test", `${r.method} ${r.path}: ${status} ${text}`);
    assert.notEqual(text, '{"error":"not found"}', `${r.method} ${r.path} has no handler`);
  }
});

test("a route that is not on the list does not exist, even where a handler would take it", async () => {
  const off = await startApp({ WASGEHT_AUTH: "off" });
  // The handler of `/api/devices` takes everything below it, and would answer 403 here.
  assert.equal((await ask(off, "GET", "/api/devices/7", {})).status, 403);
  for (const path of ["/api/devices/neu", "/api/household/neu", "/api/neu", "/auth/neu"]) {
    assert.deepEqual(await ask(off, "GET", path, {}), { status: 404, text: '{"error":"not found"}' }, path);
  }
});

test("a device gets past the gate on exactly the allow entries", async () => {
  const app = await startApp(PERSON);
  const cookie = deviceCookieFor(app.dbPath);
  for (const r of ROUTE_CLASSES) {
    const { status, text } = await ask(app, r.method, sample(r.path), { cookie });
    const refused = status === 403 && text.includes(REFUSED);
    assert.equal(refused, r.device === "deny", `${r.method} ${r.path}: ${status} ${text}`);
  }
});

test("only the open data and the corpus push answer without asking who is calling", () => {
  // Pinned on purpose: another entry is an API that no gate stands in front of.
  assert.deepEqual([...ABOVE_GATE], ["/api/public", "/api/sync/"]);
});

test("what only the voice assistant may write is closed to devices", () => {
  for (const w of ASSIST_WRITES) {
    assert.ok(
      ROUTE_CLASSES.some((r) => r.method === w.method && r.path === w.path && r.device === "deny"),
      `${w.method} ${w.path} must be denied to devices`,
    );
  }
});

test("each path and method is classified once", () => {
  const keys = ROUTE_CLASSES.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(keys.filter((k, i) => keys.indexOf(k) !== i), []);
});

/** A concrete request path for a template. */
const sample = (template: string): string => template.replaceAll(":id", "7").replaceAll(":slug", "7");

test("deviceMay opens exactly the allow entries, and nothing else", () => {
  for (const r of ROUTE_CLASSES) {
    assert.equal(deviceMay(r.method, sample(r.path)), r.device === "allow", `${r.method} ${r.path}`);
  }
  assert.equal(deviceMay("GET", "/api/outings/wasserspielplatz-eningen"), true, "a place by slug");
  assert.equal(deviceMay("POST", "/api/outings/7"), false, "the right path with the wrong method");
  assert.equal(deviceMay("HEAD", "/api/meta"), false);
  assert.equal(deviceMay(undefined, "/api/meta"), false);
  assert.equal(deviceMay("GET", "/api/meta/"), false, "no trailing-slash variants");
  assert.equal(deviceMay("POST", "/api/outings/x/snooze"), false, "an id is digits");
  assert.equal(deviceMay("POST", "/api/outings/7/discard"), false);
  assert.equal(deviceMay("GET", "/api/something-new"), false, "unknown is denied");
  assert.equal(deviceMay("GET", "/api/sync/manifest"), false);
});

test("anonMay opens exactly the corpus reads, and nothing else", () => {
  // Pinned on purpose: widening what a stranger may read is a decision, so it shows up here.
  const open = ROUTE_CLASSES.filter((r) => r.anon === "allow").map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(open.sort(), [
    "GET /api/auswahl",
    "GET /api/events",
    "GET /api/events/:id",
    "GET /api/hosts",
    "GET /api/meta",
    "GET /api/outings",
    "GET /api/outings/:slug",
    "GET /api/weather",
    "GET /auth/google/callback",
    "GET /auth/google/start",
    "GET /auth/me",
  ]);
  for (const r of ROUTE_CLASSES) {
    assert.equal(anonMay(r.method, sample(r.path)), r.anon === "allow", `${r.method} ${r.path}`);
  }
  assert.equal(anonMay("GET", "/api/outings/wasserspielplatz-eningen"), true, "a place by slug");
  assert.equal(anonMay("POST", "/api/visits"), false);
  assert.equal(anonMay("POST", "/api/outings"), false, "the right path with the wrong method");
  assert.equal(anonMay("GET", "/api/people"), false, "the roster is the household's");
  assert.equal(anonMay("GET", "/api/collections"), false);
  assert.equal(anonMay("GET", "/api/something-new"), false, "unknown is denied");
  assert.equal(anonMay(undefined, "/api/meta"), false);
  assert.equal(anonMay("GET", "/media/x-400.webp"), false, "pictures are not routed here");
});

test("the photo routes are closed to devices and to guests", () => {
  for (const [method, path] of [
    ["POST", "/api/outings/7/photos"],
    ["GET", "/api/photos/mine"],
    ["DELETE", "/api/photos/7"],
    ["GET", "/api/photos/pending"],
    ["GET", "/api/photos/7/preview"],
    ["POST", "/api/photos/7/approve"],
    ["POST", "/api/photos/7/reject"],
  ] as const) {
    assert.equal(deviceMay(method, path), false, `device ${method} ${path}`);
    assert.equal(anonMay(method, path), false, `guest ${method} ${path}`);
  }
});
