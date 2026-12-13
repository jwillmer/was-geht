import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_COOKIE } from "./auth.ts";
import { DEVICE_COOKIE } from "./devices.ts";

/**
 * Public mode (`WASGEHT_PUBLIC=on`), driven through a real server like `gate.test.ts`: an
 * anonymous guest reads the corpus and nothing of the owner household's, every token caller and
 * the paired device keep exactly what they had, and with public mode off nothing changes.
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

/** No upstream in tests: weather gets a plausible answer, everything else is refused. */
const FAKE_UPSTREAM = `--import=data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (!u.includes("brightsky")) throw new Error("offline in tests");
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

type Instance = { origin: string; dbPath: string };

async function startServer(env: Record<string, string>): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-anon-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", FAKE_UPSTREAM, serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      WASGEHT_DB: dbPath,
      WASGEHT_TILES_DIR: join(dir, "tiles"),
      // Whatever the developer's shell has set must not leak into what is asserted.
      WASGEHT_PUBLIC: "",
      WASGEHT_ALLOWED_EMAILS: "",
      WASGEHT_READ_TOKEN: "",
      WASGEHT_ASSIST_TOKEN: "",
      WASGEHT_OPERATOR_NAME: "",
      WASGEHT_OPERATOR_ADDRESS: "",
      WASGEHT_OPERATOR_EMAIL: "",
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

const GOOGLE = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: "http://localhost:8735",
};
const PUBLIC = { ...GOOGLE, WASGEHT_PUBLIC: "on" };

/** Long random-looking strings of the shape the token gates demand. Not credentials. */
const READ_TOKEN = "r".repeat(20) + "e".repeat(20) + "a".repeat(24);
const ASSIST_TOKEN = "s".repeat(20) + "i".repeat(20) + "t".repeat(24);
const bearer = (t: string): Record<string, string> => ({ authorization: `Bearer ${t}` });

function open(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** A live session for user 1, the owner household's own row (`is_owner = 1`). */
function signInOwner(dbPath: string): string {
  const raw = randomBytes(24).toString("base64url");
  const db = open(dbPath);
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, 1, '2026-09-02T00:00:00Z', '2099-01-01T00:00:00Z', '2026-09-02T00:00:00Z', NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"));
  db.close();
  return `${SESSION_COOKIE}=${raw}`;
}

function pairDevice(dbPath: string): string {
  const token = randomBytes(32).toString("base64url");
  const db = open(dbPath);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
     VALUES (1, 'Tablet', ?, ?, ?, ?)`,
  ).run(createHash("sha256").update(token).digest("hex"), now, now, now);
  db.close();
  return `${DEVICE_COOKIE}=${token}`;
}

/**
 * Four published places, and the owner household (user 1, household 1) has: visited 9001,
 * snoozed 9002, starred 9003, discarded 9004 privately. Its roster is the four people migration
 * 0006 seeded onto user 1.
 */
function seedOwner(dbPath: string): void {
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  );
  add.run(9001, "besucht", "Besucht", "besucht", now, now);
  add.run(9002, "verschoben", "Verschoben", "verschoben", now, now);
  add.run(9003, "favorit", "Favorit", "favorit", now, now);
  add.run(9004, "verworfen", "Verworfen", "verworfen", now, now);
  db.prepare(
    `INSERT INTO visit (user_id, household_id, outing_id, visited_on, rating, note, created_at)
     VALUES (1, 1, 9001, '2026-08-30', 5, 'Paul war begeistert', ?)`,
  ).run(now);
  db.prepare(
    `INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at)
     VALUES (1, 1, 9002, '2099-01-01T00:00:00Z', NULL, ?)`,
  ).run(now);
  const fav = Number(
    db.prepare(
      `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at)
       VALUES (1, 1, 'Favoriten', 'favoriten', 'favourites', ?)`,
    ).run(now).lastInsertRowid,
  );
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, 9003, ?)").run(fav, now);
  db.prepare(
    `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, group_id, decided_at, decided_by)
     VALUES (1, 1, 'outing_id', '9004', 'too_far', 0, 'g-test', ?, 'human')`,
  ).run(now);
  const people = (db.prepare("SELECT count(*) AS n FROM person WHERE household_id = 1").get() as { n: number }).n;
  assert.ok(people > 0, "the owner household has a roster for the guest not to see");
  db.close();
}

type Item = Record<string, unknown> & { id: number };
const PERSONAL = [
  "visited", "last_visit", "visits", "avg_rating", "favourite", "snoozed", "snoozed_until", "snoozed_by",
  "snoozed_via", "snoozed_via_name", "rating", "note",
];

