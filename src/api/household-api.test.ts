import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_COOKIE } from "./auth.ts";
import { DEVICE_COOKIE, pairingFailureLimit } from "./devices.ts";
import { createHouseholdOfOne, createInvite } from "../core/household.ts";
import { householdJoin, invitePreview } from "./household-api.ts";

/**
 * `/api/household/...`: a signed-in person sees their household, invites somebody by code,
 * joins with one, leaves, removes a member, and manages the assistant's keys.
 *
 * Driven through a real server, the way `devices-api.test.ts` drives device management: only a
 * signed-in PERSON gets through, and a device, a bearer token and another site are each refused
 * at their own layer. The failure limit is driven directly with an injected clock.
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

type Instance = { origin: string; dbPath: string; output: () => string };

async function startServer(env: Record<string, string>): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-household-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", serverPath], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", WASGEHT_DB: dbPath, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.push(child);
  let seen = "";
  await new Promise<void>((resolve, reject) => {
    const fail = setTimeout(() => reject(new Error("the server did not come up in 20s")), 20_000);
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
  return { origin: `http://127.0.0.1:${port}`, dbPath, output: () => seen };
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

const PUBLIC = "https://wohin.example.de";

const GOOGLE = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: PUBLIC,
  WASGEHT_ALLOWED_EMAILS: "owner@example.com, user2@example.com, user3@example.com",
};

const READ_TOKEN = "a".repeat(20) + "b".repeat(20) + "c".repeat(20);
const ASSIST_TOKEN = "x".repeat(20) + "y".repeat(20) + "z".repeat(20);

function openDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare(
    "UPDATE app_user SET email = 'owner@example.com', display_name = 'Olga Owner' WHERE id = 1 AND email = 'haushalt@localhost'",
  ).run();
  return db;
}

const NAMES: Record<number, string> = { 2: "Bert Zwei", 3: "Carla Drei" };

/** A live session for `userId`; users 2 and 3 are created on demand, each alone. */
function signIn(dbPath: string, userId = 1): string {
  const raw = randomBytes(24).toString("base64url");
  const db = openDb(dbPath);
  if (userId !== 1) {
    db.prepare(
      `INSERT OR IGNORE INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES (?, ?, ?, ?, 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
    ).run(userId, `sub-${userId}`, `user${userId}@example.com`, NAMES[userId] ?? "Andere");
    createHouseholdOfOne(db, userId, NAMES[userId] ?? "Andere", "2026-09-02T00:00:00Z");
  }
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, '2026-09-02T00:00:00Z', '2099-01-01T00:00:00Z', '2026-09-02T00:00:00Z', NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"), userId);
  db.close();
  return raw;
}

function pairDevice(dbPath: string, userId = 1): string {
  const token = randomBytes(32).toString("base64url");
  const db = openDb(dbPath);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
     VALUES (?, 'Tablet', ?, ?, ?, ?)`,
  ).run(userId, createHash("sha256").update(token).digest("hex"), now, now, now);
  db.close();
  return token;
}

const asUser = (session: string) => ({ cookie: `${SESSION_COOKIE}=${session}` });

/** Every body any household route answered in this file, checked once at the end of each test. */
const bodies: string[] = [];

async function call(
  app: Instance,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await fetch(`${app.origin}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? null : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null, headers: res.headers };
}

/** No e-mail address and nothing shaped like a sha256 hash in anything answered. */
function assertNothingPrivate(): void {
  for (const text of bodies.splice(0)) {
    assert.ok(!/@example\.com/.test(text), `an e-mail in ${text}`);
    assert.ok(!/[0-9a-f]{64}/i.test(text), `a hash in ${text}`);
    assert.ok(!/hash|email/i.test(text), `a hash or e-mail field in ${text}`);
  }
}

type Invite = { code: string; link: string; expiresAt: string };
type View = {
  id: number;
  name: string;
  role: string;
  members: Array<{ userId: number; name: string; role: string; joinedAt: string; me: boolean }>;
  invites: Array<{ id: number; createdBy: string; createdAt: string; expiresAt: string }>;
  assistKeys: Array<{ id: number; name: string; createdBy: string; createdAt: string; lastUsedAt: string | null }>;
};

test("invite, preview, join, view, remove and leave, end to end", async () => {
  const app = await startServer(GOOGLE);
  const owner = asUser(signIn(app.dbPath, 1));
  const bert = asUser(signIn(app.dbPath, 2));
  const carla = asUser(signIn(app.dbPath, 3));

  const alone = await call(app, "GET", "/api/household", owner);
  assert.equal(alone.status, 200);
  const v0 = alone.body as View;
  assert.equal(v0.role, "owner");
  assert.deepEqual(v0.members.map((m) => [m.userId, m.name, m.role, m.me]), [[1, "Olga", "owner", true]]);
  assert.deepEqual(v0.invites, []);
  assert.deepEqual(v0.assistKeys, []);

  const made = await call(app, "POST", "/api/household/invites", owner);
  assert.equal(made.status, 201);
  const inv = made.body as Invite;
  assert.match(inv.code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  assert.equal(inv.link, `${PUBLIC}/haushalt#code=${inv.code}`, "the configured public address, in the fragment");
  assert.ok(Date.parse(inv.expiresAt) > Date.now());

  const listed = (await call(app, "GET", "/api/household", owner)).body as View;
  assert.equal(listed.invites.length, 1);
  assert.equal(listed.invites[0]!.createdBy, "Olga");
  assert.ok(!JSON.stringify(listed).includes(inv.code), "the code is never listed");

  // Preview does not consume: twice the same answer.
  for (let i = 0; i < 2; i++) {
    const p = await call(app, "POST", "/api/household/invite/preview", bert, { code: inv.code });
    assert.equal(p.status, 200);
    const preview = p.body as { householdName: string; members: string[]; inviter: string; brings: Record<string, number> };
    assert.deepEqual(preview.members, ["Olga"]);
    assert.equal(preview.inviter, "Olga");
    assert.equal((preview as { owner?: string }).owner, "Olga", "the owner names the household");
    assert.equal(typeof preview.brings.visits, "number");
  }

  for (const body of [{ code: inv.code }, { code: inv.code, confirm: "true" }, { code: inv.code, confirm: 1 }]) {
    const res = await call(app, "POST", "/api/household/join", bert, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((res.body as { reason: string }).reason, "confirm");
  }

  const joined = await call(app, "POST", "/api/household/join", bert, { code: inv.code, confirm: true });
  assert.equal(joined.status, 200);
  assert.equal((joined.body as { householdId: number }).householdId, v0.id);

  // Used: the next person with the same code is refused like an unknown one.
  const used = await call(app, "POST", "/api/household/join", carla, { code: inv.code, confirm: true });
  assert.equal(used.status, 404);
  assert.equal((used.body as { reason: string }).reason, "code");
  const usedPreview = await call(app, "POST", "/api/household/invite/preview", carla, { code: inv.code });
  assert.equal(usedPreview.status, 404);

  // Joining again from inside: already a member.
  const inv2 = (await call(app, "POST", "/api/household/invites", bert)).body as Invite;
  const again = await call(app, "POST", "/api/household/invite/preview", bert, { code: inv2.code });
  assert.equal(again.status, 409);
  assert.equal((again.body as { reason: string }).reason, "already_member");

  const together = (await call(app, "GET", "/api/household", bert)).body as View;
  assert.equal(together.role, "member");
  assert.deepEqual(together.members.map((m) => [m.name, m.me]), [["Olga", false], ["Bert", true]]);
  const inviteId = together.invites.find((i) => i.createdBy === "Bert")!.id;
  assert.equal((await call(app, "DELETE", `/api/household/invites/${inviteId}`, owner)).status, 204);
  assert.equal((await call(app, "DELETE", `/api/household/invites/${inviteId}`, owner)).status, 404, "gone");

  // Only the owner removes; a member removing the owner is 403, the owner removing themself 409.
  const notOwner = await call(app, "DELETE", "/api/household/members/1", bert);
  assert.equal(notOwner.status, 403);
  assert.equal((notOwner.body as { reason: string }).reason, "not_owner");
  const self = await call(app, "DELETE", "/api/household/members/1", owner);
  assert.equal(self.status, 409);
  assert.equal((self.body as { reason: string }).reason, "self");
  const stranger = await call(app, "DELETE", "/api/household/members/3", owner);
  assert.equal(stranger.status, 404);
  assert.equal((stranger.body as { reason: string }).reason, "not_member");
  assert.equal((await call(app, "DELETE", "/api/household/members/2", owner)).status, 204);
  assert.equal(((await call(app, "GET", "/api/household", owner)).body as View).members.length, 1);

  // Alone again: leaving is refused; Carla joins and leaves.
  const sole = await call(app, "POST", "/api/household/leave", owner);
  assert.equal(sole.status, 409);
  assert.equal((sole.body as { reason: string }).reason, "sole_member");
  const inv3 = (await call(app, "POST", "/api/household/invites", owner)).body as Invite;
  assert.equal((await call(app, "POST", "/api/household/join", carla, { code: inv3.code, confirm: true })).status, 200);
  const left = await call(app, "POST", "/api/household/leave", carla);
  assert.equal(left.status, 200);
  assert.notEqual((left.body as { householdId: number }).householdId, v0.id);

  assert.ok(![inv.code, inv2.code, inv3.code].some((c) => app.output().includes(c)), "no code in the log");
  assertNothingPrivate();
});

test("the assistant's keys: made once, listed without the key, revoked", async () => {
  const app = await startServer(GOOGLE);
  const owner = asUser(signIn(app.dbPath, 1));

  for (const name of ["", "   ", "x".repeat(41), 7]) {
    const res = await call(app, "POST", "/api/household/assist-keys", owner, { name });
    assert.equal(res.status, 400, JSON.stringify(name));
    assert.equal((res.body as { reason: string }).reason, "name");
  }
  const made = await call(app, "POST", "/api/household/assist-keys", owner, { name: "Küche" });
  assert.equal(made.status, 201);
  const { id, key } = made.body as { id: number; key: string };
  assert.ok(key.length >= 32);
  bodies.pop(); // the one answer that carries the key, on purpose

  const view = (await call(app, "GET", "/api/household", owner)).body as View;
  assert.deepEqual(view.assistKeys.map((k) => [k.id, k.name, k.createdBy]), [[id, "Küche", "Olga"]]);
  assert.ok(!JSON.stringify(view).includes(key), "the key is never listed");

  assert.equal((await call(app, "DELETE", `/api/household/assist-keys/${id}`, owner)).status, 204);
  assert.equal((await call(app, "DELETE", `/api/household/assist-keys/${id}`, owner)).status, 404);
  assert.deepEqual(((await call(app, "GET", "/api/household", owner)).body as View).assistKeys, []);
  assert.ok(!app.output().includes(key), "no key in the log");
  assertNothingPrivate();
});

const ROUTES: Array<[string, string, unknown]> = [
  ["GET", "/api/household", undefined],
  ["POST", "/api/household/invites", {}],
  ["DELETE", "/api/household/invites/1", undefined],
  ["POST", "/api/household/invite/preview", { code: "ABCDE-FGHJK" }],
  ["POST", "/api/household/join", { code: "ABCDE-FGHJK", confirm: true }],
  ["POST", "/api/household/leave", {}],
  ["DELETE", "/api/household/members/2", undefined],
  ["POST", "/api/household/assist-keys", { name: "Küche" }],
  ["DELETE", "/api/household/assist-keys/1", undefined],
];

test("a device, nobody, and the read and assist keys cannot reach the household", async () => {
  const app = await startServer({ ...GOOGLE, WASGEHT_READ_TOKEN: READ_TOKEN, WASGEHT_ASSIST_TOKEN: ASSIST_TOKEN });
  const device = { cookie: `${DEVICE_COOKIE}=${pairDevice(app.dbPath)}` };
  for (const [method, path, body] of ROUTES) {
    const label = `${method} ${path}`;
    assert.equal((await call(app, method, path, device, body)).status, 403, `device: ${label}`);
    assert.equal((await call(app, method, path, {}, body)).status, 401, `nobody: ${label}`);
    for (const token of [READ_TOKEN, ASSIST_TOKEN]) {
      const res = await call(app, method, path, { authorization: `Bearer ${token}` }, body);
      assert.equal(res.status, 401, `bearer: ${label}`);
    }
  }
  const db = openDb(app.dbPath);
  const n = (t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  assert.deepEqual([n("household_invite"), n("assist_key")], [0, 0], "nothing was made");
  db.close();
  bodies.splice(0);
});

test("a paired device follows its owner into another household, and still cannot manage it", async () => {
  const app = await startServer(GOOGLE);
  const owner = asUser(signIn(app.dbPath, 1));
  const carla = asUser(signIn(app.dbPath, 3));
  const tablet = { cookie: `${DEVICE_COOKIE}=${pairDevice(app.dbPath, 3)}` };
  type Me = { viewer: { kind: string; householdId: number }; householdMembers: number };
  const me = async (who: Record<string, string>) => (await call(app, "GET", "/auth/me", who)).body as Me;
  const lists = async (who: Record<string, string>) =>
    ((await call(app, "GET", "/api/collections", who)).body as { collections: Array<{ name: string }> })
      .collections.map((c) => c.name);

  assert.equal((await call(app, "POST", "/api/collections", owner, { name: "Herbst" })).status, 201);
  assert.equal((await me(owner)).householdMembers, 1);
  assert.equal((await me(tablet)).householdMembers, 1, "a device is told the count too");
  assert.deepEqual(await lists(tablet), []);

  const inv = (await call(app, "POST", "/api/household/invites", owner)).body as Invite;
  assert.equal((await call(app, "POST", "/api/household/join", carla, { code: inv.code, confirm: true })).status, 200);

  // The tablet's next request is in the new household: no re-pairing.
  const seen = await me(tablet);
  assert.equal(seen.viewer.kind, "device");
  assert.equal(seen.viewer.householdId, (await me(owner)).viewer.householdId);
  assert.equal(seen.householdMembers, 2);
  assert.equal((await me(owner)).householdMembers, 2);
  assert.deepEqual(await lists(tablet), ["Herbst"]);

  for (const [method, path, body] of ROUTES) {
    assert.equal((await call(app, method, path, tablet, body)).status, 403, `device: ${method} ${path}`);
  }
  // /auth/me carries the signed-in person's own address; nothing else here is checked for it.
  bodies.splice(0);
});

test("a write from another site is refused before anything happens", async () => {
  const app = await startServer(GOOGLE);
  const owner = asUser(signIn(app.dbPath, 1));
  for (const [method, path, body] of ROUTES.filter(([m]) => m !== "GET")) {
    const res = await call(app, method, path, { ...owner, origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body);
    assert.equal(res.status, 403, `${method} ${path}`);
  }
  const db = openDb(app.dbPath);
  assert.equal((db.prepare("SELECT count(*) AS n FROM household_invite").get() as { n: number }).n, 0);
  db.close();
  bodies.splice(0);
});

test("with sign-in off there is no person, so there is no household to manage", async () => {
  const app = await startServer({ WASGEHT_AUTH: "off" });
  assert.equal((await call(app, "GET", "/api/household", {})).status, 403);
  assert.equal((await call(app, "POST", "/api/household/invites", {})).status, 403);
  bodies.splice(0);
});

test("/haushalt is public and no-referrer, with no data in it", async () => {
  const app = await startServer(GOOGLE);
  const res = await fetch(`${app.origin}/haushalt`, { redirect: "manual" });
  await res.body?.cancel();
  // The page itself comes from another unit; until it exists the answer is a plain 404, never
  // the sign-in redirect and never the app shell.
  assert.ok(res.status === 200 || res.status === 404, `answered ${res.status}`);
  if (res.status === 200) {
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
});

// ---------------------------------------------------------------- the failure limit

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  const user = db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  );
  user.run(2, "a", "a@example.invalid", "Anna", "2026-09-02T00:00:00Z", "2026-09-02T00:00:00Z");
  user.run(3, "b", "b@example.invalid", "Ben", "2026-09-02T00:00:00Z", "2026-09-02T00:00:00Z");
  createHouseholdOfOne(db, 2, "Anna", "2026-09-02T00:00:00Z");
  createHouseholdOfOne(db, 3, "Ben", "2026-09-02T00:00:00Z");
  return db;
}

test("wrong codes trip the limit; a right code then waits out the window too", () => {
  const db = freshDb();
  const limit = pairingFailureLimit({ perAddress: 3, windowMs: 60_000 });
  const t0 = Date.parse("2026-09-02T10:00:00Z");
  const { code } = createInvite(db, 2, new Date(t0).toISOString());

  for (let i = 0; i < 3; i++) {
    const res = invitePreview(db, limit, "10.0.0.9", 3, { code: "AAAAA-AAAAA" }, t0 + i);
    assert.equal(res.status, 404);
  }
  const fourth = householdJoin(db, limit, "10.0.0.9", 3, { code: "AAAAA-AAAAA", confirm: true }, t0 + 3);
  assert.equal(fourth.status, 429, "the fourth failure is one too many");
  assert.ok((fourth.retryAfterSeconds ?? 0) > 0);

  for (const ask of [
    () => invitePreview(db, limit, "10.0.0.9", 3, { code }, t0 + 30_000),
    () => householdJoin(db, limit, "10.0.0.9", 3, { code, confirm: true }, t0 + 30_000),
  ]) {
    const res = ask();
    assert.equal(res.status, 429, "the right code is not even read");
    assert.ok((res.retryAfterSeconds ?? 0) > 0);
  }
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM household_invite WHERE used_at IS NULL").get() as { n: number }).n,
    1,
    "the code is still unused",
  );

  const later = householdJoin(db, limit, "10.0.0.9", 3, { code, confirm: true }, t0 + 61_000);
  assert.equal(later.status, 200, "after the window it goes through");
});

test("only a wrong code counts as a failure", () => {
  const db = freshDb();
  const limit = pairingFailureLimit({ perAddress: 2, windowMs: 60_000 });
  const t0 = Date.parse("2026-09-02T10:00:00Z");
  const { code } = createInvite(db, 3, new Date(t0).toISOString());
  // Ben previews his own household's code: already a member, five times, never limited.
  for (let i = 0; i < 5; i++) {
    const res = invitePreview(db, limit, "10.0.0.9", 3, { code }, t0 + i);
    assert.equal(res.status, 409);
  }
  // A missing confirm is not a guess either.
  for (let i = 0; i < 5; i++) {
    assert.equal(householdJoin(db, limit, "10.0.0.9", 2, { code }, t0 + i).status, 400);
  }
  assert.equal(householdJoin(db, limit, "10.0.0.9", 2, { code, confirm: true }, t0 + 10).status, 200);
});

test("a second favourites list or a list name the household already has is refused with 409, not a crash", async () => {
  const app = await startServer(GOOGLE);
  const owner = asUser(signIn(app.dbPath, 1));
  const carla = asUser(signIn(app.dbPath, 3));
  const inv = (await call(app, "POST", "/api/household/invites", owner)).body as Invite;
  assert.equal((await call(app, "POST", "/api/household/join", carla, { code: inv.code, confirm: true })).status, 200);

  assert.equal((await call(app, "POST", "/api/collections", owner, { name: "Favoriten", kind: "favourites" })).status, 201);
  const fav = await call(app, "POST", "/api/collections", carla, { name: "Meine", kind: "favourites" });
  assert.equal(fav.status, 409);
  assert.match((fav.body as { error: string }).error, /Favoriten/);

  assert.equal((await call(app, "POST", "/api/collections", owner, { name: "Herbst" })).status, 201);
  const clash = await call(app, "POST", "/api/collections", carla, { name: "herbst!" });
  assert.equal(clash.status, 409);
  assert.match((clash.body as { error: string }).error, /Liste/);
  bodies.splice(0);
});
