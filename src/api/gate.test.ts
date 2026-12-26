import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FLOW_COOKIE, SESSION_COOKIE } from "./auth.ts";
import { createDevice, DEVICE_COOKIE, newPairing } from "./devices.ts";
import { ROUTE_CLASSES } from "./routes.ts";
import { SYNC_PROTOCOL, SYNC_PROTOCOL_HEADER } from "../sync/wire.ts";
import { createAssistKey, createHouseholdOfOne, revokeAssistKey } from "../core/household.ts";

/**
 * The gate, driven through a real server rather than around it.
 *
 * `server.ts` reads its configuration at import and starts listening, which is right for a
 * one-file application and means the only honest way to ask "what does an unauthenticated
 * request get" is to start one and ask it. Two are started, one per mode, because the mode is
 * fixed at boot — and because the point of the whole exercise is that the two behave
 * differently in exactly one respect and identically in every other.
 */

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "server.ts");
const running: ChildProcess[] = [];
const dirs: string[] = [];

/** A port the operating system has just confirmed is free. */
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

type Instance = { origin: string; dbPath: string };

/**
 * Replaces `fetch` in the child before `server.ts` loads, so `/api/weather` never reaches Bright
 * Sky. Weather URLs get a plausible answer — a reading now and every hour from yesterday to the
 * day after tomorrow, which the cache accepts as fresh. Google's token endpoint signs in one
 * new account whatever the code. Every weather call is appended to the file
 * named by `WG_FETCH_LOG`, so a test can count what went upstream. Anything else is refused.
 */
const FAKE_UPSTREAM = `--import=data:text/javascript,${encodeURIComponent(`
  import { appendFileSync } from "node:fs";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      const claims = { iss: "accounts.google.com", aud: process.env.GOOGLE_CLIENT_ID, exp: 4000000000, sub: "77", email: "neu@example.com", email_verified: true, name: "Neu" };
      return new Response(JSON.stringify({ id_token: "x." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".x" }));
    }
    if (!u.includes("brightsky")) throw new Error("offline in tests");
    if (process.env.WG_FETCH_LOG) appendFileSync(process.env.WG_FETCH_LOG, u + "\\n");
    const h = 3600000;
    const base = Math.floor(Date.now() / h) * h;
    if (u.includes("current_weather")) {
      return new Response(JSON.stringify({ weather: { timestamp: new Date(base).toISOString(), temperature: 10 } }));
    }
    const rows = [];
    for (let i = -24; i <= 72; i++) rows.push({ timestamp: new Date(base + i * h).toISOString(), temperature: 10 });
    return new Response(JSON.stringify({ weather: rows }));
  };
`)}`;

async function startServer(
  env: Record<string, string>,
  opts: { offline?: boolean; fetchLog?: string } = {},
): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-gate-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");

  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", ...(opts.offline ? [FAKE_UPSTREAM] : []), serverPath],
    {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        WASGEHT_DB: dbPath,
        // Where `putTiles` writes, whatever the developer's shell has set.
        WASGEHT_TILES_DIR: join(dir, "tiles"),
        ...(opts.fetchLog === undefined ? {} : { WG_FETCH_LOG: opts.fetchLog }),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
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
  // Windows holds the SQLite file for a moment after the process it belonged to is gone, and
  // a temp directory left behind is not worth failing a suite over.
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the operating system will get to it */
    }
  }
});

/** A live session for user 1, minted the way `openSession` does. */
function signIn(dbPath: string): string {
  const raw = randomBytes(24).toString("base64url");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, 1, '2026-09-02T00:00:00Z', '2099-01-01T00:00:00Z', '2026-09-02T00:00:00Z', NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"));
  db.close();
  return raw;
}

/**
 * Enough configuration for `authFromEnv` to accept the mode. Nothing here ever talks to
 * Google: every test stops at the gate, which is decided before any round trip.
 */
const GOOGLE = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: "http://localhost:8735",
};

/**
 * A long random string, the shape `WASGEHT_SYNC_TOKEN` demands. Not a credential: it exists for
 * the length of one child process.
 */
const SYNC_TOKEN = "0".repeat(16) + "1".repeat(16) + "2".repeat(16) + "3".repeat(16);