test("a guest reads every published place and nothing the owner household did with them", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);

  const res = await fetch(`${app.origin}/api/outings?limit=50`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("set-cookie"), null, "a guest is handed no session");
  const items = ((await res.json()) as { items: Item[] }).items;
  // The snoozed and the privately discarded place are the owner's business: a guest sees all four.
  assert.deepEqual(items.map((o) => o.id).sort(), [9001, 9002, 9003, 9004]);
  for (const o of items) {
    for (const k of PERSONAL) {
      const v = o[k];
      assert.ok(v === undefined || v === null || v === false || v === 0 || (Array.isArray(v) && v.length === 0), `${o.id}.${k} = ${JSON.stringify(v)}`);
    }
  }
  const body = JSON.stringify(items);
  assert.doesNotMatch(body, /Paul war begeistert|2026-08-30/, "no visit note or date");

  // One place, by id and by slug.
  const one = (await (await fetch(`${app.origin}/api/outings/9001`)).json()) as Item;
  assert.equal(one.id, 9001);
  assert.doesNotMatch(JSON.stringify(one), /Paul war begeistert|2026-08-30/);
  assert.equal((await fetch(`${app.origin}/api/outings/favorit`)).status, 200);

  // The household-only filters find nothing for a guest.
  for (const f of ["favourites=1", "visited=1"]) {
    const r = (await (await fetch(`${app.origin}/api/outings?${f}`)).json()) as { items: Item[] };
    assert.deepEqual(r.items, [], f);
  }

  for (const path of ["/api/events", "/api/hosts", "/api/weather", "/api/auswahl?ids=o9001"]) {
    assert.equal((await fetch(`${app.origin}${path}`)).status, 200, path);
  }
});

test("a guest's meta has no roster, and /auth/me says public", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  const meta = (await (await fetch(`${app.origin}/api/meta`)).json()) as {
    family: { kids: unknown[]; ages: unknown[]; people: unknown[] };
    visited?: number;
  };
  assert.deepEqual(meta.family, { kids: [], ages: [], people: [] });
  const me = (await (await fetch(`${app.origin}/auth/me`)).json()) as Record<string, unknown>;
  assert.equal(me.public, true);
  assert.equal(me.viewer, null);
  assert.equal(me.householdMembers, null);
});

