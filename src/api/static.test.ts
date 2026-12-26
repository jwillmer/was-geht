import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { cpSync, existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { robotsAllows } from "../pipeline/stages/harvest-events.ts";
import { requestUrl } from "./http.ts";
import { ROUTE_CLASSES } from "./routes.ts";
import { createStaticFiles } from "./static.ts";
import { GOOGLE, type Instance, reachable, scratchDir, startApp } from "./test-server.ts";

/** The files of the app as a browser asks for them. */

let app: Instance;
before(async () => {
  app = await startApp({ WASGEHT_AUTH: "off" });
});

const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${app.origin}${path}`, { headers, redirect: "manual" });

test("a file that is not there is a 404, never the app page under its name", async () => {
  // A browser that got the page for a missing module keeps it, and the app stays blank.
  for (const path of ["/js/gibt-es-nicht.js", "/fonts/none.woff2", "/vendor/none.mjs", "/bild.png", "/.well-known/security", "/.well-known/assetlinks.json"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /html/, path);
  }
  // The addresses the app itself owns are pages.
  for (const path of ["/", "/heute", "/liste/7", "/ort/ruine-hohenurach"]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.match(await res.text(), /<title>Wohin heute\?<\/title>/, path);
  }
});

test("each kind of file says what it is, and no browser is left to guess", async () => {
  for (const [path, type] of [
    ["/", "text/html; charset=utf-8"],
    ["/js/app.js", "text/javascript; charset=utf-8"],
    ["/vendor/maplibre-gl.mjs", "text/javascript; charset=utf-8"],
    ["/app.css", "text/css; charset=utf-8"],
    ["/manifest.webmanifest", "application/manifest+json; charset=utf-8"],
    ["/fonts/plex-sans-400-latin.woff2", "font/woff2"],
    ["/icons/icon-192.png", "image/png"],
    ["/api/meta", "application/json; charset=utf-8"],
  ] as const) {
    const res = await get(path);
    await res.arrayBuffer();
    assert.equal(res.headers.get("content-type"), type, path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    assert.ok(res.headers.get("referrer-policy"), path);
  }
});

test("a copy the browser still has is a 304, however the proxy in between wrote its mark", async () => {
  const first = await get("/js/app.js", { "accept-encoding": "gzip" });
  await first.arrayBuffer();
  const etag = first.headers.get("etag")!;
  // The same mark for the packed and the plain copy, so it can only be a weak one.
  assert.match(etag, /^W\/"/);
  for (const held of [etag, etag.replace("W/", ""), `"something-else", ${etag}`]) {
    const again = await get("/js/app.js", { "if-none-match": held });
    assert.equal(again.status, 304, held);
    assert.equal(again.headers.get("etag"), etag);
  }
  assert.equal((await get("/js/app.js", { "if-none-match": '"something-else"' })).status, 200);
});

const PUBLIC_DIR = resolve(fileURLToPath(import.meta.url), "../../../public");
const GOOD = "public, max-age=31536000, immutable";

const importMap = (html: string): Record<string, string> =>
  (JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(html)![1]!) as { imports: Record<string, string> }).imports;

test("the page names every file by its content, and such a file may be kept for good", async () => {
  const res = await get("/");
  assert.equal(res.headers.get("cache-control"), "no-cache", "the page itself is asked for every time");
  const html = await res.text();
  const map = importMap(html);

  for (const [bare, hashed] of Object.entries(map)) {
    assert.match(hashed, /\?v=[\w-]{16}$/, bare);
    const file = await get(hashed);
    await file.arrayBuffer();
    assert.equal(file.status, 200, hashed);
    assert.equal(file.headers.get("cache-control"), GOOD, hashed);
  }
  for (const [, url] of html.matchAll(/(?:href|src)="(\/(?:js|vendor)\/[^"]+|\/[^"/]+\.(?:css|js)[^"]*)"/g)) {
    assert.ok(Object.values(map).includes(url!), `${url} is not a hashed address`);
  }
  assert.ok(html.includes(`<script type="module" src="${map["/js/app.js"]}">`), "the first module too");
});

test("everything a module imports is in the map, so nothing is loaded under a second address", async () => {
  const map = importMap(await (await get("/")).text());
  const files = readdirSync(join(PUBLIC_DIR, "js")).filter((f) => f.endsWith(".js"));
  let seen = 0;
  for (const file of files) {
    const source = readFileSync(join(PUBLIC_DIR, "js", file), "utf8");
    for (const [, spec] of source.matchAll(/^(?:import|export|\})[^"'\n]*?(?:from )?"([./][^"]+\.m?js)";/gm)) {
      seen++;
      assert.ok(map[new URL(spec!, `http://x/js/${file}`).pathname], `${file} imports ${spec}`);
    }
  }
  assert.ok(seen > 50, `only ${seen} imports found`);
});