test("the corpus push answers on its own token, not on a session", async () => {
  // `pnpm pipeline push` is a CLI: no browser, no cookie, no way through an OAuth round trip.
  // Its endpoint therefore sits ABOVE the sign-in gate, and the risk that placement creates is
  // that it inherits the gate's shape — so this pins both halves of what it must NOT do.
  const app = await startServer({ ...GOOGLE, WASGEHT_SYNC_TOKEN: SYNC_TOKEN });

  // Not a 302 to /login and not the 401 the gate emits: a CLI cannot act on either.
  const noToken = await fetch(`${app.origin}/api/sync/hello`, { redirect: "manual" });
  assert.notEqual(noToken.status, 302, "a redirect to a login page is useless to a CLI");
  assert.equal(noToken.status, 401, "it refuses on its own terms");

  const wrong = await fetch(`${app.origin}/api/sync/hello`, {
    headers: { authorization: `Bearer ${"9".repeat(64)}` },
  });
  assert.equal(wrong.status, 401, "a wrong token is refused");

  const right = await fetch(`${app.origin}/api/sync/hello`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${SYNC_TOKEN}`,
      [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL),
    },
  });
  assert.equal(right.status, 200, "the token alone opens it, with no session anywhere");
});

test("with no token configured the push endpoint does not exist, sign-in off or on", async () => {
  // The failure this guards against: an endpoint that can rewrite every card the family sees
  // becoming reachable merely because `WASGEHT_AUTH=off` on a laptop. Absence of a token is not
  // "no authentication required" — it is "this endpoint is not here".
  const open = await startServer({ WASGEHT_AUTH: "off" });
  const anon = await fetch(`${open.origin}/api/sync/hello`, { redirect: "manual" });
  assert.equal(anon.status, 404, "unconfigured means absent, not open");

  const guessed = await fetch(`${open.origin}/api/sync/hello`, {
    headers: { authorization: `Bearer ${SYNC_TOKEN}` },
  });
  assert.equal(guessed.status, 404, "and no token can conjure it into existence");
});

test("with sign-in on, an unauthenticated API call is 401 JSON and not a page", async () => {
  const app = await startServer(GOOGLE);

  const res = await fetch(`${app.origin}/api/outings`, { redirect: "manual" });
  assert.equal(res.status, 401, "the front end has to tell logged-out from broken");
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(((await res.json()) as { error: string }).error, "Bitte anmelden.");

  // A navigation is a person, not a fetch, and gets sent somewhere they can act.
  const page = await fetch(`${app.origin}/heute`, { redirect: "manual" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login?weiter=%2Fheute");

  // Pictures are gated with everything else.
  assert.equal((await fetch(`${app.origin}/media/abcdef12-480.webp`)).status, 401);

  // And the map tiles, as JSON: the tile reader is a fetch, and a redirect to a page is no tile.
  putTiles(app.dbPath);
  const tiles = await fetch(`${app.origin}/tiles/region.pmtiles`, { headers: { range: "bytes=0-7" }, redirect: "manual" });
  assert.equal(tiles.status, 401);
  assert.match(tiles.headers.get("content-type") ?? "", /application\/json/);
});

/** A small PMTiles v3 file where the server looks for one: `tiles/` next to the database. */
function putTiles(dbPath: string): Buffer {
  const dir = join(dirname(dbPath), "tiles");
  mkdirSync(dir, { recursive: true });
  const body = Buffer.concat([Buffer.from("PMTiles", "ascii"), Buffer.from([3]), randomBytes(56)]);
  writeFileSync(join(dir, "region.pmtiles"), body);
  return body;
}

test("the login page and the assets it needs answer while signed out", async () => {
  const app = await startServer(GOOGLE);

  // A gated stylesheet does not fail loudly — it renders the sign-in page unstyled.
  for (const path of ["/login", "/app.css", "/js/login.js", "/fonts/plex-sans-400-latin.woff2"]) {
    assert.equal((await fetch(`${app.origin}${path}`)).status, 200, path);
  }
  assert.equal((await fetch(`${app.origin}/auth/me`)).status, 200);

  // The app shell is not on that list.
  assert.equal((await fetch(`${app.origin}/`, { redirect: "manual" })).status, 302);

  // Nor can it be reached by dressing it up as something that is. `serveStatic` decodes and
  // normalises before it opens a file, so the gate has to judge the same string.
  const sneaky = await fetch(`${app.origin}/fonts/%2e%2e/js/app.js`, { redirect: "manual" });
  assert.equal(sneaky.status, 302, "a public prefix is not a way past the gate");

  // Nor by asking a public prefix for something that is not there. `serveStatic` answers
  // anything it cannot find with index.html — the single-page fallback — and that turned
  // `/fonts/<anything>` into the whole application, served to a stranger. Measured before the
  // fix: 200, text/html, the shell.
  const missing = await fetch(`${app.origin}/fonts/gibt-es-nicht`, { redirect: "manual" });
  assert.equal(missing.status, 404, "a miss under a public prefix stays a miss");
  assert.doesNotMatch(missing.headers.get("content-type") ?? "", /text\/html/);
});

test("no page and no API answer may be framed by another site", async () => {
  const signedOut = await startServer(GOOGLE);
  const open = await startServer({ WASGEHT_AUTH: "off" });
  const cases: Array<[Instance, string]> = [
    [signedOut, "/"], [signedOut, "/haushalt"], [signedOut, "/koppeln"], [signedOut, "/login"],
    [signedOut, "/api/meta"], [open, "/"], [open, "/haushalt"], [open, "/koppeln"], [open, "/api/meta"],
  ];
  for (const [app, path] of cases) {
    const res = await fetch(`${app.origin}${path}`, { redirect: "manual" });
    await res.arrayBuffer();
    assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'", path);
    assert.equal(res.headers.get("x-frame-options"), "DENY", path);
  }
});

test("only a same-site path survives the sign-in round trip", async () => {
  const app = await startServer(GOOGLE, { offline: true });

  /** Where the browser lands after the whole round trip. */
  const landed = async (weiter: string): Promise<string | null> => {
    const start = await fetch(`${app.origin}/auth/google/start?weiter=${encodeURIComponent(weiter)}`, {
      redirect: "manual",
    });
    assert.equal(start.status, 302, weiter);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const callback = `${app.origin}/auth/google/callback?code=c&state=${state}`;

    // The same link opened in any other browser: no account, and a page that offers another try.
    const elsewhere = await fetch(callback, { redirect: "manual" });
    assert.equal(elsewhere.headers.get("location"), "/login?fehler=abgelaufen");
    assert.equal(cookieValue(elsewhere.headers.getSetCookie(), SESSION_COOKIE), null);

    const back = await fetch(callback, {
      redirect: "manual",
      headers: { cookie: start.headers.getSetCookie()[0]!.split(";")[0]!, "sec-fetch-site": "cross-site" },
    });
    const set = back.headers.getSetCookie();
    assert.ok(cookieValue(set, SESSION_COOKIE), "signed in");
    assert.equal(cookieValue(set, FLOW_COOKIE), "", "and the sign-in's own cookie is cleared");
    return back.headers.get("location");
  };

  assert.equal(await landed("/heute"), "/heute", "the gate's own hand-off still works");
  // A browser normalises the backslash to a slash, so this is `//evil.example` — an open
  // redirect off the household's hostname, emitted by the callback's Location header.
  assert.equal(await landed("/\\evil.example"), "/");
  assert.equal(await landed("//evil.example"), "/");
  assert.equal(await landed("https://evil.example"), "/");
});

test("no signed-in account can undo a corpus rejection, and is told so", async () => {
  const app = await startServer(GOOGLE);

  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const outingId = Number(
    db
      .prepare(
        `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                             drive_minutes, field_layers, extras, created_at, updated_at)
         VALUES ('bad', 'Nichts', 'nichts', 48.47, 9.23, 'u0v9abc', 'rejected', 'anchor', 20,
                 '{}', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  // The corpus decision that hid it: unowned, exactly as the owner's discard writes one.
  db.prepare(
    `INSERT INTO exclusion (user_id, key_kind, key, reason, permanent, group_id, decided_at,
                            decided_by)
     VALUES (NULL, 'outing_id', ?, 'dull_for_kids', 0, 'g-test', '2026-01-01T00:00:00Z', 'human')`,
  ).run(String(outingId));
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, '99', 'test@example.com', 'Test', 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
  ).run();
  createHouseholdOfOne(db, 2, "Test", "2026-09-02T00:00:00Z");
  const raw = randomBytes(24).toString("base64url");
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, 2, '2026-09-02T00:00:00Z', '2099-01-01T00:00:00Z', '2026-09-02T00:00:00Z', NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"));
  db.close();

  const res = await fetch(`${app.origin}/api/outings/${outingId}/undiscard`, {
    method: "POST",
    headers: { cookie: `${SESSION_COOKIE}=${raw}`, "content-type": "application/json" },
    body: "{}",
  });
  // Not `{ ok: true, removed: 0 }`: the card would stay gone and nothing would say why.
  assert.equal(res.status, 403);
  assert.match(((await res.json()) as { error: string }).error, /für alle aussortiert/);

  // And the corpus is untouched by the attempt.
  const after = new DatabaseSync(app.dbPath, { readOnly: true });
  const row = after.prepare("SELECT status FROM outing WHERE id = ?").get(outingId) as {
    status: string;
  };
  after.close();
  assert.equal(row.status, "rejected");
});

test("/auth/me carries what the Abmelden row reads, and forgets it on logout", async () => {
  // Einstellungen builds its "Konto" section from this shape: `mode` decides whether the row
  // exists at all, `viewer.email` labels it. A change here silently removes the only way out
  // of the app, so the contract is pinned rather than assumed.
  const app = await startServer(GOOGLE);
  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;

  const me = (await (await fetch(`${app.origin}/auth/me`, { headers: { cookie } })).json()) as {
    mode: string;
    viewer: { email: string } | null;
  };
  assert.equal(me.mode, "google");
  assert.equal(me.viewer?.email, "haushalt@localhost", "the row has something to label itself");

  const out = await fetch(`${app.origin}/auth/logout`, {
    method: "POST",
    headers: { cookie },
    redirect: "manual",
  });
  assert.equal(out.status, 302);
  assert.equal(out.headers.get("location"), "/login", "the form lands somewhere usable");
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/, "and the cookie is gone");

  // The same cookie now says nobody, so the section disappears on the next open.
  const after = (await (await fetch(`${app.origin}/auth/me`, { headers: { cookie } })).json()) as {
    viewer: unknown;
  };
  assert.equal(after.viewer, null);
});

test("with sign-in off there is nothing to sign out of, and /auth/me says so", async () => {
  // The section must not render a button that ends on a login page nobody can get past.
  const app = await startServer({ WASGEHT_AUTH: "off" });
  const me = (await (await fetch(`${app.origin}/auth/me`)).json()) as {
    mode: string;
    viewer: unknown;
  };
  assert.equal(me.mode, "off");
  assert.equal(me.viewer, null);
});

test("the healthcheck answers while gated, and says nothing about the corpus", async () => {
  // Docker's healthcheck carries no cookie. It used to call /api/meta, which the gate answers
  // with 401 — so the container reported itself unhealthy on every probe while serving the
  // family perfectly well, and both Unraid and watchtower act on that.
  const app = await startServer(GOOGLE);

  const res = await fetch(`${app.origin}/healthz`, { redirect: "manual" });
  assert.equal(res.status, 200, "no session, and still answered");
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(body, { ok: true }, "a stranger learns only that something is running");

  // And it is a real probe: /api/meta stays refused, so this is not a hole in the gate.
  assert.equal((await fetch(`${app.origin}/api/meta`)).status, 401);
});

test("a session in use slides forward in the BROWSER too, not only in the row", async () => {
  // Sliding expiry moved `session.expires_at` and nothing else. `Max-Age` is fixed at sign-in,
  // so the phone threw its cookie away exactly ninety days after the login however heavily it
  // had been used — the failure sliding expiry exists to prevent — and the row it left behind
  // was invisible to the expiry sweep.
  const app = await startServer(GOOGLE);
  // `signIn` backdates last_seen_at, which is what a phone that has not been touched today is.
  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;

  const first = await fetch(`${app.origin}/api/outings`, { headers: { cookie } });
  assert.equal(first.status, 200);
  const set = first.headers.get("set-cookie") ?? "";
  assert.match(set, new RegExp(`^${SESSION_COOKIE}=`), "the same session, re-issued");
  assert.match(set, /Max-Age=7776000/, "ninety days from now rather than from sign-in");
  assert.match(set, /HttpOnly/);
  assert.doesNotMatch(set, /NaN/);

  // And not on every request: the row was just touched, so there is nothing to re-issue. One
  // UPDATE and one header per asset would be real write amplification behind the gate.
  const second = await fetch(`${app.origin}/api/outings`, { headers: { cookie } });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("set-cookie"), null, "throttled, like the UPDATE it mirrors");
});

test("a session gets through, and a GET cannot end it", async () => {
  const app = await startServer(GOOGLE);
  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;

  const res = await fetch(`${app.origin}/api/outings`, { headers: { cookie } });
  assert.equal(res.status, 200);

  // And the single-page fallback still works for a route the client owns — the shell is
  // refused to strangers, not to the family.
  const deep = await fetch(`${app.origin}/liste/irgendwas`, { headers: { cookie } });
  assert.equal(deep.status, 200);
  assert.match(deep.headers.get("content-type") ?? "", /text\/html/);

  // The map tiles answer a signed-in person, and a missing file is a miss, never the app shell.
  const tilesFile = putTiles(app.dbPath);
  const tiles = await fetch(`${app.origin}/tiles/region.pmtiles`, { headers: { cookie, range: "bytes=-8" } });
  assert.equal(tiles.status, 206);
  assert.deepEqual(Buffer.from(await tiles.arrayBuffer()), tilesFile.subarray(tilesFile.length - 8));
  assert.equal((await fetch(`${app.origin}/tiles/other.pmtiles`, { headers: { cookie } })).status, 404);

  // SameSite=Lax means the browser sends the cookie on a top-level cross-site GET, so a
  // logout on GET is a link anybody can put anywhere to sign the household out.
  const bad = await fetch(`${app.origin}/auth/logout`, { headers: { cookie }, redirect: "manual" });
  assert.equal(bad.status, 405);
  assert.equal((await fetch(`${app.origin}/api/outings`, { headers: { cookie } })).status, 200);

  const out = await fetch(`${app.origin}/auth/logout`, {
    method: "POST",
    headers: { cookie },
    redirect: "manual",
  });
  assert.equal(out.status, 302);
  assert.equal((await fetch(`${app.origin}/api/outings`, { headers: { cookie } })).status, 401);
});

test("with sign-in off nothing is gated, exactly as before accounts existed", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });

  assert.equal((await fetch(`${app.origin}/api/outings`)).status, 200);
  assert.equal((await fetch(`${app.origin}/api/meta`)).status, 200);
  assert.equal((await fetch(`${app.origin}/`, { redirect: "manual" })).status, 200);

  // And the deck is the household's, without anybody having signed in.
  const meta = (await (await fetch(`${app.origin}/api/meta`)).json()) as {
    family: { kids: Array<{ name: string }> };
  };
  assert.deepEqual(
    meta.family.kids.map((k) => k.name),
    ["Emma", "Ben", "Paul"],
  );
});

test("a shared link has a description and a picture with absolute addresses", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  const html = await (await fetch(`${app.origin}/`)).text();
  assert.doesNotMatch(html, /%APP_ORIGIN%/);
  assert.match(html, /<meta name="description" content="[^"]{50,}"/);
  const picture = /<meta property="og:image" content="(https?:\/\/[^"]+)"/.exec(html)?.[1];
  assert.ok(picture, "og:image is absolute");
  const res = await fetch(`${app.origin}${new URL(picture).pathname}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
});

test("what a browser needs before it will offer to install answers while signed out", async () => {
  const app = await startServer(GOOGLE);

  // The failure this pins is silent. A <link rel="manifest"> is fetched with NO cookie unless
  // it says crossorigin="use-credentials", so behind the gate it takes the 302 to /login,
  // Chrome reads the sign-in page as the manifest, and the only symptom is that "Zum
  // Startbildschirm hinzufügen" never appears. Nothing logs, nothing 401s.
  const manifest = await fetch(`${app.origin}/manifest.webmanifest`, { redirect: "manual" });
  assert.equal(manifest.status, 200, "the manifest");
  const parsed = JSON.parse(await manifest.text()) as { icons: { src: string }[]; name: string };
  assert.ok(parsed.name, "and it really is the manifest, not the login page");

  // Every icon it names, because the browser fetches those on its own too.
  for (const icon of parsed.icons) {
    assert.equal((await fetch(`${app.origin}${icon.src}`)).status, 200, icon.src);
  }
  assert.equal((await fetch(`${app.origin}/sw.js`)).status, 200, "the service worker");

  // Handed out deliberately, so it must not say more than the sign-in page already does.
  // Anything about where the family lives or who they are belongs behind the gate.
  assert.doesNotMatch(
    JSON.stringify(parsed),
    /Eningen|Emma|Ben|Paul/,
    "the public manifest names no place and no child",
  );

  // Named one by one, not opened as a directory: a file added to public/icons/ later is not
  // published by the act of putting it there.
  assert.equal(
    (await fetch(`${app.origin}/icons/geheim.png`, { redirect: "manual" })).status,
    302,
    "an icon nobody listed is still behind the gate",
  );

  // Opening the gate for the icons did not open it for the photographs.
  assert.equal(
    (await fetch(`${app.origin}/media/anything.webp`, { redirect: "manual" })).status,
    401,
    "the pictures stay behind the gate",
  );
});

// ---- the read-only token ------------------------------------------------------------------

/**
 * Another service on the home network (the household's voice assistant) reading what is on and
 * where to go. A different string from SYNC_TOKEN on purpose: the two must open different doors.
 */
const READ_TOKEN = "a".repeat(20) + "b".repeat(20) + "c".repeat(20);
const READ_ROUTES = ["/api/events", "/api/outings", "/api/weather"];
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/**
 * Three published places, one of them snoozed and one discarded BY THE HOUSEHOLD (user 1). A
 * caller that acts as the household sees only the first; one that acted as nobody would see all
 * three.
 */
function seedOutings(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const now = "2026-09-02T00:00:00Z";
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  add.run(9001, "offen", "Offen", "offen", now, now);
  add.run(9002, "verschoben", "Verschoben", "verschoben", now, now);
  add.run(9003, "verworfen", "Verworfen", "verworfen", now, now);
  db.prepare(
    `INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at)
     VALUES (1, 1, 9002, '2099-01-01T00:00:00Z', NULL, ?)`,
  ).run(now);
  db.prepare(
    `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
     VALUES (1, 1, 'outing_id', '9003', 'dull_for_kids', 0, 'g-test', ?, 'human')`,
  ).run(now);
  db.close();
}

test("the read token opens exactly three GET routes, as the household", async () => {
  const app = await startServer(
    { ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_SYNC_TOKEN: SYNC_TOKEN },
    { offline: true },
  );

  for (const path of READ_ROUTES) {
    const res = await fetch(`${app.origin}${path}`, { headers: bearer(READ_TOKEN) });
    assert.equal(res.status, 200, `${path} with the read token`);
    assert.equal(res.headers.get("set-cookie"), null, "a token caller is not handed a session");
  }

  // The household's own judgements apply: the snoozed and the discarded place are hidden.
  seedOutings(app.dbPath);
  const outings = (await (
    await fetch(`${app.origin}/api/outings`, { headers: bearer(READ_TOKEN) })
  ).json()) as { items: Array<{ id: number }> };
  assert.deepEqual(outings.items.map((o) => o.id), [9001], "acts as the household user");

  // Same paths, any other method: refused exactly as a stranger is.
  for (const path of READ_ROUTES) {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${app.origin}${path}`, { method, headers: bearer(READ_TOKEN) });
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  }

  // Every other API path, including ones that merely start with the same letters.
  const closed = [
    "/api/events/1", "/api/events/", "/api/eventsx", "/api/events/1/bookmark",
    "/api/outings/1", "/api/outings/", "/api/outingsx", "/api/outings/1/snooze",
    "/api/outings/1/discard", "/api/outings/1/facts", "/api/weatherx",
    "/api/meta", "/api/hosts", "/api/people", "/api/collections", "/api/bookmarks",
    "/api/discarded", "/api/notifications", "/api/push/config", "/api/push/subscriptions",
    "/media/abcdef12-480.webp",
  ];
  for (const path of closed) {
    const res = await fetch(`${app.origin}${path}`, { headers: bearer(READ_TOKEN), redirect: "manual" });
    assert.equal(res.status, 401, `GET ${path}`);
  }
  for (const path of ["/api/outings/1/snooze", "/api/events/1/bookmark", "/api/collections"]) {
    const res = await fetch(`${app.origin}${path}`, { method: "POST", headers: bearer(READ_TOKEN) });
    assert.equal(res.status, 401, `POST ${path}`);
  }
  // A page navigation is not an API read either.
  const page = await fetch(`${app.origin}/heute`, { headers: bearer(READ_TOKEN), redirect: "manual" });
  assert.equal(page.status, 302);

  // The two tokens open different doors.
  const pushWithRead = await fetch(`${app.origin}/api/sync/hello`, {
    method: "POST",
    headers: bearer(READ_TOKEN),
  });
  assert.equal(pushWithRead.status, 401, "the read token does not open the corpus push");
  for (const path of READ_ROUTES) {
    const res = await fetch(`${app.origin}${path}`, { headers: bearer(SYNC_TOKEN) });
    assert.equal(res.status, 401, `the sync token does not open ${path}`);
  }
});

test("a wrong, missing or unconfigured read token is refused exactly as before", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN });
  for (const headers of [{}, bearer("z".repeat(60)), bearer(READ_TOKEN.slice(1)), { authorization: READ_TOKEN }]) {
    const res = await fetch(`${app.origin}/api/events`, { headers });
    assert.equal(res.status, 401);
    // Nothing in the answer says a read token exists here.
    assert.deepEqual(await res.json(), { error: "Bitte anmelden." });
  }

  const none = await startServer(GOOGLE);
  const res = await fetch(`${none.origin}/api/events`, { headers: bearer(READ_TOKEN) });
  assert.equal(res.status, 401, "no token configured: no token works");
  assert.deepEqual(await res.json(), { error: "Bitte anmelden." });
});

test("a read token that is too short, or the same as the sync token, opens nothing", async () => {
  const short = "s".repeat(31);
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: short });
  assert.equal((await fetch(`${app.origin}/api/events`, { headers: bearer(short) })).status, 401);

  // One string for both would let the push credential read, and the read credential push.
  const same = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: SYNC_TOKEN, WASGEHT_SYNC_TOKEN: SYNC_TOKEN });
  assert.equal((await fetch(`${same.origin}/api/events`, { headers: bearer(SYNC_TOKEN) })).status, 401);
});

test("/api/events takes an exact from..to range, and refuses a bad one with 400", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  const bad = [
    "from=2026-13-01&to=2026-13-02",
    "from=2026-02-30&to=2026-03-01",
    "from=heute&to=morgen",
    "from=2026-10-10&to=2026-10-09",
    "from=2026-10-10",
    "to=2026-10-10",
    "from=2026-10-01&to=2026-12-01",
  ];
  for (const query of bad) {
    const res = await fetch(`${app.origin}/api/events?${query}`);
    assert.equal(res.status, 400, query);
    const body = (await res.json()) as { error: string };
    assert.ok(body.error.length > 0, "a plain message");
  }
  const ok = await fetch(`${app.origin}/api/events?from=2026-10-10&to=2026-10-11&limit=50`);
  assert.equal(ok.status, 200);
  assert.equal((await fetch(`${app.origin}/api/events`)).status, 200, "no range, as before");
});

test("HEAD and OPTIONS with the read token are refused like any other method", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN });
  for (const path of READ_ROUTES) {
    for (const method of ["HEAD", "OPTIONS"]) {
      const res = await fetch(`${app.origin}${path}`, { method, headers: bearer(READ_TOKEN) });
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  }
});

test("the read token cannot make the weather go upstream; a signed-in force=1 still does", async () => {
  const fetchLog = join(mkdtempSync(join(tmpdir(), "wg-fetch-")), "fetches.log");
  dirs.push(dirname(fetchLog));
  const app = await startServer(
    { ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN },
    { offline: true, fetchLog },
  );
  const upstream = (): number => {
    try {
      return readFileSync(fetchLog, "utf8").split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  // The first read fills the cache: current and forecast, two calls.
  assert.equal((await fetch(`${app.origin}/api/weather`, { headers: bearer(READ_TOKEN) })).status, 200);
  assert.equal(upstream(), 2, "the cache was empty");

  const forced = await fetch(`${app.origin}/api/weather?force=1`, { headers: bearer(READ_TOKEN) });
  assert.equal(forced.status, 200);
  assert.equal(upstream(), 2, "force=1 from the read token is ignored while the cache is fresh");

  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;
  assert.equal((await fetch(`${app.origin}/api/weather?force=1`, { headers: { cookie } })).status, 200);
  assert.equal(upstream(), 4, "a signed-in caller's force=1 still asks upstream");
});

/** `n` suitable events from tomorrow on, each its own day's afternoon, plus one far out. */
function seedEvents(dbPath: string, n: number, farOutDays: number): void {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const day = (offset: number): string =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const add = db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES ('test', ?, 'Eningen unter Achalm', ?, ?, ?, 1, 48.5, 9.3, 10,
             '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
  );
  for (let i = 0; i < n; i++) add.run(`e${i}`, `Termin ${i}`, `termin ${i}`, `${day(2)}T14:00:00`);
  add.run("far", "Weit weg", "weit weg", `${day(farOutDays)}T14:00:00`);
  db.close();
}

test("a read-token caller's limit and days are clamped; the app's own are not", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN });
  seedEvents(app.dbPath, 201, 70);
  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;
  const count = async (query: string, headers: Record<string, string>): Promise<number> => {
    const res = await fetch(`${app.origin}/api/events?${query}`, { headers });
    assert.equal(res.status, 200, query);
    return ((await res.json()) as { items: unknown[] }).items.length;
  };

  assert.equal(await count("limit=1000", bearer(READ_TOKEN)), 200, "token: at most 200");
  assert.equal(await count("limit=0", bearer(READ_TOKEN)), 1, "token: at least 1");
  assert.equal(await count("limit=1000", { cookie }), 201, "the calendar asks for 400 and gets it");
  // Seventy days out is past the token's 60-day ceiling and inside a signed-in 90.
  assert.equal(await count("limit=1000&days=90", bearer(READ_TOKEN)), 200);
  const far = async (headers: Record<string, string>): Promise<boolean> => {
    const res = await fetch(`${app.origin}/api/events?days=90&limit=1000&maxDrive=60`, { headers });
    const items = ((await res.json()) as { items: Array<{ title: string }> }).items;
    return items.some((e) => e.title === "Weit weg");
  };
  assert.equal(await far(bearer(READ_TOKEN)), false, "token: days clamped to 60");
  assert.equal(await far({ cookie }), true, "signed in: 90 days means 90 days");

  // Outings: 51 places; the token gets at most 50.
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const add = db.prepare(
    `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, '2026-09-02', '2026-09-02')`,
  );
  for (let i = 0; i < 51; i++) add.run(`ort-${i}`, `Ort ${i}`, `ort ${i}`);
  db.close();
  const outings = async (query: string, headers: Record<string, string>): Promise<number> => {
    const res = await fetch(`${app.origin}/api/outings?${query}`, { headers });
    assert.equal(res.status, 200, query);
    return ((await res.json()) as { items: unknown[] }).items.length;
  };
  assert.equal(await outings("limit=100", bearer(READ_TOKEN)), 50, "token: at most 50 outings");
  assert.equal(await outings("limit=0", bearer(READ_TOKEN)), 1, "token: at least 1");
  assert.equal(await outings("", bearer(READ_TOKEN)), 50, "and the default is clamped too");
  assert.equal(await outings("limit=100", { cookie }), 51);
});

test("a number that is not a finite number is a 400 in words, never a 500", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  const cases = [
    "/api/events?days=1e400",
    "/api/events?limit=abc",
    "/api/events?maxDrive=Infinity",
    "/api/outings?limit=1e400",
    "/api/outings?maxDrive=NaN",
    "/api/outings?offset=x",
    "/api/outings?ring=-Infinity",
  ];
  for (const path of cases) {
    const res = await fetch(`${app.origin}${path}`);
    assert.equal(res.status, 400, path);
    const { error } = (await res.json()) as { error: string };
    assert.match(error, /must be a number/, path);
  }
  assert.equal((await fetch(`${app.origin}/api/events?days=7&limit=5&maxDrive=30`)).status, 200);
  assert.equal((await fetch(`${app.origin}/api/outings?limit=5&offset=0&maxDrive=30`)).status, 200);
});

test("town and the text search answer the read key exactly as they answer the household", async () => {
  const app = await startServer(
    { ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_SYNC_TOKEN: SYNC_TOKEN },
    { offline: true },
  );
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, municipality, lat, lon, geohash7, status,
                         discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, '2026-09-02', '2026-09-02')`,
  );
  add.run(9101, "gehege", "Gehege", "gehege", "Tübingen");
  add.run(9102, "freibad", "Freibad", "freibad", "Reutlingen");
  db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT 9101, id FROM tag WHERE key = 'tiere'").run();
  db.prepare("INSERT INTO outing_tag (outing_id, tag_id) SELECT 9102, id FROM tag WHERE key = 'wasser'").run();
  // The household's own visit: private, and it must read the same through either door.
  db.prepare(
    `INSERT INTO visit (user_id, household_id, outing_id, visited_on, rating, created_at)
     VALUES (1, 1, 9101, '2026-09-01', 5, '2026-09-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at,
                        family_ok, lat, lon, drive_minutes, first_seen_at, last_seen_at)
     VALUES ('test', ?, ?, ?, ?, ?, 1, 48.5, 9.3, 10, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
  ).run("t1", "Tübingen", "Stocherkahnrennen", "stocherkahnrennen",
    `${new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)}T14:00:00`);
  db.close();
  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;

  const get = async (path: string, headers: Record<string, string>): Promise<Record<string, unknown>> => {
    const res = await fetch(`${app.origin}${path}`, { headers });
    assert.equal(res.status, 200, path);
    return (await res.json()) as Record<string, unknown>;
  };
  for (const headers of [bearer(READ_TOKEN), { cookie }]) {
    const zoo = await get("/api/outings?q=Zoo&semantic=0", headers);
    assert.deepEqual((zoo.items as Array<{ id: number }>).map((o) => o.id), [9101]);
    assert.equal(zoo.search, "synonym");
    const town = await get("/api/outings?town=tuebingen", headers);
    const [gehege] = town.items as Array<Record<string, unknown>>;
    assert.equal((town.items as unknown[]).length, 1);
    assert.equal(gehege!.id, 9101);
    assert.equal(gehege!.visits, 1, "the household's own visit count, through either door");
    assert.equal(gehege!.avg_rating, 5);
    const both = await get("/api/outings?town=Reutlingen&payoff=tiere", headers);
    assert.deepEqual(both.items, []);
    const events = await get("/api/events?town=T%C3%BCbingen&days=7", headers);
    assert.deepEqual((events.items as Array<{ title: string }>).map((e) => e.title), ["Stocherkahnrennen"]);
    const none = await get("/api/events?town=Atlantis", headers);
    assert.deepEqual(none.items, [], "an unknown town is an empty list, not an error");
    const blank = await get("/api/outings?town=", headers);
    assert.equal((blank.items as unknown[]).length, 2, "an empty town is no filter");
  }
});

test("a town that is too long or names nothing is a 400 in words", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  for (const path of ["/api/outings", "/api/events"]) {
    for (const [town, why] of [["x".repeat(61), /at most 60/], ["%20-%2F%20", /name a place/]] as const) {
      const res = await fetch(`${app.origin}${path}?town=${town}`);
      assert.equal(res.status, 400, `${path} town=${town}`);
      assert.match(((await res.json()) as { error: string }).error, why);
    }
    assert.equal((await fetch(`${app.origin}${path}?town=${"x".repeat(60)}`)).status, 200);
  }
  const long = await fetch(`${app.origin}/api/outings?q=${"x".repeat(201)}&semantic=0`);
  assert.equal(long.status, 400, "q over 200 characters");
  assert.match(((await long.json()) as { error: string }).error, /at most 200/);
  assert.equal((await fetch(`${app.origin}/api/outings?q=${"x".repeat(200)}&semantic=0`)).status, 200);
});

// ---- the assist token ---------------------------------------------------------------------

/** The voice assistant's write key: a third string, different from the read and sync tokens. */
const ASSIST_TOKEN = "x".repeat(20) + "y".repeat(20) + "z".repeat(20);

/**
 * Every write the app has, as `server.ts` routes them today. There is no router table to read
 * them from, so they are listed: the point is that the assist key opens none of them, and the
 * gate refuses by default, so a write added later is refused without being listed here.
 */
const APP_WRITES: Array<[string, string]> = [
  ["POST", "/api/visits"], ["POST", "/api/outings/unsnooze-all"], ["POST", "/api/outings/9001/snooze"],
  ["POST", "/api/outings/9001/unsnooze"], ["POST", "/api/outings/9001/discard"],
  ["POST", "/api/outings/9001/undiscard"], ["POST", "/api/people"], ["POST", "/api/push/subscribe"],
  ["POST", "/api/push/unsubscribe"], ["POST", "/api/push/test"], ["POST", "/api/events/1/bookmark"],
  ["POST", "/api/collections"], ["POST", "/api/collections/1/items"], ["PATCH", "/api/push/toggles"],
  ["PATCH", "/api/people/1"], ["PATCH", "/api/outings/9001/facts"], ["DELETE", "/api/events/1/bookmark"],
  ["DELETE", "/api/people/1"], ["DELETE", "/api/collections/1/items/9001"], ["POST", "/api/sync/hello"],
  // The assist routes themselves under any other method, and near-misses of their paths.
  ["GET", "/api/assist/visit"], ["DELETE", "/api/assist/visit"], ["PUT", "/api/assist/snooze"],
  ["POST", "/api/assist/visit/"], ["POST", "/api/assist/visits"], ["POST", "/api/assist/"],
];

const ASSIST_CALLS: Array<[string, Record<string, unknown>]> = [
  ["/api/assist/visit", { outingId: 9001, rating: 4 }],
  ["/api/assist/favourite", { outingId: 9001, favourite: true }],
  ["/api/assist/snooze", { outingId: 9001 }],
  ["/api/assist/unsnooze", { outingId: 9001 }],
  ["/api/assist/visit/undo", { outingId: 9001 }],
];

const post = (origin: string, path: string, body: unknown, headers: Record<string, string>) =>
  fetch(`${origin}${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** Rows the household has written, by table: what a refused write must leave untouched. */
function householdRows(dbPath: string): Record<string, number> {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const out: Record<string, number> = {};
  for (const t of ["visit", "snooze", "collection", "collection_item", "exclusion", "person"]) {
    out[t] = (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  }
  db.close();
  return out;
}

/**
 * A household key for the voice assistant, created by `userId` the way Einstellungen › Haushalt ›
 * Sprachassistent creates one. Not a credential: it lives as long as the child process.
 */
function assistKeyFor(dbPath: string, userId: number): { key: string; id: number } {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    return createAssistKey(db, userId, "Küche", new Date().toISOString());
  } finally {
    db.close();
  }
}

/** Account `id` with a household of its own, nobody else in it. */
function stranger(dbPath: string, id: number): void {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, 'Fremd', 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
  ).run(id, `sub-${id}`, `u${id}@example.org`);
  createHouseholdOfOne(db, id, "Fremd", "2026-09-02T00:00:00Z");
  db.close();
}

test("a household key records a visit, a favourite and a snooze for its household", async () => {
  const app = await startServer(
    { ...GOOGLE, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_SYNC_TOKEN: SYNC_TOKEN },
    { offline: true },
  );
  seedOutings(app.dbPath);
  const { key } = assistKeyFor(app.dbPath, 1);

  const visit = await post(app.origin, "/api/assist/visit", { outingId: 9001, rating: 4 }, bearer(key));
  assert.equal(visit.status, 201);
  assert.equal(visit.headers.get("set-cookie"), null);
  const again = await post(app.origin, "/api/assist/visit", { outingId: 9001 }, bearer(key));
  assert.equal(again.status, 200, "the same place and day is the same visit");
  assert.equal(
    (await post(app.origin, "/api/assist/favourite", { outingId: 9001, favourite: true }, bearer(key))).status,
    200,
  );

  const db = new DatabaseSync(app.dbPath);
  const rows = db
    .prepare("SELECT user_id, outing_id, rating, via, client_ref LIKE 'assist:%' AS mine FROM visit")
    .all()
    .map((r) => ({ ...r }));
  db.close();
  assert.deepEqual(rows, [{ user_id: 1, outing_id: 9001, rating: 4, via: "assist", mine: 1 }]);

  // Read back through the assist key: the household's yes/no answers, and the new filters.
  const read = async (path: string) =>
    (await (await fetch(`${app.origin}${path}`, { headers: bearer(key) })).json()) as {
      items: Array<Record<string, unknown>>;
    };
  const fav = await read("/api/outings?favourites=1");
  assert.deepEqual(fav.items.map((o) => o.id), [9001]);
  assert.equal(fav.items[0]!.visited, true);
  assert.equal(fav.items[0]!.favourite, true);
  assert.equal(fav.items[0]!.snoozed, false);
  assert.match(String(fav.items[0]!.last_visit), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal("note" in fav.items[0]!, false, "no notes");
  assert.deepEqual((await read("/api/outings?visited=1&order=longest_ago")).items.map((o) => o.id), [9001]);
  assert.deepEqual((await read("/api/outings?unvisited=1")).items, []);

  // Snoozed: off the deck, and back on with unsnooze.
  await post(app.origin, "/api/assist/snooze", { outingId: 9001 }, bearer(key));
  assert.deepEqual((await read("/api/outings")).items, []);
  const snoozed = await read("/api/outings?snoozed=1");
  assert.equal(snoozed.items.find((o) => o.id === 9001)!.snoozed, true);
  await post(app.origin, "/api/assist/unsnooze", { outingId: 9001 }, bearer(key));
  assert.deepEqual((await read("/api/outings")).items.map((o) => o.id), [9001]);

  // Undo the visit taken back by voice.
  assert.equal((await post(app.origin, "/api/assist/visit/undo", { outingId: 9001 }, bearer(key))).status, 200);
  assert.equal(householdRows(app.dbPath).visit, 0);
});

test("a household key snoozes for the days it sends, and an out-of-range days is a 400", async () => {
  const app = await startServer({ ...GOOGLE }, { offline: true });
  seedOutings(app.dbPath);
  const { key } = assistKeyFor(app.dbPath, 1);
  const refused = await post(app.origin, "/api/assist/snooze", { outingId: 9001, days: 0 }, bearer(key));
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /days must be a whole number/);

  const res = await post(app.origin, "/api/assist/snooze", { outingId: 9001, days: 1 }, bearer(key));
  assert.equal(res.status, 200);
  const { until } = (await res.json()) as { until: string };
  const daysLeft = (Date.parse(until) - Date.now()) / 86_400_000;
  assert.ok(daysLeft > 0 && daysLeft <= 1, "one day, not the default");
});

test("a household key reads the worth-it order, with a reason per place and no snoozed one", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN }, { offline: true });
  seedOutings(app.dbPath);
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  // Farther than 9001 but much better endorsed: only the worth-it order puts it first.
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, endorsement, created_at, updated_at)
     VALUES (9004, 'gut', 'Gut', 'gut', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 30, 9, 'x', 'x')`,
  ).run();
  db.close();
  const { key } = assistKeyFor(app.dbPath, 1);

  const read = async (path: string, token: string) => {
    const res = await fetch(`${app.origin}${path}`, { headers: bearer(token) });
    assert.equal(res.status, 200, path);
    return (await res.json()) as { total: number; items: Array<{ id: number; reason?: unknown }> };
  };
  for (const path of ["/api/outings?order=worth_it", "/api/outings?order=worth_it&snoozed=1"]) {
    const ranked = await read(path, key);
    assert.deepEqual(ranked.items.map((o) => [o.id, o.reason]), [[9004, "Neu für euch"], [9001, "Neu für euch"]], path);
    assert.equal(ranked.total, 2, path);
  }
  const plain = await read("/api/outings?order=worth_it", READ_TOKEN);
  assert.deepEqual(plain.items.map((o) => o.id), [9001, 9004], "the read key keeps the drive-time order");
  assert.equal("reason" in plain.items[0]!, false);
});

test("no key, the read key and the sync key cannot write; the assist key opens nothing else", async () => {
  const app = await startServer(
    { ...GOOGLE, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_SYNC_TOKEN: SYNC_TOKEN },
    { offline: true },
  );
  seedOutings(app.dbPath);
  const before = householdRows(app.dbPath);

  for (const headers of [{}, bearer(READ_TOKEN), bearer(SYNC_TOKEN), bearer(ASSIST_TOKEN.slice(1))]) {
    for (const [path, body] of ASSIST_CALLS) {
      const res = await post(app.origin, path, body, headers);
      assert.equal(res.status, 401, `${path} with ${JSON.stringify(headers).slice(0, 20)}`);
    }
  }
  for (const [method, path] of APP_WRITES) {
    const res = await fetch(`${app.origin}${path}`, {
      method,
      headers: { ...bearer(ASSIST_TOKEN), "content-type": "application/json" },
      body: method === "GET" ? null : JSON.stringify({ outingId: 9001, name: "x", reason: "gone" }),
      redirect: "manual",
    });
    assert.ok([401, 404].includes(res.status), `${method} ${path} answered ${res.status}`);
  }
  // Nor the other GETs a session has.
  for (const path of ["/api/meta", "/api/people", "/api/collections", "/api/outings/9001", "/api/bookmarks"]) {
    assert.equal((await fetch(`${app.origin}${path}`, { headers: bearer(ASSIST_TOKEN) })).status, 401, path);
  }
  assert.deepEqual(householdRows(app.dbPath), before, "nothing refused was stored");

  // A signed-in session does not reach the assist routes either: they act as the household.
  const cookie = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;
  assert.equal((await post(app.origin, "/api/assist/visit", { outingId: 9001 }, { cookie })).status, 404);

  // With sign-in off the routes still exist for the assist key alone.
  const open = await startServer({ WASGEHT_AUTH: "off", WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seedOutings(open.dbPath);
  assert.equal((await post(open.origin, "/api/assist/snooze", { outingId: 9001 }, {})).status, 404);
  assert.equal((await post(open.origin, "/api/assist/snooze", { outingId: 9001 }, bearer(ASSIST_TOKEN))).status, 200);
});

test("an assist key that is short or equal to another key is off", async () => {
  for (const env of [
    { WASGEHT_ASSIST_TOKEN: "s".repeat(31) },
    { WASGEHT_ASSIST_TOKEN: READ_TOKEN, WASGEHT_READ_TOKEN: READ_TOKEN },
    { WASGEHT_ASSIST_TOKEN: SYNC_TOKEN, WASGEHT_SYNC_TOKEN: SYNC_TOKEN },
  ]) {
    const app = await startServer({ ...GOOGLE, ...env });
    seedOutings(app.dbPath);
    const token = env.WASGEHT_ASSIST_TOKEN;
    const res = await post(app.origin, "/api/assist/visit", { outingId: 9001 }, bearer(token));
    assert.ok([401, 404].includes(res.status), `answered ${res.status}`);
    assert.equal(householdRows(app.dbPath).visit, 0);
  }
});

test("each household key's writes are limited to 30 an hour, apart from every other key's", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seedOutings(app.dbPath);
  const kitchen = assistKeyFor(app.dbPath, 1).key;
  const hall = assistKeyFor(app.dbPath, 1).key;
  for (let i = 0; i < 30; i++) {
    const res = await post(app.origin, "/api/assist/unsnooze", { outingId: 9001 }, bearer(kitchen));
    assert.equal(res.status, 200, `write ${i + 1}`);
  }
  const over = await post(app.origin, "/api/assist/snooze", { outingId: 9001 }, bearer(kitchen));
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get("retry-after")) > 0);
  assert.equal(householdRows(app.dbPath).snooze, 1, "the seeded snooze only; the refused one is not stored");
  assert.equal((await post(app.origin, "/api/assist/snooze", { outingId: 9001 }, bearer(hall))).status, 200);
});

test("with sign-in off the env assist token writes as the household, under its own limit", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off", WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seedOutings(app.dbPath);
  assert.equal((await post(app.origin, "/api/assist/visit", { outingId: 9001 }, bearer(ASSIST_TOKEN))).status, 201);
  const db = new DatabaseSync(app.dbPath);
  const rows = db.prepare("SELECT user_id, via FROM visit").all().map((r) => ({ ...r }));
  db.close();
  assert.deepEqual(rows, [{ user_id: 1, via: "assist" }]);
});

test("with sign-in off a household key is refused: only the env assist token writes", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off", WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seedOutings(app.dbPath);
  const key = assistKeyFor(app.dbPath, 1).key;
  const before = householdRows(app.dbPath);
  for (const [path, body] of ASSIST_CALLS) {
    assert.equal((await post(app.origin, path, body, bearer(key))).status, 401, path);
  }
  assert.deepEqual(householdRows(app.dbPath), before, "nothing stored");
  assert.equal((await post(app.origin, "/api/assist/visit", { outingId: 9001 }, bearer(ASSIST_TOKEN))).status, 201);
});

test("with sign-in on the env assist token still reads, but writing asks for a household key", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN }, { offline: true });
  seedOutings(app.dbPath);
  const before = householdRows(app.dbPath);
  assert.equal((await fetch(`${app.origin}/api/outings`, { headers: bearer(ASSIST_TOKEN) })).status, 200);
  for (const [path, body] of ASSIST_CALLS) {
    const res = await post(app.origin, path, body, bearer(ASSIST_TOKEN));
    assert.equal(res.status, 403, path);
    assert.deepEqual(await res.json(), {
      error: "Sprachassistent: bitte in den Einstellungen einen Haushalts-Schlüssel erstellen.",
    });
  }
  assert.deepEqual(householdRows(app.dbPath), before, "nothing stored");
});

test("a household key acts in its household only, and opens nothing a person needs", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_SYNC_TOKEN: SYNC_TOKEN }, { offline: true });
  seedOutings(app.dbPath);
  stranger(app.dbPath, 2);
  const mine = assistKeyFor(app.dbPath, 1);
  const theirs = assistKeyFor(app.dbPath, 2);

  // The stranger's key records into the stranger's household, as the stranger.
  assert.equal((await post(app.origin, "/api/assist/visit", { outingId: 9001 }, bearer(theirs.key))).status, 201);
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const rows = db.prepare("SELECT user_id, household_id, via FROM visit").all().map((r) => ({ ...r }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.user_id, 2);
  assert.equal(rows[0]!.via, "assist");
  assert.notEqual(rows[0]!.household_id, 1);
  db.close();
  const visited = async (key: string) =>
    ((await (await fetch(`${app.origin}/api/outings?visited=1`, { headers: bearer(key) })).json()) as {
      items: Array<{ id: number }>;
    }).items.map((o) => o.id);
  assert.deepEqual(await visited(theirs.key), [9001]);
  assert.deepEqual(await visited(mine.key), [], "the other household does not see it");
  // ...nor take it back.
  assert.equal((await post(app.origin, "/api/assist/visit/undo", { outingId: 9001 }, bearer(mine.key))).status, 404);

  // Nothing beyond the assistant's routes: not the household, not devices, not the app's writes.
  const before = householdRows(app.dbPath);
  for (const [method, path] of [
    ["GET", "/api/household"], ["GET", "/api/household/keys"], ["POST", "/api/household/keys"],
    ["GET", "/api/devices"], ["POST", "/api/devices"], ["GET", "/api/meta"], ["GET", "/api/outings/9001"],
    ...APP_WRITES,
  ] as Array<[string, string]>) {
    const res = await fetch(`${app.origin}${path}`, {
      method,
      headers: { ...bearer(mine.key), "content-type": "application/json" },
      body: method === "GET" ? null : JSON.stringify({ outingId: 9001, name: "x" }),
      redirect: "manual",
    });
    assert.ok([401, 404].includes(res.status), `${method} ${path} answered ${res.status}`);
  }
  assert.deepEqual(householdRows(app.dbPath), before, "nothing refused was stored");

  // Revoked and unknown keys are nobody.
  const revoke = new DatabaseSync(app.dbPath);
  revoke.exec("PRAGMA busy_timeout = 5000");
  revokeAssistKey(revoke, 1, mine.id, new Date().toISOString());
  revoke.close();
  for (const key of [mine.key, randomBytes(32).toString("base64url")]) {
    assert.equal((await post(app.origin, "/api/assist/snooze", { outingId: 9001 }, bearer(key))).status, 401);
    assert.equal((await fetch(`${app.origin}/api/outings`, { headers: bearer(key) })).status, 401);
  }
});

test("the read key's answers are byte-identical whether or not an assist key exists", async () => {
  const plain = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN }, { offline: true });
  const withAssist = await startServer(
    { ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN },
    { offline: true },
  );
  for (const app of [plain, withAssist]) {
    seedOutings(app.dbPath);
    const db = new DatabaseSync(app.dbPath);
    db.prepare(
      "INSERT INTO visit (user_id, household_id, outing_id, visited_on, rating, created_at) VALUES (1, 1, 9001, '2026-09-01', 5, 'x')",
    ).run();
    // Unvisited and not a favourite: what the household-only filters would drop.
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                           drive_minutes, created_at, updated_at)
       VALUES (9004, 'neu', 'Neu', 'neu', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 12, 'x', 'x')`,
    ).run();
    db.close();
  }
  // The household-only filters are ignored for the read key: the answer is the unfiltered one.
  const unfiltered = await (await fetch(`${withAssist.origin}/api/outings`, { headers: bearer(READ_TOKEN) })).text();
  assert.match(unfiltered, /"id":9004/);
  for (const extra of ["favourites=1", "visited=1", "order=longest_ago", "order=worth_it"]) {
    const res = await fetch(`${withAssist.origin}/api/outings?${extra}`, { headers: bearer(READ_TOKEN) });
    assert.equal(await res.text(), unfiltered, `read key with ${extra}`);
  }
  for (const path of ["/api/outings", "/api/outings?town=Atlantis", "/api/outings?unvisited=1", "/api/outings?snoozed=1"]) {
    const [a, b] = await Promise.all(
      [plain, withAssist].map(async (app) => {
        const res = await fetch(`${app.origin}${path}`, { headers: bearer(READ_TOKEN) });
        assert.equal(res.status, 200, path);
        return res.text();
      }),
    );
    assert.equal(a, b, path);
    assert.equal(a!.includes('"favourite"'), false, "the household's yes/no fields are the assist key's");
  }
});