test("anything personal answers a guest 401 reason guest, and writes nothing", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  const before = rows(app.dbPath);
  const writes: Array<[string, string]> = [
    ["POST", "/api/visits"],
    ["POST", "/api/outings/9001/snooze"],
    ["POST", "/api/outings/9001/discard"],
    ["POST", "/api/favourites"],
    ["POST", "/api/people"],
    ["PATCH", "/api/outings/9001/facts"],
    ["POST", "/api/assist/visit"],
  ];
  for (const [method, path] of writes) {
    const res = await fetch(`${app.origin}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outingId: 9001, reason: "too_far" }),
    });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(((await res.json()) as { reason?: string }).reason, "guest", `${method} ${path}`);
  }
  for (const path of ["/api/people", "/api/collections", "/api/bookmarks", "/api/discarded", "/api/household", "/api/devices"]) {
    const res = await fetch(`${app.origin}${path}`);
    assert.equal(res.status, 401, path);
    assert.equal(((await res.json()) as { reason?: string }).reason, "guest", path);
  }
  assert.deepEqual(rows(app.dbPath), before);

  // Pages and the app shell load for a guest: it is their app now.
  const page = await fetch(`${app.origin}/heute`, { redirect: "manual" });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
});

function rows(dbPath: string): Record<string, number> {
  const db = open(dbPath);
  const out: Record<string, number> = {};
  for (const t of ["visit", "snooze", "collection", "collection_item", "exclusion", "person", "user_outing_facts"]) {
    out[t] = (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  }
  db.close();
  return out;
}

test("in public mode a wrong bearer is still 401 without the guest reason, and the tokens still work", async () => {
  const app = await startServer({ ...PUBLIC, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  seedOwner(app.dbPath);
  for (const headers of [bearer("z".repeat(64)), { authorization: "Basic Zm9vOmJhcg==" }]) {
    for (const path of ["/api/events", "/api/outings", "/api/weather", "/api/meta"]) {
      const res = await fetch(`${app.origin}${path}`, { headers });
      assert.equal(res.status, 401, `${path} with ${String(headers.authorization).slice(0, 6)}`);
      assert.equal(((await res.json()) as { reason?: string }).reason, undefined);
    }
  }
  for (const path of ["/api/events", "/api/outings", "/api/weather"]) {
    assert.equal((await fetch(`${app.origin}${path}`, { headers: bearer(READ_TOKEN) })).status, 200, path);
  }
  // The read token still reads AS THE HOUSEHOLD: its snoozed and discarded places are hidden.
  const asHousehold = (await (await fetch(`${app.origin}/api/outings`, { headers: bearer(READ_TOKEN) })).json()) as {
    items: Item[];
  };
  assert.deepEqual(asHousehold.items.map((o) => o.id).sort(), [9001, 9003]);
  // The env assist token refused for writes with sign-in on, as before.
  const w = await fetch(`${app.origin}/api/assist/visit`, {
    method: "POST",
    headers: { ...bearer(ASSIST_TOKEN), "content-type": "application/json" },
    body: JSON.stringify({ outingId: 9001 }),
  });
  assert.equal(w.status, 403);
});

test("in public mode a paired device keeps its allow-list, and a dead one goes back to pairing", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  const device = pairDevice(app.dbPath);
  assert.equal((await fetch(`${app.origin}/api/people`, { headers: { cookie: device } })).status, 200, "allowed");
  const refused = await fetch(`${app.origin}/api/discarded`, { headers: { cookie: device } });
  assert.equal(refused.status, 403, "denied to devices, as before");
  // It reads as its user, the household: the visit shows (so the field names the guest test
  // checks for absence are the real ones), and the household's favourites filter finds the star.
  const items = ((await (await fetch(`${app.origin}/api/outings?limit=50`, { headers: { cookie: device } })).json()) as {
    items: Item[];
  }).items;
  assert.equal(items.find((o) => o.id === 9001)?.last_visit, "2026-08-30");
  const favs = ((await (await fetch(`${app.origin}/api/outings?favourites=1`, { headers: { cookie: device } })).json()) as {
    items: Item[];
  }).items;
  assert.deepEqual(favs.map((o) => o.id), [9003]);
  assert.equal(items.some((o) => o.id === 9002 || o.id === 9004), false, "snoozed and discarded hidden");

  const dead = `${DEVICE_COOKIE}=${"x".repeat(43)}`;
  const page = await fetch(`${app.origin}/heute`, { headers: { cookie: dead }, redirect: "manual" });
  assert.equal(page.status, 302);
  assert.match(page.headers.get("location") ?? "", /^\/koppeln\?grund=entfernt/);
  const api = await fetch(`${app.origin}/api/outings`, { headers: { cookie: dead } });
  assert.equal(api.status, 401);
  assert.equal(((await api.json()) as { reason?: string }).reason, undefined);
});

test("with public mode off a stranger is refused exactly as before", async () => {
  const app = await startServer(GOOGLE);
  seedOwner(app.dbPath);
  for (const path of ["/api/outings", "/api/meta", "/api/events", "/media/abcdef12-480.webp"]) {
    const res = await fetch(`${app.origin}${path}`, { redirect: "manual" });
    assert.equal(res.status, 401, path);
    assert.deepEqual(await res.json(), { error: "Bitte anmelden." }, "no guest reason");
  }
  const page = await fetch(`${app.origin}/heute`, { redirect: "manual" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login?weiter=%2Fheute");
  const me = (await (await fetch(`${app.origin}/auth/me`)).json()) as Record<string, unknown>;
  assert.equal("public" in me, false);
});

const discardAs = (origin: string, cookie: string | null, id: number, reason: string) =>
  fetch(`${origin}/api/outings/${id}/discard`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie === null ? {} : { cookie }) },
    body: JSON.stringify({ reason }),
  });

function exclusionOwners(dbPath: string, id: number): Array<number | null> {
  const db = open(dbPath);
  const r = db
    .prepare("SELECT user_id FROM exclusion WHERE key_kind = 'outing_id' AND key = ? ORDER BY user_id")
    .all(String(id))
    .map((x) => (x as { user_id: number | null }).user_id);
  db.close();
  return r;
}
const status = (dbPath: string, id: number): string => {
  const db = open(dbPath);
  const s = (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;
  db.close();
  return s;
};

test("a signed-in owner's soft discard is private to the household; a hard one is corpus-wide", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  const owner = signInOwner(app.dbPath);

  assert.equal((await discardAs(app.origin, owner, 9001, "too_far")).status, 200);
  assert.deepEqual(exclusionOwners(app.dbPath, 9001), [1], "the household's own row");
  assert.equal(status(app.dbPath, 9001), "published", "everybody else still sees it");
  const guest = ((await (await fetch(`${app.origin}/api/outings?limit=50`)).json()) as { items: Item[] }).items;
  assert.ok(guest.some((o) => o.id === 9001), "a guest still sees the place");

  // Undone by the owner: the private row goes, the corpus is untouched.
  const undo = await fetch(`${app.origin}/api/outings/9001/undiscard`, { method: "POST", headers: { cookie: owner } });
  assert.equal(undo.status, 200);
  assert.deepEqual(exclusionOwners(app.dbPath, 9001), []);

  assert.equal((await discardAs(app.origin, owner, 9003, "not_an_outing")).status, 200);
  assert.deepEqual(exclusionOwners(app.dbPath, 9003), [null], "the corpus's row");
  assert.equal(status(app.dbPath, 9003), "rejected");
  const after = ((await (await fetch(`${app.origin}/api/outings?limit=50`)).json()) as { items: Item[] }).items;
  assert.ok(!after.some((o) => o.id === 9003), "gone for a guest too");
});

test("with sign-in off every discard is the corpus's, a soft one included", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  seedOwner(app.dbPath);
  assert.equal((await discardAs(app.origin, null, 9001, "too_far")).status, 200);
  assert.deepEqual(exclusionOwners(app.dbPath, 9001), [null]);
  assert.equal(status(app.dbPath, 9001), "rejected");
  const undo = await fetch(`${app.origin}/api/outings/9001/undiscard`, { method: "POST" });
  assert.equal(undo.status, 200);
  assert.deepEqual(exclusionOwners(app.dbPath, 9001), []);
  assert.equal(status(app.dbPath, 9001), "published");
});

test("the legal pages answer everybody, with the operator details filled in and escaped", async () => {
  const app = await startServer({
    ...GOOGLE,
    WASGEHT_OPERATOR_NAME: "Max <b>Muster</b> & Co",
    WASGEHT_OPERATOR_ADDRESS: "Hauptstr. 1\n72800 Eningen",
    WASGEHT_OPERATOR_EMAIL: "kontakt@example.org",
  });
  const impressum = await fetch(`${app.origin}/impressum`, { redirect: "manual" });
  assert.equal(impressum.status, 200, "public mode is off and nobody is signed in");
  const html = await impressum.text();
  assert.match(html, /<span id="op-name">Max &lt;b&gt;Muster&lt;\/b&gt; &amp; Co<\/span>/);
  assert.match(html, /<span id="op-address">Hauptstr\. 1<br>72800 Eningen<\/span>/);
  // The address: never plain, never a mailto link, a decoy the browser hides.
  const EMAIL = /<span id="op-email">(?:&#\d+;)+&#64;<span hidden>keinspam\.<\/span>(?:&#\d+;)+<\/span>/;
  assert.match(html, EMAIL);
  assert.doesNotMatch(html, /kontakt@example|mailto:/);
  const shown = html.match(EMAIL)![0]
    .replace(/<span hidden>[^<]*<\/span>/, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)));
  assert.equal(shown, "kontakt@example.org", "what a person sees and copies");
  assert.doesNotMatch(html, /nicht eingetragen/);

  const datenschutz = await (await fetch(`${app.origin}/datenschutz`)).text();
  assert.match(datenschutz, EMAIL);
  assert.equal((await fetch(`${app.origin}/daten`, { redirect: "manual" })).status, 200);
  const owner = signInOwner(app.dbPath);
  const byFile = await (await fetch(`${app.origin}/impressum.html`, { headers: { cookie: owner } })).text();
  assert.match(byFile, EMAIL, "the file name is filled too");

  // Unset leaves the placeholder.
  const bare = await startServer({ WASGEHT_AUTH: "off" });
  const plain = await (await fetch(`${bare.origin}/impressum`)).text();
  assert.match(plain, /<span id="op-name">\[Name nicht eingetragen\]<\/span>/);

  // A name and no address: the address line goes, it does not say "missing".
  const noAddress = await startServer({ WASGEHT_AUTH: "off", WASGEHT_OPERATOR_NAME: "Max Muster", WASGEHT_OPERATOR_ADDRESS: "" });
  const short = await (await fetch(`${noAddress.origin}/impressum`)).text();
  assert.doesNotMatch(short, /<span id="op-address">|Anschrift nicht eingetragen/);
  assert.match(short, /<span id="op-name">Max Muster<\/span><\/address>/);

  // The login page links them.
  const login = await (await fetch(`${app.origin}/login`)).text();
  for (const href of ["/impressum", "/datenschutz", "/daten"]) assert.ok(login.includes(`href="${href}"`), href);
});

// ---- pictures: unverified ones reach only the owner household, sign-in off and the tokens ----

/** Marks that only an unverified picture carries: its url, its rendition stem and its credit. */
const UNVERIFIED_STEM = "aaaaaaaa11";
const FREE_STEM = "bbbbbbbb22";
const SECRET = /unverified\.jpg|aaaaaaaa11|Geheim/;

/** A signed-in account in a household of its own (not the owner's), or a member of household `into`. */
function signIn(dbPath: string, id: number, into?: number): string {
  const raw = randomBytes(24).toString("base64url");
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, 'Andere Familie', 0, ?, ?)`,
  ).run(id, `sub-${id}`, `u${id}@example.org`, now, now);
  const household = into ?? Number(
    db.prepare("INSERT INTO household (name, created_at, created_by) VALUES ('Andere', ?, ?)").run(now, id).lastInsertRowid,
  );
  db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (?, ?, ?, ?)")
    .run(id, household, into === undefined ? "owner" : "member", now);
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, '2099-01-01T00:00:00Z', ?, NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"), id, now, now);
  db.close();
  return `${SESSION_COOKIE}=${raw}`;
}

const dayFromNow = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/**
 * 9001 has only an unverified picture, 9003 only a free one; a live Termin tomorrow carries an
 * unverified picture of its own. Returns the Termin's id.
 */
function seedPictures(dbPath: string): number {
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const img = db.prepare(
    `INSERT INTO image (outing_id, event_id, tier, url, local_path, licence, attribution, author, source_url, is_primary, rights, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  img.run(9001, null, "web", "https://x/unverified.jpg", UNVERIFIED_STEM, null, "Foto: Geheim", "Geheim Autor", "https://x/Geheim", "unverified", now);
  img.run(9003, null, "wikimedia", "https://x/free.jpg", FREE_STEM, "CC BY 4.0", "Frei, CC BY 4.0", "Frei", "https://commons/frei", "free", now);
  const event = Number(
    db.prepare(
      `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at, all_day,
                          lat, lon, coord_precision, drive_minutes, family_ok, first_seen_at, last_seen_at)
       VALUES ('kommone_ics', 'pic-1', 'Eningen', 'Laternenlauf', 'laternenlauf', ?, 1, 48.5, 9.2, 'municipality', 10, 1, ?, ?)`,
    ).run(`${dayFromNow(1)}T17:00:00`, now, now).lastInsertRowid,
  );
  img.run(null, event, "press", "https://x/event-unverified.jpg", null, null, "Foto: Verein Geheim", null, "https://x/Geheim-presse", "unverified", now);
  db.close();
  return event;
}

/** A list of `userId`'s household holding 9001, and a bookmark on `event`. Returns the list id. */
function seedListAndBell(dbPath: string, userId: number, event: number): number {
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const household = (db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").get(userId) as { household_id: number }).household_id;
  const list = Number(
    db.prepare(
      `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at) VALUES (?, ?, 'Ausflüge', ?, 'list', ?)`,
    ).run(userId, household, `ausfluege-${userId}`, now).lastInsertRowid,
  );
  db.prepare("INSERT INTO collection_item (collection_id, outing_id, added_at) VALUES (?, 9001, ?)").run(list, now);
  db.prepare("INSERT INTO event_bookmark (user_id, household_id, event_id, created_at) VALUES (?, ?, ?, ?)")
    .run(userId, household, event, now);
  db.close();
  return list;
}

/** Every picture read a caller can make, as raw bodies keyed by route. */
async function pictureReads(origin: string, headers: Record<string, string>, event: number, list?: number): Promise<Record<string, string>> {
  const paths = [
    "/api/outings?limit=50",
    "/api/outings/9001",
    "/api/outings/besucht",
    "/api/events?days=30",
    `/api/events/${event}`,
    `/api/auswahl?ids=o9001,e${event}`,
    ...(list === undefined ? [] : [`/api/collections/${list}/items`, "/api/bookmarks"]),
  ];
  const out: Record<string, string> = {};
  for (const path of paths) {
    const res = await fetch(`${origin}${path}`, { headers });
    assert.equal(res.status, 200, path);
    out[path] = await res.text();
  }
  return out;
}

test("an unverified picture reaches nobody, on any read: not a guest, another family, the owner household or the read token", async () => {
  const app = await startServer({ ...PUBLIC, WASGEHT_READ_TOKEN: READ_TOKEN });
  seedOwner(app.dbPath);
  const event = seedPictures(app.dbPath);
  const other = signIn(app.dbPath, 2);
  const otherList = seedListAndBell(app.dbPath, 2, event);
  const owner = signInOwner(app.dbPath);
  const ownerList = seedListAndBell(app.dbPath, 1, event);
  const member = signIn(app.dbPath, 3, 1);

  for (const [who, headers, list] of [["guest", {}, undefined], ["another family", { cookie: other }, otherList]] as const) {
    const reads = await pictureReads(app.origin, headers, event, list);
    for (const [path, body] of Object.entries(reads)) assert.doesNotMatch(body, SECRET, `${who}: ${path}`);
    // The free picture still shows, with its credit: the filter picks, it does not blank.
    const card = (JSON.parse(reads["/api/outings?limit=50"]!) as { items: Item[] }).items.find((o) => o.id === 9003)!;
    assert.equal(card.image, "https://x/free.jpg", who);
    assert.equal(card.image_local, FREE_STEM, who);
    assert.equal(card.image_author, "Frei", who);
    const detail = JSON.parse(reads["/api/outings/9001"]!) as Item & { images: unknown[] };
    assert.equal(detail.image, null, `${who}: a place with only an unverified picture has none`);
    assert.deepEqual(detail.images, [], who);
    const termin = JSON.parse(reads[`/api/events/${event}`]!) as Item & { images: unknown[] };
    assert.equal(termin.image, null, who);
    assert.equal(termin.image_attribution ?? null, null, who);
  }

  // Bookmarking answers with the card too.
  const bell = await fetch(`${app.origin}/api/events/${event}/bookmark`, { method: "POST", headers: { cookie: other } });
  assert.equal(bell.status, 201);
  assert.doesNotMatch(await bell.text(), SECRET, "the bookmark answer");

  // The owner household sees what everybody sees: the same app for every family.
  for (const [who, headers, list] of [["owner", { cookie: owner }, ownerList], ["owner household member", { cookie: member }, ownerList]] as const) {
    const reads = await pictureReads(app.origin, headers, event, list);
    for (const [path, body] of Object.entries(reads)) assert.doesNotMatch(body, SECRET, `${who}: ${path}`);
  }
  for (const path of ["/api/outings?limit=50", "/api/events?days=30"]) {
    const body = await (await fetch(`${app.origin}${path}`, { headers: bearer(READ_TOKEN) })).text();
    assert.doesNotMatch(body, SECRET, `read token: ${path}`);
  }
});

test("with sign-in off an unverified picture is not served either", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  seedOwner(app.dbPath);
  const event = seedPictures(app.dbPath);
  const reads = await pictureReads(app.origin, {}, event);
  for (const [path, body] of Object.entries(reads)) assert.doesNotMatch(body, SECRET, path);
});

/** A started server with a media directory holding one rendition of each seeded picture. */
async function withMedia(env: Record<string, string>): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), "wg-media-"));
  dirs.push(dir);
  for (const stem of [UNVERIFIED_STEM, FREE_STEM]) {
    mkdirSync(join(dir, stem.slice(0, 2)), { recursive: true });
    writeFileSync(join(dir, stem.slice(0, 2), `${stem}-480.webp`), `webp ${stem}`);
  }
  const app = await startServer({ ...env, WASGEHT_MEDIA: dir });
  seedOwner(app.dbPath);
  seedPictures(app.dbPath);
  return app;
}

const media = (origin: string, stem: string, headers: Record<string, string> = {}) =>
  fetch(`${origin}/media/${stem}-480.webp`, { headers });

test("/media/ hands everybody free renditions only, the owner household too", async () => {
  const app = await withMedia(PUBLIC);
  const other = signIn(app.dbPath, 2);
  const owner = signInOwner(app.dbPath);
  const member = signIn(app.dbPath, 3, 1);

  for (const [who, headers] of [["guest", {}], ["another family", { cookie: other }], ["owner", { cookie: owner }], ["member", { cookie: member }]] as const) {
    const free = await media(app.origin, FREE_STEM, headers);
    assert.equal(free.status, 200, who);
    assert.equal(await free.text(), `webp ${FREE_STEM}`);
    assert.match(free.headers.get("cache-control") ?? "", /^public/);
    const hidden = await media(app.origin, UNVERIFIED_STEM, headers);
    assert.equal(hidden.status, 404, `${who}: an unverified picture is not there`);
    assert.deepEqual(await hidden.json(), { error: "not stored" }, "the same answer as a file not stored");
    assert.equal((await media(app.origin, "cccccccc33", headers)).status, 404, who);
  }

  // A bearer is still refused at the gate, not served as a guest.
  assert.equal((await media(app.origin, FREE_STEM, bearer("z".repeat(64)))).status, 401);
});

test("with public mode off /media/ still refuses a stranger, and every family gets free renditions only", async () => {
  const app = await withMedia(GOOGLE);
  assert.equal((await media(app.origin, FREE_STEM)).status, 401);
  const other = signIn(app.dbPath, 2);
  assert.equal((await media(app.origin, FREE_STEM, { cookie: other })).status, 200);
  assert.equal((await media(app.origin, UNVERIFIED_STEM, { cookie: other })).status, 404);
  assert.equal((await media(app.origin, UNVERIFIED_STEM, { cookie: signInOwner(app.dbPath) })).status, 404);

  const off = await withMedia({ WASGEHT_AUTH: "off" });
  assert.equal((await media(off.origin, UNVERIFIED_STEM)).status, 404, "sign-in off serves free renditions only too");
});

// ---- guests: exclude, the read token's caps, no worth-it ------------------------------------

function seedMany(dbPath: string, n: number): void {
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  const add = db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 20, ?, ?)`,
  );
  for (let i = 0; i < n; i++) add.run(9100 + i, `ort-${i}`, `Ort ${i}`, `ort ${i}`, now, now);
  db.close();
}

