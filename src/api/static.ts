import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { extname, join, normalize } from "node:path";
import type { Db } from "../db/index.ts";
import { decodePath, etagMatches, json } from "./http.ts";
import { VENDOR_FILES } from "./vendor.ts";

/** The front end and the stored photographs: files, their types, and how long a browser may keep them. */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  // MapLibre ships as modules only, and a module worker refuses any other type.
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  // Chrome ignores a manifest served as anything else, and the symptom is an app that simply
  // cannot be installed, with no error to explain why.
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Text formats worth compressing. Deliberately not images, video or fonts. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)/;

const gzipAsync = promisify(gzip);

/**
 * How long a file may be reused without asking again.
 *
 * There was no header here at all, which leaves it to the browser's heuristic — and to
 * whatever a reverse proxy in front decides on its own. Two things make that a real problem
 * rather than a tidiness one:
 *
 *   - `sw.js` IS THE PUSH CLIENT. A stale service worker keeps handling notifications with
 *     old code long after the container was rebuilt, and the symptom is not an error: it is
 *     notifications that quietly behave like last week's build.
 *   - `public/` is bind-mounted read-only precisely so editing a stylesheet is a page refresh
 *     rather than an image rebuild (see docker-compose.yml). A cached CSS file takes that
 *     away and replaces it with a confusing hard-refresh dance.
 *
 * `no-cache` does not mean "do not store" — it means "ask before reusing", which is the
 * correct trade for a household app on its own wifi where a conditional request costs
 * nothing. Pictures are the exception: the icons and photos do not change under a fixed
 * name, and they are the only things here big enough for caching to be worth anything.
 */
function cacheControl(filePath: string): string {
  const ext = extname(filePath);
  const pictures = [".png", ".jpg", ".webp", ".svg", ".ico"];
  return pictures.includes(ext) ? "public, max-age=86400" : "no-cache";
}

/**
 * Whether a path names a file rather than a screen of the app. The router owns `/heute` and
 * `/liste/…`; nothing with an extension, and nothing under `/.well-known/`, which other programs
 * ask for and must hear a plain "no" to. A page under the name of a missing module would be
 * worse than the 404: the browser keeps it, and the app stays blank.
 */
const namesAFile = (path: string): boolean => /\.[^/.]+$/.test(path) || path.startsWith("/.well-known/");

export type StaticFiles = {
  /**
   * Answers with the file `url` names, or with the app page when `shell` allows it and the path
   * is one of the app's own screens. False, and nothing written, when there is neither.
   */
  serve(url: URL, req: IncomingMessage, res: ServerResponse, opts: { shell: boolean }): Promise<boolean>;
  /** One of our pages as text, for the routes that answer it themselves. Throws when it is missing. */
  page(name: string): Promise<string>;
};