test("path and method variants of the assist routes are refused and store nothing", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seedOutings(app.dbPath);
  const before = householdRows(app.dbPath);
  const body = JSON.stringify({ outingId: 9001, favourite: true });
  const variants: Array<[string, string, Record<string, string>]> = [
    ["POST", "/api/assist/snooze/", {}],
    ["POST", "/API/ASSIST/SNOOZE", {}],
    ["POST", "/api/Assist/snooze", {}],
    ["POST", "/api/assist%2Fsnooze", {}],
    ["POST", "/api/assist/../admin", {}],
    ["POST", "/api/assist/%2e%2e/outings/9001/discard", {}],
    ["POST", "/api/assist/%2E%2E/visits", {}],
    ["HEAD", "/api/assist/snooze", {}],
    ["OPTIONS", "/api/assist/snooze", {}],
    ["GET", "/api/assist/snooze", { "x-http-method-override": "POST" }],
  ];
  for (const [method, path, extra] of variants) {
    const res = await fetch(`${app.origin}${path}`, {
      method,
      headers: { ...bearer(ASSIST_TOKEN), "content-type": "application/json", ...extra },
      body: method === "POST" ? body : null,
      redirect: "manual",
    });
    // A path outside `/api/` is a page navigation, and the gate refuses it with the login redirect.
    const refused = path.startsWith("/api/") ? [401, 404] : [302];
    assert.ok(refused.includes(res.status), `${method} ${path} answered ${res.status}`);
  }
  assert.deepEqual(householdRows(app.dbPath), before, "nothing stored");
});

