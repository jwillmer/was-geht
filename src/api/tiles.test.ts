import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRange, serveTiles } from "./tiles.ts";

/**
 * `/tiles/<name>.pmtiles`, driven over real HTTP. The browser's PMTiles reader lives on range
 * requests, so every shape of `Range` it or a proxy can send is asked for here, against a small
 * file that starts the way a real one does.
 */

const root = mkdtempSync(join(tmpdir(), "wg-tiles-"));
const dir = join(root, "tiles");
mkdirSync(dir);
// A secret one level up, which a traversal would reach.
writeFileSync(join(root, "was-geht.db"), "not for you");

// "PMTiles" and the version byte 3: the first eight bytes of every v3 archive. Then a body whose
// every byte says where it is, so a wrong offset cannot pass by accident.
const fixture = Buffer.concat([
  Buffer.from("PMTiles", "ascii"),
  Buffer.from([3]),
  Buffer.from(Array.from({ length: 120 }, (_, i) => i)),
]);
writeFileSync(join(dir, "region.pmtiles"), fixture);
const SIZE = fixture.length;

let server: Server;
let origin = "";

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    serveTiles(path, req, res, dir).catch((err: unknown) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
});

after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  fetch(`${origin}${path}`, { method, headers });

test("a plain GET is the whole file, with what the reader needs to ask for ranges", async () => {
  const res = await get("/tiles/region.pmtiles");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal(res.headers.get("content-length"), String(SIZE));
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.match(res.headers.get("etag") ?? "", /^"[0-9a-f]+-[0-9a-f]+"$/);
  assert.ok(res.headers.get("last-modified"));
  const body = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(body, fixture);
  assert.equal(body.subarray(0, 7).toString("ascii"), "PMTiles");
  assert.equal(body[7], 3);
});

test("a single range is a 206 with exactly those bytes", async () => {
  const res = await get("/tiles/region.pmtiles", { range: "bytes=0-7" });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 0-7/${SIZE}`);
  assert.equal(res.headers.get("content-length"), "8");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), fixture.subarray(0, 8));

  // An end past the file is clamped, not refused.
  const past = await get("/tiles/region.pmtiles", { range: `bytes=100-99999` });
  assert.equal(past.status, 206);
  assert.equal(past.headers.get("content-range"), `bytes 100-${SIZE - 1}/${SIZE}`);
  assert.deepEqual(Buffer.from(await past.arrayBuffer()), fixture.subarray(100));
});

test("a suffix range is the last N bytes", async () => {
  const res = await get("/tiles/region.pmtiles", { range: "bytes=-10" });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes ${SIZE - 10}-${SIZE - 1}/${SIZE}`);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), fixture.subarray(SIZE - 10));

  // Longer than the file: the whole file, still as a 206.
  const all = await get("/tiles/region.pmtiles", { range: "bytes=-100000" });
  assert.equal(all.status, 206);
  assert.equal(all.headers.get("content-range"), `bytes 0-${SIZE - 1}/${SIZE}`);
  await all.body?.cancel();
});

