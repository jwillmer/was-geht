import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROUTE_CLASSES, anonMay, deviceMay } from "./routes.ts";
import { ASSIST_WRITES } from "./assist.ts";

/**
 * The device allow-list is only as good as its coverage. These read `server.ts` itself and fail
 * on any `/api/` or `/auth/` route it answers that `ROUTE_CLASSES` does not classify, so a new
 * route arrives as a red test, not as a silent decision about what a wall tablet may do.
 */

const serverSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "server.ts"), "utf8");

/** Every exact path and every route expression in `server.ts`, as a `routes.ts` template. */
function routesInServer(): string[] {
  const found = new Set<string>();
  for (const m of serverSource.matchAll(/path === "([^"]+)"/g)) found.add(m[1]!);
  for (const m of serverSource.matchAll(/\/\^(\\\/(?:\\\/|\[\^\/\]|[^/\n])*?)\$\//g)) {
    found.add(
      m[1]!
        .replaceAll("(\\d+)", ":id")
        .replaceAll("([^/]+)", ":slug")
        .replaceAll("\\/", "/"),
    );
  }
  return [...found].filter((p) => p.startsWith("/api/") || p.startsWith("/auth/")).sort();
}

const classified = new Set(ROUTE_CLASSES.map((r) => r.path));

test("the parser sees the routes it must see", () => {
  const seen = routesInServer();
  // Spot checks of each shape, so a parser that finds nothing cannot pass the test below.
  for (const p of ["/api/meta", "/auth/me", "/api/outings/:slug", "/api/collections/:id/items/:id"]) {
    assert.ok(seen.includes(p), `${p} was not found in server.ts`);
  }
  assert.ok(seen.length >= 30, `only ${seen.length} routes found`);
});

test("every route server.ts answers is classified for devices", () => {
  const missing = routesInServer().filter((p) => !classified.has(p));
  assert.deepEqual(missing, [], "classify these in ROUTE_CLASSES (src/api/routes.ts)");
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

test("no /api/ or /auth/ handler answers above the device gate, except the ones placed there on purpose", () => {
  const start = serverSource.indexOf("async function route(");
  const gate = serverSource.indexOf('viewer?.kind === "device"\n    && (path.startsWith("/api/") || path.startsWith("/auth/"))', start);
  assert.ok(start > 0 && gate > start, "the route function and its device gate are where this test expects them");
  const above = serverSource.slice(start, gate);

  // Every path test above the gate that can match an API or sign-in path.
  const found = [
    ...above.matchAll(/path(?:\.startsWith\(|\s*===\s*)("\/(?:api|auth)\/[^"]*"|[A-Z][A-Z_]+)/g),
  ].map((m) => m[1]!);

  assert.deepEqual(found, [
    // The corpus push: bearer token only, never a cookie, so no device can reach it.
    "SYNC_PREFIX",
    // The sign-in gate itself, answering 401 to nobody.
    '"/api/"',
  ]);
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