/**
 * A paired device for user 1, minted the way `redeem` does: only the sha256 is stored. Returns
 * the cookie value and the row id.
 */
function pairDevice(dbPath: string): { token: string; id: number } {
  const token = randomBytes(32).toString("base64url");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const now = new Date().toISOString();
  const id = Number(
    db.prepare(
      `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
       VALUES (1, 'Tablet', ?, ?, ?, ?)`,
    ).run(createHash("sha256").update(token).digest("hex"), now, now, now).lastInsertRowid,
  );
  db.close();
  return { token, id };
}

const samplePath = (template: string): string =>
  template.replaceAll(":id", "7").replaceAll(":slug", "7");

test("a device is refused every route the list denies it, and no route it allows", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_SYNC_TOKEN: SYNC_TOKEN }, { offline: true });
  const { token } = pairDevice(app.dbPath);
  const cookie = `${DEVICE_COOKIE}=${token}`;

  for (const r of ROUTE_CLASSES) {
    const res = await fetch(`${app.origin}${samplePath(r.path)}`, {
      method: r.method,
      headers: { cookie, "content-type": "application/json" },
      ...(r.method === "GET" ? {} : { body: "{}" }),
      redirect: "manual",
    });
    const label = `${r.method} ${r.path} -> ${res.status}`;
    if (r.device === "deny") {
      assert.equal(res.status, 403, label);
      assert.deepEqual(await res.json(), { error: "Auf diesem Gerät nicht möglich." }, label);
    } else {
      assert.notEqual(res.status, 403, label);
      assert.notEqual(res.status, 401, label);
      await res.body?.cancel();
    }
  }

  // Not on the list at all: denied by default. A page is not a route and stays open.
  const unknown = await fetch(`${app.origin}/api/not-a-route`, { headers: { cookie } });
  assert.equal(unknown.status, 403);
  const page = await fetch(`${app.origin}/`, { headers: { cookie }, redirect: "manual" });
  assert.equal(page.status, 200, "the app shell answers a device");
  // Nor are the map tiles: the tablet draws the same map its user sees.
  const tilesFile = putTiles(app.dbPath);
  const tiles = await fetch(`${app.origin}/tiles/region.pmtiles`, { headers: { cookie, range: "bytes=0-7" } });
  assert.equal(tiles.status, 206, "the map tiles answer a device");
  assert.deepEqual(Buffer.from(await tiles.arrayBuffer()), tilesFile.subarray(0, 8));

  const me = (await (await fetch(`${app.origin}/auth/me`, { headers: { cookie } })).json()) as {
    viewer: { kind: string; deviceName: string; email: string };
  };
  assert.equal(me.viewer.kind, "device");
  assert.equal(me.viewer.deviceName, "Tablet");
  assert.equal(me.viewer.email, "", "the device is not told its user's address");

  // The bearer-token callers are untouched by the device and cross-site checks.
  const sync = await fetch(`${app.origin}/api/sync/hello`, {
    method: "POST",
    headers: { authorization: `Bearer ${SYNC_TOKEN}`, [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL) },
  });
  assert.equal(sync.status, 200);
});