test("an open-ended range runs to the end of the file", async () => {
  const res = await get("/tiles/region.pmtiles", { range: "bytes=8-" });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 8-${SIZE - 1}/${SIZE}`);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), fixture.subarray(8));
});

test("a range that starts past the end is 416 with the size", async () => {
  for (const range of [`bytes=${SIZE}-`, `bytes=${SIZE + 50}-${SIZE + 60}`, "bytes=-0"]) {
    const res = await get("/tiles/region.pmtiles", { range });
    assert.equal(res.status, 416, range);
    assert.equal(res.headers.get("content-range"), `bytes */${SIZE}`, range);
    await res.body?.cancel();
  }
});

test("a range this route does not honour gets the whole file, never an error", async () => {
  for (const range of ["bytes=0-1,4-5", "items=0-3", "bytes=9-3", "bytes=-", "nonsense"]) {
    const res = await get("/tiles/region.pmtiles", { range });
    assert.equal(res.status, 200, range);
    assert.equal(res.headers.get("content-length"), String(SIZE), range);
    await res.body?.cancel();
  }
});

test("HEAD answers the headers and no body, for the file and for a range", async () => {
  const res = await get("/tiles/region.pmtiles", {}, "HEAD");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), String(SIZE));
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal((await res.arrayBuffer()).byteLength, 0);

  const ranged = await get("/tiles/region.pmtiles", { range: "bytes=0-15" }, "HEAD");
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-length"), "16");
  assert.equal((await ranged.arrayBuffer()).byteLength, 0);
});

test("a validator the client already holds is a 304; If-Range for another version is the whole file", async () => {
  const etag = (await get("/tiles/region.pmtiles", {}, "HEAD")).headers.get("etag") ?? "";
  const same = await get("/tiles/region.pmtiles", { "if-none-match": etag });
  assert.equal(same.status, 304);

  const current = await get("/tiles/region.pmtiles", { range: "bytes=0-3", "if-range": etag });
  assert.equal(current.status, 206);
  await current.body?.cancel();

  // Another version's ETag, or a date (too coarse to tell two versions apart): the whole file.
  const lastModified = (await get("/tiles/region.pmtiles", {}, "HEAD")).headers.get("last-modified") ?? "";
  for (const ifRange of ['"old-version"', lastModified]) {
    const stale = await get("/tiles/region.pmtiles", { range: "bytes=0-3", "if-range": ifRange });
    assert.equal(stale.status, 200, ifRange);
    assert.equal(stale.headers.get("content-length"), String(SIZE), ifRange);
    await stale.body?.cancel();
  }
});

test("a name outside the pattern is 404, and so is anything that tries to leave the directory", async () => {
  for (const path of [
    "/tiles/..%2Fwas-geht.db",
    "/tiles/%2e%2e%2fwas-geht.db",
    "/tiles/../was-geht.db",
    "/tiles/sub/region.pmtiles",
    "/tiles/region.pmtiles.bak",
    "/tiles/.region.pmtiles",
    "/tiles/Region.pmtiles",
    "/tiles/",
  ]) {
    const res = await fetch(`${origin}${path}`);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(await res.text(), /not for you/, path);
  }
});

test("the style's fonts and icon sheet are served with their types, and nothing else beside them", async () => {
  mkdirSync(join(dir, "fonts", "Noto Sans Regular"), { recursive: true });
  mkdirSync(join(dir, "sprites", "v4"), { recursive: true });
  writeFileSync(join(dir, "fonts", "Noto Sans Regular", "0-255.pbf"), "glyphs");
  writeFileSync(join(dir, "sprites", "v4", "light@2x.png"), "png");
  writeFileSync(join(dir, "sprites", "v4", "light.json"), "{}");
  writeFileSync(join(dir, "fonts", "Noto Sans Regular", "notes.txt"), "not for you");

  const glyphs = await get("/tiles/fonts/Noto%20Sans%20Regular/0-255.pbf");
  assert.equal(glyphs.status, 200);
  assert.equal(glyphs.headers.get("content-type"), "application/x-protobuf");
  assert.equal(await glyphs.text(), "glyphs");
  assert.equal((await get("/tiles/sprites/v4/light@2x.png")).headers.get("content-type"), "image/png");
  assert.match((await get("/tiles/sprites/v4/light.json")).headers.get("content-type") ?? "", /^application\/json/);

  for (const path of [
    "/tiles/fonts/Noto%20Sans%20Regular/notes.txt",
    "/tiles/fonts/Noto%20Sans%20Regular/..%2F..%2F..%2Fwas-geht.db",
    "/tiles/fonts/Comic%20Sans/0-255.pbf",
    "/tiles/sprites/v4/dark.json",
    "/tiles/fonts/%E0%A4%A.pbf",
  ]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(await res.text(), /not for you/, path);
  }
  // Absent until the script has run, like the tiles.
  assert.equal((await get("/tiles/fonts/Noto%20Sans%20Italic/0-255.pbf")).status, 404);
});

test("a client that hangs up mid-file leaves the server answering", async () => {
  const big = Buffer.concat([fixture, Buffer.alloc(8 * 1024 * 1024, 7)]);
  writeFileSync(join(dir, "big.pmtiles"), big);
  for (let i = 0; i < 20; i++) {
    const abort = new AbortController();
    const res = await fetch(`${origin}/tiles/big.pmtiles`, { signal: abort.signal });
    abort.abort();
    await res.body?.cancel().catch(() => {});
  }
  const after = await get("/tiles/big.pmtiles", { range: "bytes=0-7" });
  assert.equal(after.status, 206);
  assert.deepEqual(Buffer.from(await after.arrayBuffer()), fixture.subarray(0, 8));
});

test("a file that is not there is 404 JSON", async () => {
  const res = await get("/tiles/elsewhere.pmtiles");
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "not found" });
});

test("only GET and HEAD", async () => {
  const res = await get("/tiles/region.pmtiles", {}, "POST");
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET, HEAD");
});

test("parseRange on the edges", () => {
  assert.equal(parseRange(undefined, 10), null);
  assert.deepEqual(parseRange("bytes=0-0", 10), { start: 0, end: 0 });
  assert.deepEqual(parseRange("bytes=9-", 10), { start: 9, end: 9 });
  assert.equal(parseRange("bytes=10-", 10), "unsatisfiable");
  assert.equal(parseRange("bytes=-5", 0), "unsatisfiable");
});