export function createStaticFiles({ publicDir, origin }: {
  publicDir: string;
  /** `APP_ORIGIN`: the share-preview tags need absolute addresses, see `public/index.html`. */
  origin: string;
}): StaticFiles {
  /** Without a trailing slash, safe inside an HTML attribute. */
  const escapedOrigin = origin.replace(/\/+$/, "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

  const page = async (name: string): Promise<string> =>
    (await readFile(join(publicDir, name), "utf8")).replaceAll("%APP_ORIGIN%", escapedOrigin);

  async function serve(url: URL, req: IncomingMessage, res: ServerResponse, { shell }: { shell: boolean }): Promise<boolean> {
    const requested = normalize(decodePath(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    // An exact-match list of library files outside `public/`; see `src/api/vendor.ts`.
    const vendored = VENDOR_FILES.get(url.pathname);
    let filePath = vendored ?? join(publicDir, requested);
    if (!vendored && !filePath.startsWith(publicDir)) return false; // path traversal

    try {
      const info = await stat(filePath);
      if (info.isDirectory()) filePath = join(filePath, "index.html");
    } catch {
      // The single-page fallback: any path the router owns (`/heute`, `/liste/…`) is a file that
      // does not exist, and the app shell is the right answer for it.
      //
      // NOT while nobody is signed in. The gate lets a handful of paths through by prefix, and
      // `/fonts/` is one of them — so without this, `GET /fonts/anything` fell into this branch
      // and handed the whole application to a stranger at the public hostname. Measured: 200,
      // text/html, the shell. A miss stays a miss until there is a session.
      if (!shell || namesAFile(requested.replaceAll("\\", "/"))) return false;
      filePath = join(publicDir, "index.html");
    }

    let body: Buffer;
    try {
      body = filePath.endsWith(".html")
        ? Buffer.from(await page(filePath.slice(publicDir.length + 1)))
        : await readFile(filePath);
    } catch {
      return false;
    }
    await send(req, res, body, MIME[extname(filePath)] ?? "application/octet-stream", cacheControl(filePath));
    return true;
  }

  return { serve, page };
}

async function send(req: IncomingMessage, res: ServerResponse, body: Buffer, type: string, cache: string): Promise<void> {
  // Content-addressed rather than mtime-based: a `docker compose up --build` rewrites every
  // mtime in the image and would invalidate the whole bundle on a build that changed one
  // stylesheet. The hash only changes when the bytes do. Weak, because the packed and the plain
  // copy carry the same one.
  const etag = `W/"${createHash("sha1").update(body).digest("base64url")}"`;

  // `no-cache` means "ask before reusing", so the phone DOES ask — and until now the answer
  // was always the whole file again. 657 KB of unchanged JavaScript and CSS came back on
  // every visit, over the house wifi, to a device that already had all of it.
  if (etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, { etag, "cache-control": cache });
    res.end();
    return;
  }

  const headers: Record<string, string> = {
    "content-type": type,
    "cache-control": cache,
    etag,
    // Two files with the same URL can now differ by encoding, and a cache that does not know
    // that will hand a gzipped body to a client that did not ask for one.
    vary: "Accept-Encoding",
  };

  // Only text, and only when it is big enough to be worth the CPU. The pictures are already
  // compressed formats — gzipping a PNG spends time to make it very slightly larger.
  if (COMPRESSIBLE.test(type) && body.length >= 1024 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
    const packed = await gzipAsync(body);
    headers["content-encoding"] = "gzip";
    res.writeHead(200, headers);
    res.end(packed);
    return;
  }

  res.writeHead(200, headers);
  res.end(body);
}

/**
 * The photographs, served from our own disk.
 *
 * `/media/<stem>-<width>.webp`, where the stem is a hash of the source URL and the file was
 * rendered once by `photos:store`. Two consequences make this the cheapest route in the app.
 *
 * IT IS IMMUTABLE. A different source URL is a different stem and a different width is a
 * different file, so a name never changes meaning. That earns `immutable` — the phone stops
 * revalidating entirely, where the rest of the bundle still asks and gets a 304.
 *
 * AND IT CANNOT REACH ANYTHING ELSE. The name is matched against a strict pattern rather than
 * being joined to a directory and checked afterwards; there is nothing to normalise, so there
 * is no traversal to get wrong.
 */
const MEDIA_NAME = /^([0-9a-f]{8,40})-(\d{2,4})\.webp$/;

export async function serveMedia(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  db: Db,
  /** The rendition store. */
  dir: string,
  /** Only renditions of a freely licensed picture: everybody outside the owner household. */
  freeImagesOnly: boolean,
): Promise<void> {
  const m = MEDIA_NAME.exec(path.slice("/media/".length));
  if (!m) {
    json(res, 404, { error: "not found" });
    return;
  }
  const [, stem, width] = m as unknown as [string, string, string];
  /**
   * The stem is a hash of the source URL (`photos-store.ts`), so one file can stand for several
   * image rows; it is served when ANY of them is free, which is what the card readers apply too
   * (each row's own `rights`). Answered with the same 404 as a file not stored yet, before the
   * disk is touched: a stranger learns nothing about which unverified pictures exist.
   */
  const free = db.prepare("SELECT 1 FROM image WHERE local_path = ? AND rights = 'free' LIMIT 1").get(stem) !== undefined;
  if (freeImagesOnly && !free) {
    json(res, 404, { error: "not stored" });
    return;
  }
  const file = join(dir, stem.slice(0, 2), `${stem}-${width}.webp`);

  /**
   * A WEEK, NOT A YEAR, AND THE NAME IS NOT A PROMISE ABOUT THE BYTES.
   *
   * This used to send `max-age=31536000, immutable` under the claim that "a name never changes
   * meaning". It does. `stemFor` hashes the SOURCE URL, not the file — `src/sync/media.ts` says
   * so outright — and `photos:store --force` re-fetches and re-encodes into the same path. So
   * changing `WIDTHS` or the WebP quality and re-running it left every phone in the house
   * serving the old renditions for up to a year, with no way to clear them short of wiping site
   * data. `immutable` made it worse by forbidding revalidation even on a reload.
   *
   * A week still means the family fetches each picture roughly never, and it bounds being wrong
   * to a week instead of a year. The ETag now covers size and mtime, so once it does revalidate
   * the answer is about the bytes on disk rather than about the file's name.
   */
  // `private` for a picture that is not free: a shared cache in front of this process must never
  // hand the owner household's copy to a stranger.
  const CACHE = `${free ? "public" : "private"}, max-age=604800`;

  let info;
  try {
    info = await stat(file);
  } catch {
    // Not stored yet, or pruned. Answered BEFORE the 304 below on purpose: a phone holding the
    // old ETag for a file that has since been removed would otherwise be told "not modified"
    // forever and would render a broken image instead of falling back. The client holds the
    // remote URL and retries there, so this is a miss rather than a lost picture.
    json(res, 404, { error: "not stored" });
    return;
  }

  const etag = `"${stem}-${width}-${info.size}-${Math.trunc(info.mtimeMs)}"`;
  if (etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, { etag, "cache-control": CACHE });
    res.end();
    return;
  }

  const body = await readFile(file);
  res.writeHead(200, {
    "content-type": "image/webp",
    "content-length": String(body.length),
    "cache-control": CACHE,
    etag,
  });
  res.end(body);
}