test("a revoked device is signed out at its next request", async () => {
  const app = await startServer(GOOGLE);
  const { token, id } = pairDevice(app.dbPath);
  const cookie = `${DEVICE_COOKIE}=${token}`;
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie } })).status, 200);

  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("UPDATE device SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  db.close();

  const after = await fetch(`${app.origin}/api/meta`, { headers: { cookie } });
  assert.equal(after.status, 401);
  const page = await fetch(`${app.origin}/`, { headers: { cookie }, redirect: "manual" });
  assert.equal(page.status, 302, "and the app sends it to the login page");
});

test("a write with a cookie session from another site is refused; same origin and plain clients pass", async () => {
  const app = await startServer(GOOGLE);
  const session = signIn(app.dbPath);
  const { token } = pairDevice(app.dbPath);
  const host = new URL(app.origin).host;
  const post = (cookie: string, headers: Record<string, string>) =>
    fetch(`${app.origin}/api/collections/999/items`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", ...headers },
      body: JSON.stringify({ outingId: 1 }),
    });

  for (const cookie of [`${SESSION_COOKIE}=${session}`, `${DEVICE_COOKIE}=${token}`]) {
    for (const headers of [
      { origin: "https://evil.example" },
      { origin: "null" },
      { origin: `http://${host}`, "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: `http://wohin.${host}` },
    ]) {
      const res = await post(cookie, headers);
      assert.equal(res.status, 403, `${JSON.stringify(headers)}`);
      assert.deepEqual(await res.json(), { error: "Anfrage von einer fremden Seite abgelehnt." });
    }
    for (const headers of [
      { origin: `http://${host}`, "sec-fetch-site": "same-origin" },
      { origin: `https://${host}` }, // the scheme behind the proxy is not this process's
      {}, // no browser headers: curl, a script
    ]) {
      const res = await post(cookie, headers);
      assert.notEqual(res.status, 403, `${JSON.stringify(headers)}`);
      await res.body?.cancel();
    }
  }

  // A cross-site write to /auth/ is refused with no cookie at all: no forged pairing or logout.
  const forged = await fetch(`${app.origin}/auth/logout`, {
    method: "POST",
    headers: { origin: "https://evil.example" },
    redirect: "manual",
  });
  assert.equal(forged.status, 403);

  // A cross-site GET is a navigation, not a write: the Google callback arrives that way.
  const back = await fetch(`${app.origin}/auth/google/callback?error=access_denied`, {
    headers: { "sec-fetch-site": "cross-site", cookie: `${SESSION_COOKIE}=${session}` },
    redirect: "manual",
  });
  assert.equal(back.status, 302);
});

