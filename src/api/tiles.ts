import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The map's vector tiles, served from our own disk as one PMTiles file.
 *
 * `/tiles/<name>.pmtiles`, where the file was cut by `scripts/tiles.sh` from a Protomaps planet
 * build. The map used to load raster tiles from tile.openstreetmap.org, whose usage policy
 * forbids that for an app like this; docs/design-brief.md had already chosen MapLibre with
 * self-hosted tiles instead.
 *
 * A PMTiles file is not a directory of tiles: the browser's PMTiles reader asks for byte RANGES
 * of the one file — the header, then a directory, then each tile — so this route is little more
 * than correct HTTP range handling. Getting that wrong does not fail loudly: a server that
 * ignores `Range` answers every tile request with the whole few-hundred-MB file.
 *
 * Like `/media/`, the name is matched against a strict pattern rather than joined to a
 * directory and checked afterwards, so there is no traversal to get wrong.
 */
export const TILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}\.pmtiles$/;

/**
 * `no-cache`: reuse, but ask first. The file keeps its name across the monthly refresh, and a
 * browser holding ranges of last month's file next to ranges of this month's would be stitching
 * two different files together. Revalidating costs a 304 on the house wifi; the PMTiles reader
 * also compares ETags itself and starts over when the file changed under it.
 */
const CACHE = "no-cache";

type Range = { start: number; end: number };

/**
 * The one range a `Range` header asks for, "unsatisfiable", or null to send the whole file.
 *
 * Only a single `bytes=` range is honoured. Several ranges, another unit or a header that does
 * not parse are answered with the whole file, which RFC 9110 allows ("a server MAY ignore the
 * Range header field"); the PMTiles reader only ever asks for one.
 */
export function parseRange(header: string | undefined, size: number): Range | "unsatisfiable" | null {
  if (header === undefined) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, from, to] = m as unknown as [string, string, string];
  if (from === "" && to === "") return null;

  if (from === "") {
    // A suffix: the last N bytes. `bytes=-0` asks for nothing, which cannot be satisfied.
    const n = Number(to);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }

  const start = Number(from);
  if (start >= size) return "unsatisfiable";
  const end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  if (end < start) return null; // `bytes=9-3` is invalid syntax, not an unsatisfiable range
  return { start, end };
}

/**
 * The label fonts and the icon sheet the map style asks for, which `scripts/map-assets.sh` puts
 * under `fonts/` and `sprites/` next to the tiles.
 *
 * MapLibre cannot draw text from a web font: it wants each font as signed-distance glyphs, one
 * small `.pbf` per range of 256 code points. Protomaps publishes those for its style on
 * protomaps.github.io, and loading them from there would tell GitHub every time the map opens,
 * so they live on our own volume like the tiles. Only the three faces and the one sheet the
 * light style uses are allowed, matched exactly, so the decoded name can never walk anywhere.
 */
const ASSET = /^(?:fonts\/Noto Sans (?:Regular|Medium|Italic)\/\d{1,5}-\d{1,5}\.pbf|sprites\/v4\/light(?:@2x)?\.(?:json|png))$/;

const ASSET_TYPES: Record<string, string> = {
  pbf: "application/x-protobuf",
  json: "application/json; charset=utf-8",
  png: "image/png",
};

export async function serveTiles(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  dir: string,
): Promise<void> {
  let name = path.slice("/tiles/".length);
  try {
    // MapLibre writes the font name into the URL, so its spaces arrive as `%20`.
    name = decodeURIComponent(name);
  } catch {
    notFound(res);
    return;
  }
  const asset = ASSET.test(name);
  if (!asset && !TILE_NAME.test(name)) {
    notFound(res);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD", "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "method not allowed" }));
    return;
  }

  const file = join(dir, name);
  // Opened ONCE, and the headers and the body both come from that handle. The monthly refresh
  // `mv`s a new file over this name; stat-by-path then read-by-path could describe the old file
  // and send bytes of the new one under the old ETag, which the PMTiles reader would believe.
  let handle: FileHandle;
  try {
    handle = await open(file, "r");
  } catch {
    // Absent until the owner runs `scripts/tiles.sh` (or `map-assets.sh`). Answered before the 304 below, as in
    // `serveMedia`, so a removed file is never "not modified".
    notFound(res);
    return;
  }
  try {
    const type = asset ? ASSET_TYPES[name.slice(name.lastIndexOf(".") + 1)] : undefined;
    await send(handle, file, req, res, type);
  } finally {
    await handle.close();
  }
}

async function send(
  handle: FileHandle,
  file: string,
  req: IncomingMessage,
  res: ServerResponse,
  type = "application/octet-stream",
): Promise<void> {
  const info = await handle.stat();
  if (!info.isFile()) {
    notFound(res);
    return;
  }

  const size = info.size;
  // Size and mtime rather than a hash: hashing a few hundred MB per request is not an option,
  // and the script replaces the file with `mv`, which always gives the new one a fresh mtime.
  const etag = `"${size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
  const lastModified = info.mtime.toUTCString();
  const common = {
    "accept-ranges": "bytes",
    "cache-control": CACHE,
    etag,
    "last-modified": lastModified,
  };

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, common);
    res.end();
    return;
  }

  // `If-Range`: the range is only meant for the file the client already has part of. If it
  // names another version, the whole current file is the right answer. Only the ETag counts: a
  // date has one-second resolution, and a file replaced within that second would pass.
  const ifRange = req.headers["if-range"];
  const rangeHeader = ifRange === undefined || ifRange === etag ? req.headers.range : undefined;
  const range = parseRange(rangeHeader, size);

  if (range === "unsatisfiable") {
    res.writeHead(416, { ...common, "content-range": `bytes */${size}` });
    res.end();
    return;
  }

  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  const headers: Record<string, string> = {
    ...common,
    "content-type": type,
    "content-length": String(range === null ? size : end - start + 1),
  };
  if (range !== null) headers["content-range"] = `bytes ${start}-${end}/${size}`;
  res.writeHead(range === null ? 200 : 206, headers);

  if (req.method === "HEAD" || size === 0) {
    res.end();
    return;
  }

  // `pipeline` also settles when the client has already gone — MapLibre cancels tile requests
  // all the time while the map pans — so no request leaves a stream or a promise behind.
  // On a read error the headers are out and there is no status left to change; the connection
  // is cut, which the client sees as a short body rather than a silently wrong tile.
  try {
    await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
  } catch (err) {
    // A client that is already gone shows up as either code, depending on whether it left
    // before or during the copy (`ERR_STREAM_UNABLE_TO_PIPE` was seen in production).
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ERR_STREAM_PREMATURE_CLOSE" && !(code === "ERR_STREAM_UNABLE_TO_PIPE" && res.destroyed)) {
      console.error(`tiles: reading ${file} failed`, err);
    }
  }
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "not found" }));
}