test("the other pages name hashed files as well", async () => {
  for (const path of ["/login", "/login.html", "/koppeln", "/haushalt", "/impressum", "/datenschutz", "/daten"]) {
    const html = await (await get(path)).text();
    const own = [...html.matchAll(/(?:href|src)="(\/[^"]+\.(?:css|js)[^"]*)"/g)].map((m) => m[1]!);
    assert.ok(own.some((url) => url.startsWith("/app.css?v=")), path);
    for (const url of own) assert.equal((await get(url)).headers.get("cache-control"), GOOD, `${path}: ${url}`);
  }
});

test("a bare address is asked for every time, and so is the notification worker", async () => {
  for (const path of ["/js/app.js", "/app.css", "/sw.js", "/vendor/maplibre-gl.mjs", "/vendor/maplibre-gl-worker.mjs?v=6.23.0"]) {
    assert.equal((await get(path)).headers.get("cache-control"), "no-cache", path);
  }
});

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

test("after an update one fresh page is the whole new release, and an old address still gets a file", async () => {
  const publicDir = join(scratchDir(), "public");
  cpSync(PUBLIC_DIR, publicDir, { recursive: true });
  const files = createStaticFiles({ publicDir, origin: "http://localhost" });
  const server = createServer((req, res) => void files.serve(requestUrl(req), req, res, { shell: true }));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = reachable(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const page = async () => {
    const res = await fetch(`${origin}/`);
    return { etag: res.headers.get("etag"), map: importMap(await res.text()) };
  };

  const before = await page();
  const changed = `${readFileSync(join(publicDir, "js", "format.js"), "utf8")}\n// the next release\n`;
  writeFileSync(join(publicDir, "js", "format.js"), changed);
  const now = await page();

  assert.notEqual(now.etag, before.etag, "a browser that asks for the page gets the new one");
  const moved = Object.keys(now.map).filter((bare) => now.map[bare] !== before.map[bare]);
  assert.deepEqual(moved, ["/js/format.js"], "and fetches only what changed");

  const fresh = await fetch(`${origin}${now.map["/js/format.js"]}`);
  assert.equal(fresh.headers.get("cache-control"), GOOD);
  assert.equal(await fresh.text(), changed);
  const old = await fetch(`${origin}${before.map["/js/format.js"]}`);
  assert.equal(old.status, 200);
  assert.equal(await old.text(), changed);
  assert.equal(old.headers.get("cache-control"), "no-store", "nobody keeps new content under the old address");
});

test("one file that cannot be read takes no page down with it", async () => {
  const publicDir = join(scratchDir(), "public");
  cpSync(PUBLIC_DIR, publicDir, { recursive: true });
  symlinkSync(join(publicDir, "nowhere.js"), join(publicDir, "js", "weg.js"));
  const map = importMap(await createStaticFiles({ publicDir, origin: "http://localhost" }).page("index.html"));
  assert.ok(map["/js/app.js"], "the rest is named as ever");
  assert.ok(!("/js/weg.js" in map));
});

test("a stranger reaches the page about AI assistants and robots.txt, also with sign-in on", async () => {
  const closed = await startApp(GOOGLE);
  const ki = await fetch(`${closed.origin}/ki`, { redirect: "manual" });
  assert.equal(ki.status, existsSync(join(PUBLIC_DIR, "ki.html")) ? 200 : 404, "never the sign-in page");
  const res = await fetch(`${closed.origin}/robots.txt`, { redirect: "manual" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);

  const robots = await res.text();
  for (const path of ["/", "/heute", "/ki", "/api/public/v1/places"]) assert.ok(robotsAllows(robots, path), path);
  const guestReads = ROUTE_CLASSES.filter((r) => r.method === "GET" && r.path.startsWith("/api/") && r.anon === "allow");
  const named = (path: string) => path.replace(/:\w+/g, "7");
  for (const r of guestReads) assert.ok(robotsAllows(robots, named(r.path)), r.path);
  for (const r of ROUTE_CLASSES) {
    if (r.method !== "GET" || !r.path.startsWith("/api/") || r.anon === "allow") continue;
    assert.ok(!robotsAllows(robots, named(r.path)), `${r.path} is private`);
  }
});