// ---- pairing a device: /koppeln and POST /auth/device/redeem --------------------------------

/** A device for user 1 with a waiting code, created at `now` (default: just now). */
function newDeviceCode(dbPath: string, now?: Date): { id: number; code: string } {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const { id, code } = createDevice(db, 1, "Wohnzimmer-Tablet", now);
  db.close();
  return { id, code };
}

const redeemAt = (origin: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${origin}/auth/device/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "manual",
  });

const cookieValue = (setCookies: string[], name: string): string | null => {
  const hit = setCookies.find((c) => c.startsWith(`${name}=`));
  return hit === undefined ? null : hit.slice(name.length + 1).split(";")[0]!;
};

test("a code pairs the tablet: device cookie set, a dead session cookie cleared, and the app opens", async () => {
  const app = await startServer(GOOGLE);
  const { code } = newDeviceCode(app.dbPath);

  // A session cookie that no longer opens anything is tidied away in the same response.
  const res = await redeemAt(app.origin, { code }, { cookie: `${SESSION_COOKIE}=not-a-live-session` });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get("cache-control"), "no-store");

  const set = res.headers.getSetCookie();
  const device = set.find((c) => c.startsWith(`${DEVICE_COOKIE}=`)) ?? "";
  assert.match(device, /; HttpOnly/);
  assert.match(device, /; Secure/);
  assert.match(device, /; SameSite=Lax/);
  assert.match(device, /; Path=\//);
  const session_ = set.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? "";
  assert.match(session_, new RegExp(`^${SESSION_COOKIE}=;`), "the session cookie is emptied");
  assert.match(session_, /Max-Age=0/, "and expired, in the same response");

  const cookie = `${DEVICE_COOKIE}=${cookieValue(set, DEVICE_COOKIE)}`;
  assert.equal((await fetch(`${app.origin}/api/outings`, { headers: { cookie } })).status, 200);
  const page = await fetch(`${app.origin}/heute`, { headers: { cookie }, redirect: "manual" });
  assert.equal(page.status, 200, "the app shell, not the login page");
  await page.body?.cancel();
});