test("a guest may exclude places, is held to the read token's page sizes, and gets no worth-it ranking", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  seedMany(app.dbPath, 60);
  const owner = signInOwner(app.dbPath);

  const get = async (path: string, headers: Record<string, string> = {}) =>
    (await (await fetch(`${app.origin}${path}`, { headers })).json()) as { total: number; items: Item[] };

  const all = await get("/api/outings?limit=50");
  assert.equal(all.total, 64);
  const excluded = await get("/api/outings?limit=50&exclude=9001,9002,x,-3,");
  assert.equal(excluded.total, 62, "the count agrees");
  assert.ok(!excluded.items.some((o) => o.id === 9001 || o.id === 9002));

  assert.equal((await get("/api/outings?limit=120")).items.length, 50, "a guest's page is at most 50");
  assert.equal((await get("/api/outings")).items.length, 50, "also when it does not ask");
  assert.equal((await get("/api/outings?limit=120", { cookie: owner })).items.length, 62, "a session is not held to it");

  const ranked = await get("/api/outings?order=worth_it&limit=10", { cookie: owner });
  assert.ok(ranked.items.length > 0 && ranked.items.every((o) => "reason" in o), "the owner's list is ranked");
  const guest = await get("/api/outings?order=worth_it&limit=10");
  assert.ok(guest.items.length > 0 && guest.items.every((o) => !("reason" in o)), "a guest's is the plain list");

  // Events: the 60-day window of the read token.
  const db = open(app.dbPath);
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO event (source_kind, external_id, municipality, title, title_norm, starts_at, all_day,
                        lat, lon, coord_precision, drive_minutes, family_ok, first_seen_at, last_seen_at)
     VALUES ('kommone_ics', 'far-1', 'Eningen', 'Herbstfest', 'herbstfest', ?, 1, 48.5, 9.2, 'municipality', 10, 1, ?, ?)`,
  ).run(`${dayFromNow(100)}T10:00:00`, now, now);
  db.close();
  const far = async (headers: Record<string, string> = {}) =>
    ((await (await fetch(`${app.origin}/api/events?days=365`, { headers })).json()) as { items: Array<{ title: string }> })
      .items.some((e) => e.title === "Herbstfest");
  assert.equal(await far(), false, "a guest sees 60 days at most");
  assert.equal(await far({ cookie: owner }), true, "a session sees what it asks for");
});

test("the legal pages' trailing-slash forms redirect to the clean URL, for everybody", async () => {
  const app = await startServer(GOOGLE);
  for (const page of ["/impressum", "/datenschutz", "/daten"]) {
    const res = await fetch(`${app.origin}${page}/`, { redirect: "manual" });
    assert.equal(res.status, 301, page);
    assert.equal(res.headers.get("location"), page);
  }
  const q = await fetch(`${app.origin}/impressum/?x=1`, { redirect: "manual" });
  assert.equal(q.headers.get("location"), "/impressum?x=1", "the query goes along");
  const other = await fetch(`${app.origin}/heute/`, { redirect: "manual" });
  assert.equal(other.status, 302, "nothing else is redirected that way");
  assert.match(other.headers.get("location") ?? "", /^\/login/);
});

test("in public mode a dead session cookie is cleared on a page load, and /auth/me says expired once", async () => {
  const app = await startServer(PUBLIC);
  const dead = `${SESSION_COOKIE}=${"x".repeat(32)}`;
  const page = await fetch(`${app.origin}/heute`, { headers: { cookie: dead, accept: "text/html" }, redirect: "manual" });
  assert.equal(page.status, 200, "the visitor carries on as a guest");
  const set = page.headers.getSetCookie();
  assert.ok(set.some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/.test(c)), set.join(" | "));
  const marker = set.find((c) => c.startsWith("wg_expired=1"));
  assert.ok(marker, "the marker for /auth/me");
  assert.match(marker!, /Path=\/auth\/me/);

  const me = await fetch(`${app.origin}/auth/me`, { headers: { cookie: "wg_expired=1" } });
  const body = (await me.json()) as Record<string, unknown>;
  assert.equal(body.expired, true);
  assert.equal(body.public, true);
  assert.ok(me.headers.getSetCookie().some((c) => c.startsWith("wg_expired=;") && /Max-Age=0/.test(c)), "the marker goes");
  const again = (await (await fetch(`${app.origin}/auth/me`)).json()) as Record<string, unknown>;
  assert.equal("expired" in again, false, "once");

  // An asset or API call with the dead cookie does not take the news.
  const api = await fetch(`${app.origin}/api/outings`, { headers: { cookie: dead } });
  assert.equal(api.status, 200);
  assert.deepEqual(api.headers.getSetCookie(), []);
  // A live session is never told it expired.
  const owner = signInOwner(app.dbPath);
  const live = (await (await fetch(`${app.origin}/auth/me`, { headers: { cookie: owner } })).json()) as Record<string, unknown>;
  assert.equal("expired" in live, false);
});

test("with public mode off a dead session cookie still goes to the sign-in page, untouched", async () => {
  const app = await startServer(GOOGLE);
  const dead = `${SESSION_COOKIE}=${"x".repeat(32)}`;
  const page = await fetch(`${app.origin}/heute`, { headers: { cookie: dead, accept: "text/html" }, redirect: "manual" });
  assert.equal(page.status, 302);
  assert.deepEqual(page.headers.getSetCookie(), []);
  const me = (await (await fetch(`${app.origin}/auth/me`, { headers: { cookie: dead } })).json()) as Record<string, unknown>;
  assert.equal("expired" in me, false);
});

test("the owner's 'gone' and 'junk source' discards are corpus-wide; 'unverifiable' stays private", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  const owner = signInOwner(app.dbPath);
  for (const [id, reason] of [[9001, "gone"], [9003, "junk_source"]] as const) {
    assert.equal((await discardAs(app.origin, owner, id, reason)).status, 200, reason);
    assert.deepEqual(exclusionOwners(app.dbPath, id), [null], reason);
    assert.equal(status(app.dbPath, id), "rejected", reason);
  }
  assert.equal((await discardAs(app.origin, owner, 9002, "unverifiable")).status, 200);
  assert.deepEqual(exclusionOwners(app.dbPath, 9002), [1]);
  assert.equal(status(app.dbPath, 9002), "published");

  // Still soft: the owner can undo a corpus-wide 'gone'.
  const undo = await fetch(`${app.origin}/api/outings/9001/undiscard`, { method: "POST", headers: { cookie: owner } });
  assert.equal(undo.status, 200);
  assert.equal(status(app.dbPath, 9001), "published");

  // Anybody else's 'gone' is their own.
  const other = signIn(app.dbPath, 2);
  assert.equal((await discardAs(app.origin, other, 9004, "gone")).status, 200);
  // 1 is the owner household's own soft discard `seedOwner` wrote; 2 is the new one.
  assert.deepEqual(exclusionOwners(app.dbPath, 9004), [1, 2]);
  assert.equal(status(app.dbPath, 9004), "published");
});

test("weather force=1 drives the upstream only for the owner household", async () => {
  const app = await startServer(PUBLIC);
  const owner = signInOwner(app.dbPath);
  const other = signIn(app.dbPath, 2);
  const fetchedAt = (): string[] => {
    const db = open(app.dbPath);
    const r = (db.prepare("SELECT fetched_at FROM weather_cache ORDER BY kind").all() as Array<{ fetched_at: string }>)
      .map((x) => x.fetched_at);
    db.close();
    return r;
  };
  assert.equal((await fetch(`${app.origin}/api/weather`)).status, 200);
  const first = fetchedAt();
  assert.ok(first.length > 0, "the first read fills the cache");
  await new Promise((r) => setTimeout(r, 20));
  for (const headers of [{}, { cookie: other }]) {
    assert.equal((await fetch(`${app.origin}/api/weather?force=1`, { headers })).status, 200);
    assert.deepEqual(fetchedAt(), first, "a guest or another family is served the cache");
  }
  assert.equal((await fetch(`${app.origin}/api/weather?force=1`, { headers: { cookie: owner } })).status, 200);
  assert.notDeepEqual(fetchedAt(), first, "the owner's force refetches");
});

/** A household key for `userId`'s household; a test string of the accepted shape, not a credential. */
function householdKey(dbPath: string, userId: number): string {
  const key = `k${userId}`.padEnd(48, "q");
  const db = open(dbPath);
  const household = (db.prepare("SELECT household_id FROM household_member WHERE user_id = ?").get(userId) as { household_id: number }).household_id;
  db.prepare(
    `INSERT INTO assist_key (household_id, created_by, name, key_hash, created_at) VALUES (?, ?, 'Assistent', ?, '2026-09-02T00:00:00Z')`,
  ).run(household, userId, createHash("sha256").update(key).digest("hex"));
  db.close();
  return key;
}

test("no household key sees unverified pictures, the owner household's included", async () => {
  const app = await startServer(PUBLIC);
  seedOwner(app.dbPath);
  seedPictures(app.dbPath);
  signIn(app.dbPath, 2);
  const theirs = householdKey(app.dbPath, 2);
  const owners = householdKey(app.dbPath, 1);
  for (const path of ["/api/outings?limit=50", "/api/events?days=30"]) {
    const other = await fetch(`${app.origin}${path}`, { headers: bearer(theirs) });
    assert.equal(other.status, 200, path);
    assert.doesNotMatch(await other.text(), SECRET, `another family's key: ${path}`);
    assert.doesNotMatch(await (await fetch(`${app.origin}${path}`, { headers: bearer(owners) })).text(), SECRET, `the owner's key: ${path}`);
  }
});

test("the expired marker goes on any /auth/me that sees it, and /login does not set it", async () => {
  const app = await startServer(PUBLIC);
  const dead = `${SESSION_COOKIE}=${"x".repeat(32)}`;
  const login = await fetch(`${app.origin}/login`, { headers: { cookie: dead, accept: "text/html" } });
  assert.ok(!login.headers.getSetCookie().some((c) => c.startsWith("wg_expired=1")), "the sign-in page sets no marker");
  const owner = signInOwner(app.dbPath);
  const me = await fetch(`${app.origin}/auth/me`, { headers: { cookie: `${owner}; wg_expired=1` } });
  const body = (await me.json()) as Record<string, unknown>;
  assert.equal("expired" in body, false, "signed in: not expired");
  assert.ok(me.headers.getSetCookie().some((c) => c.startsWith("wg_expired=;") && /Max-Age=0/.test(c)), "but the marker goes");
});
