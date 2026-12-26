import { before, test } from "node:test";
import assert from "node:assert/strict";
import { type Instance, startServer } from "./test-server.ts";

/** The files of the app as a browser asks for them. */

let app: Instance;
before(async () => {
  app = await startServer({ WASGEHT_AUTH: "off" });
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