test("a browser with somebody signed in is not paired: 409, the code kept, no failure counted", async () => {
  const app = await startServer(GOOGLE);
  const { code } = newDeviceCode(app.dbPath);
  const session = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;

  // More refusals than the failure limit allows: none of them may count as a guess.
  for (let i = 1; i <= 25; i++) {
    const res = await redeemAt(app.origin, { code }, { cookie: session });
    assert.equal(res.status, 409, `attempt ${i}`);
    assert.deepEqual(await res.json(), {
      error: "Auf diesem Gerät ist jemand angemeldet. Bitte zuerst abmelden.",
      reason: "signed-in",
    });
    const set = res.headers.getSetCookie();
    assert.equal(cookieValue(set, DEVICE_COOKIE), null, "no device cookie");
    assert.ok(set.every((c) => !/Max-Age=0/.test(c)), "and nobody is signed out");
  }
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: session } })).status, 200);

  // The code was not spent, and the limiter was not touched: signed out, it still pairs.
  assert.equal((await redeemAt(app.origin, { code })).status, 200);
});

test("a used, expired or wrong code gets the same refusal, and no cookie", async () => {
  const app = await startServer(GOOGLE);
  const used = newDeviceCode(app.dbPath);
  assert.equal((await redeemAt(app.origin, { code: used.code })).status, 200);
  // Created twenty minutes ago: the fifteen-minute code ran out five minutes ago.
  const expired = newDeviceCode(app.dbPath, new Date(Date.now() - 20 * 60_000));

  const answers: string[] = [];
  for (const code of [used.code, expired.code, "ABCDE-FGHJK", "kurz", 42]) {
    const res = await redeemAt(app.origin, { code });
    assert.equal(res.status, 400, String(code));
    assert.equal(res.headers.getSetCookie().length, 0, `no cookie for ${String(code)}`);
    answers.push(await res.text());
  }
  // No oracle: whoever is guessing cannot tell "used" from "expired" from "never existed".
  assert.equal(new Set(answers).size, 1, answers.join(" | "));
});

test("a paired tablet can be paired again, and its old cookie dies", async () => {
  const app = await startServer(GOOGLE);
  const { id, code } = newDeviceCode(app.dbPath);
  const first = await redeemAt(app.origin, { code });
  const oldCookie = `${DEVICE_COOKIE}=${cookieValue(first.headers.getSetCookie(), DEVICE_COOKIE)}`;

  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const again = newPairing(db, 1, id)!;
  db.close();

  const second = await redeemAt(app.origin, { code: again.code }, { cookie: oldCookie });
  assert.equal(second.status, 200);
  const newCookie = `${DEVICE_COOKIE}=${cookieValue(second.headers.getSetCookie(), DEVICE_COOKIE)}`;
  assert.notEqual(newCookie, oldCookie);
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: newCookie } })).status, 200);
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: oldCookie } })).status, 401);
});

test("pairing is refused over plain http, before the code is even read", async () => {
  const app = await startServer(GOOGLE);
  const { code } = newDeviceCode(app.dbPath);

  const res = await redeemAt(app.origin, { code }, { "x-forwarded-proto": "http" });
  assert.equal(res.status, 403);
  assert.equal(res.headers.getSetCookie().length, 0, "a device cookie never travels over http");
  await res.body?.cancel();

  // The code was not spent by the refused attempt: the secure address still takes it.
  assert.equal((await redeemAt(app.origin, { code }, { "x-forwarded-proto": "https" })).status, 200);
});

test("redeem takes JSON only, and a cross-site attempt is refused", async () => {
  const app = await startServer(GOOGLE);
  const { code } = newDeviceCode(app.dbPath);

  const form = await fetch(`${app.origin}/auth/device/redeem`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `code=${code}`,
  });
  assert.equal(form.status, 415);
  await form.body?.cancel();

  const forged = await redeemAt(app.origin, { code }, { origin: "https://evil.example" });
  assert.equal(forged.status, 403);
  assert.equal(forged.headers.getSetCookie().length, 0);
  await forged.body?.cancel();

  const get = await fetch(`${app.origin}/auth/device/redeem`, { redirect: "manual" });
  assert.equal(get.status, 405);
  await get.body?.cancel();

  // None of that spent the code.
  assert.equal((await redeemAt(app.origin, { code })).status, 200);
});

test("the twenty-first failed code in an hour is answered 429, and then even a good one waits", async () => {
  const app = await startServer(GOOGLE);
  const { code } = newDeviceCode(app.dbPath);

  for (let i = 1; i <= 20; i++) {
    const res = await redeemAt(app.origin, { code: "ABCDE-FGHJK" });
    assert.equal(res.status, 400, `failure ${i}`);
    await res.body?.cancel();
  }
  const limited = await redeemAt(app.origin, { code: "ABCDE-FGHJK" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0, "says when to come back");
  await limited.body?.cancel();

  // Guessing stops for the hour, right guess included: a 200 here would still be an oracle.
  const good = await redeemAt(app.origin, { code });
  assert.equal(good.status, 429);
  assert.equal(good.headers.getSetCookie().length, 0);
  await good.body?.cancel();
});

test("one guesser's failures do not switch pairing off for anybody else", async () => {
  const app = await startServer(GOOGLE);
  const { code } = newDeviceCode(app.dbPath);
  // Behind the proxy, the client is the last hop it appended; whatever came before is the caller's.
  const stranger = { "x-forwarded-for": "198.51.100.1, 203.0.113.9" };
  const family = { "x-forwarded-for": "198.51.100.1, 192.0.2.44" };

  for (let i = 1; i <= 20; i++) {
    const res = await redeemAt(app.origin, { code: "ABCDE-FGHJK" }, stranger);
    assert.equal(res.status, 400, `failure ${i}`);
    await res.body?.cancel();
  }
  const limited = await redeemAt(app.origin, { code: "ABCDE-FGHJK" }, stranger);
  assert.equal(limited.status, 429, "the guesser waits");
  await limited.body?.cancel();

  const tablet = await redeemAt(app.origin, { code }, family);
  assert.equal(tablet.status, 200, "the family's tablet still pairs");
  await tablet.body?.cancel();
});

test("successes do not count towards the pairing limit", async () => {
  const app = await startServer(GOOGLE);
  for (let i = 0; i < 25; i++) {
    const { code } = newDeviceCode(app.dbPath);
    const res = await redeemAt(app.origin, { code });
    assert.equal(res.status, 200, `pairing ${i + 1}`);
    await res.body?.cancel();
    // Ten live devices per account: revoke as we go so the account limit is not what stops us.
    const db = new DatabaseSync(app.dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE device SET revoked_at = ? WHERE revoked_at IS NULL").run(new Date().toISOString());
    db.close();
  }
});

test("/koppeln answers without a session, and leaks nothing through Referer or cache", async () => {
  const app = await startServer(GOOGLE);
  for (const path of ["/koppeln", "/js/koppeln.js"]) {
    const res = await fetch(`${app.origin}${path}`, { redirect: "manual" });
    assert.equal(res.status, 200, path);
    await res.body?.cancel();
  }
  const page = await fetch(`${app.origin}/koppeln`, { redirect: "manual" });
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("cache-control") ?? "", /no-store/);
  const html = await page.text();
  assert.match(html, /\/js\/koppeln\.js/);
  // No third-party resource: every src/href is same-origin or a data: URI.
  for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    assert.ok(url!.startsWith("/") || url!.startsWith("data:") || url!.startsWith("#"), url);
  }
});

test("taking somebody off the allowed list cuts their sessions and their devices at once", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_ALLOWED_EMAILS: "noch.da@example.org" });
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("UPDATE app_user SET email = ? WHERE id = 1").run("Noch.Da@example.org");
  db.close();
  const session = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;
  const device = `${DEVICE_COOKIE}=${pairDevice(app.dbPath).token}`;

  // On the list (compared the way sign-in compares: case and spaces do not matter): both work.
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: session } })).status, 200);
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: device } })).status, 200);

  const off = new DatabaseSync(app.dbPath);
  off.exec("PRAGMA busy_timeout = 5000");
  off.prepare("UPDATE app_user SET email = ? WHERE id = 1").run("weg@example.org");
  off.close();

  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: session } })).status, 401);
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: device } })).status, 401);
});

test("with no allowed list configured, sessions and devices are not checked against one", async () => {
  const app = await startServer(GOOGLE);
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("UPDATE app_user SET email = ? WHERE id = 1").run("irgendwer@example.org");
  db.close();
  const session = `${SESSION_COOKIE}=${signIn(app.dbPath)}`;
  const device = `${DEVICE_COOKIE}=${pairDevice(app.dbPath).token}`;
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: session } })).status, 200);
  assert.equal((await fetch(`${app.origin}/api/meta`, { headers: { cookie: device } })).status, 200);
});

test("a tablet whose device is gone is sent to /koppeln, not to the Google sign-in", async () => {
  const app = await startServer(GOOGLE);
  const { token, id } = pairDevice(app.dbPath);
  const db = new DatabaseSync(app.dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("UPDATE device SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  db.close();

  for (const value of [token, "nie-gekoppelt"]) {
    const cookie = `${DEVICE_COOKIE}=${value}`;
    const page = await fetch(`${app.origin}/heute`, { headers: { cookie }, redirect: "manual" });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get("location"), "/koppeln?grund=entfernt");
    const cleared = page.headers.getSetCookie().find((c) => c.startsWith(`${DEVICE_COOKIE}=`)) ?? "";
    assert.match(cleared, /Max-Age=0/, "the dead cookie is cleared");
    await page.body?.cancel();

    const api = await fetch(`${app.origin}/api/meta`, { headers: { cookie } });
    assert.equal(api.status, 401, "an API call is still a 401");
    await api.body?.cancel();
  }

  // No device cookie at all: the sign-in page, as before.
  const nobody = await fetch(`${app.origin}/heute`, { redirect: "manual" });
  assert.match(nobody.headers.get("location") ?? "", /^\/login/);
  await nobody.body?.cancel();
});
