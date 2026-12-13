import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { SESSION_COOKIE } from "./auth.ts";
import { DEVICE_COOKIE } from "./devices.ts";
import { MAX_PENDING_PER_USER, MAX_UPLOAD_BYTES } from "../core/submissions.ts";

/**
 * The photo upload and review routes through a real server: who may upload (a signed-in person,
 * not a guest, a tablet or a token), what each refusal answers, that review is the owner's
 * alone, and that an approved photo reaches a guest's card credited to its author. The
 * re-encode and the publish itself are `core/submissions.test.ts`'s.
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

/** No upstream in tests. */
const OFFLINE = `--import=data:text/javascript,${encodeURIComponent(
  `globalThis.fetch = async () => { throw new Error("offline in tests"); };`,
)}`;

type Instance = { origin: string; dbPath: string; submissions: string; media: string; log: () => string };

async function startServer(env: Record<string, string>): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "wg-photos-"));
  dirs.push(dir);
  const dbPath = join(dir, "was-geht.db");
  const submissions = join(dir, "submissions");
  const media = join(dir, "media");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", OFFLINE, serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      WASGEHT_DB: dbPath,
      WASGEHT_SUBMISSIONS: submissions,
      WASGEHT_PHOTO_UPLOADS: "on",
      WASGEHT_MEDIA: media,
      WASGEHT_TILES_DIR: join(dir, "tiles"),
      WASGEHT_DUMP_DIR: join(dir, "dumps"),
      WASGEHT_DUMPS: "",
      WASGEHT_PUBLIC: "",
      WASGEHT_ALLOWED_EMAILS: "",
      WASGEHT_READ_TOKEN: "",
      WASGEHT_ASSIST_TOKEN: "",
      ...env,
    },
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
  return { origin: `http://127.0.0.1:${port}`, dbPath, submissions, media, log: () => seen };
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

const PUBLIC = {
  WASGEHT_AUTH: "google",
  GOOGLE_CLIENT_ID: "1234.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "not-a-real-secret",
  APP_ORIGIN: "http://localhost:8735",
  WASGEHT_PUBLIC: "on",
};
/** A string of the shape the token gates demand. Not a credential. */
const READ_TOKEN = "r".repeat(20) + "e".repeat(20) + "a".repeat(24);

function open(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function sessionFor(db: DatabaseSync, userId: number): string {
  const raw = randomBytes(24).toString("base64url");
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, '2099-01-01T00:00:00Z', ?, NULL)`,
  ).run(createHash("sha256").update(raw).digest("hex"), userId, now, now);
  return `${SESSION_COOKIE}=${raw}`;
}

type Who = { owner: string; member: string; other: string; device: string };

/**
 * Two published places; account 4, a Google account (`is_owner = 0`, as every Google account
 * is) that is a member of the owner household, the one the `local:household` row belongs to;
 * accounts 2 and 3, each in a household of their own; and a tablet paired to account 2.
 */
function seed(dbPath: string): Who {
  const db = open(dbPath);
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (9001, 'eins', 'Eins', 'eins', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (9002, 'zwei', 'Zwei', 'zwei', 48.6, 9.3, 'u0v9xyz', 'published', 'anchor', 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (4, 'sub-4', 'u4@example.org', 'Konto 4', 0, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO household_member (user_id, household_id, role, joined_at)
     SELECT 4, household_id, 'member', ? FROM household_member WHERE user_id = 1`,
  ).run(now);
  for (const id of [2, 3]) {
    db.prepare(
      `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).run(id, `sub-${id}`, `u${id}@example.org`, `Konto ${id}`, now, now);
    const household = Number(
      db.prepare("INSERT INTO household (name, created_at, created_by) VALUES (?, ?, ?)").run(`H${id}`, now, id)
        .lastInsertRowid,
    );
    db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
      .run(id, household, now);
  }
  const token = randomBytes(32).toString("base64url");
  db.prepare(
    `INSERT INTO device (user_id, name, token_hash, created_at, paired_at, last_seen_at)
     VALUES (2, 'Tablet', ?, ?, ?, ?)`,
  ).run(createHash("sha256").update(token).digest("hex"), now, now, now);
  const who = {
    owner: sessionFor(db, 4),
    member: sessionFor(db, 2),
    other: sessionFor(db, 3),
    device: `${DEVICE_COOKIE}=${token}`,
  };
  db.close();
  return who;
}

let jpeg: Buffer;
let png: Buffer;
let inst: Instance;
let who: Who;

before(async () => {
  const img = sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 30, g: 120, b: 60 } } });
  jpeg = await img.clone().jpeg().toBuffer();
  png = await img.clone().png().toBuffer();
  inst = await startServer({ ...PUBLIC, WASGEHT_READ_TOKEN: READ_TOKEN });
  who = seed(inst.dbPath);
});

const GOOD = "licence=CC-BY-SA-4.0&author=Anna%20M.&own=1&people=1";

function upload(
  headers: Record<string, string>,
  opts: { query?: string; body?: Buffer; type?: string; outing?: number } = {},
): Promise<Response> {
  return fetch(`${inst.origin}/api/outings/${opts.outing ?? 9001}/photos?${opts.query ?? GOOD}`, {
    method: "POST",
    headers: { "content-type": opts.type ?? "image/jpeg", ...headers },
    body: opts.body ?? jpeg,
  });
}

const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  fetch(`${inst.origin}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

async function created(headers: Record<string, string>): Promise<number> {
  const res = await upload(headers);
  const body = (await res.json()) as { id: number; status: string };
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.status, "pending");
  return body.id;
}

test("a guest is told to sign in, a tablet and a token are refused", async () => {
  const guest = await upload({});
  assert.equal(guest.status, 401);
  assert.equal(((await guest.json()) as { reason: string }).reason, "guest");

  assert.equal((await upload({ cookie: who.device })).status, 403);
  assert.equal((await call("GET", "/api/photos/mine", { cookie: who.device })).status, 403);

  // Neither token opens these routes; refused as any bearer is, never as a guest.
  const token = await upload({ authorization: `Bearer ${READ_TOKEN}` });
  assert.ok(token.status === 401 || token.status === 403, String(token.status));
  assert.notEqual(((await token.json()) as { reason?: string }).reason, "guest");
});

test("a signed-in person who is not the owner uploads, and it waits for review", async () => {
  const id = await created({ cookie: who.member });
  const mine = (await (await call("GET", "/api/photos/mine", { cookie: who.member })).json()) as any[];
  const row = mine.find((m) => m.id === id);
  // The contract's snake_case, not the core's camelCase.
  assert.deepEqual(Object.keys(row).sort(), ["created_at", "id", "outing_id", "outing_name", "reject_reason", "status"]);
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    { outing_id: row.outing_id, outing_name: row.outing_name, status: row.status, reject_reason: row.reject_reason },
    { outing_id: 9001, outing_name: "Eins", status: "pending", reject_reason: null },
  );
  // Nothing of it is shown yet, and nothing landed in the served media dir.
  const card = (await (await call("GET", "/api/outings/eins", {})).json()) as { images: unknown[] };
  assert.equal(card.images.length, 0);
  assert.equal(existsSync(inst.media) ? readdirSync(inst.media).length : 0, 0);  // The admins are told; without push keys that notice lands in the log instead.
  for (let i = 0; i < 50 && !/Neues Foto wartet auf Prüfung: Eins/.test(inst.log()); i++) await new Promise((r) => setTimeout(r, 20));
  assert.match(inst.log(), /attention \(push not configured\): Neues Foto wartet auf Prüfung: Eins/);
});

test("each refusal answers its reason", async () => {
  const reason = async (res: Response) => [res.status, ((await res.json()) as { reason: string }).reason];
  const h = { cookie: who.other };
  assert.deepEqual(await reason(await upload(h, { query: "licence=CC-BY-SA-4.0&author=A&own=1" })), [400, "consent"]);
  assert.deepEqual(await reason(await upload(h, { query: "licence=MIT&author=A&own=1&people=1" })), [400, "licence"]);
  assert.deepEqual(await reason(await upload(h, { query: "licence=CC0-1.0&own=1&people=1" })), [400, "author"]);
  assert.deepEqual(await reason(await upload(h, { type: "image/gif" })), [400, "type"]);
  assert.deepEqual(await reason(await upload(h, { type: "text/plain" })), [400, "type"]);
  assert.deepEqual(await reason(await upload(h, { body: Buffer.from("not a picture at all") })), [400, "type"]);
  assert.deepEqual(await reason(await upload(h, { outing: 4242 })), [404, "not_found"]);
  const big = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0);
  jpeg.copy(big);
  assert.deepEqual(await reason(await upload(h, { body: big })), [413, "too_large"]);
  // PNG passes, under its own type.
  const ok = await upload(h, { body: png, type: "image/png" });
  assert.equal(ok.status, 201);
});

test("the pending cap answers 429", async () => {
  const db = open(inst.dbPath);
  const waiting = (db.prepare("SELECT count(*) AS n FROM photo_submission WHERE user_id = 3 AND status = 'pending'")
    .get() as { n: number }).n;
  const add = db.prepare(
    `INSERT INTO photo_submission (user_id, outing_id, status, licence, author_name, consent_own, consent_people,
                                   file_stem, width, height, bytes, created_at)
     VALUES (3, 9001, 'pending', 'CC0 1.0', 'A', 1, 1, ?, 1, 1, 1, '2026-09-02T00:00:00Z')`,
  );
  for (let i = waiting; i < MAX_PENDING_PER_USER; i++) add.run(`filler${i}`);
  db.close();
  const res = await upload({ cookie: who.other });
  assert.equal(res.status, 429);
  assert.equal(((await res.json()) as { reason: string }).reason, "too_many");
});

test("review is the owner's: the queue, the private preview, approve and reject", async () => {
  const id = await created({ cookie: who.member });

  for (const h of [{ cookie: who.member }, { cookie: who.other }]) {
    assert.equal((await call("GET", "/api/photos/pending", h)).status, 403);
    assert.equal((await call("GET", `/api/photos/${id}/preview`, h)).status, 403);
    assert.equal((await call("POST", `/api/photos/${id}/approve`, h)).status, 403);
    assert.equal((await call("POST", `/api/photos/${id}/reject`, h, {})).status, 403);
  }

  const pending = (await (await call("GET", "/api/photos/pending", { cookie: who.owner })).json()) as any[];
  const row = pending.find((p) => p.id === id);
  assert.deepEqual(Object.keys(row).sort(), [
    "author_name", "bytes", "created_at", "height", "id", "licence", "outing_id", "outing_name", "uploader_email", "width",
  ]);
  assert.equal(row.author_name, "Anna M.");
  assert.equal(row.licence, "CC BY-SA 4.0");
  assert.equal(row.uploader_email, "u2@example.org");

  const preview = await call("GET", `/api/photos/${id}/preview`, { cookie: who.owner });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "image/jpeg");
  assert.equal(preview.headers.get("cache-control"), "no-store");
  const bytes = Buffer.from(await preview.arrayBuffer());
  assert.equal((await sharp(bytes).metadata()).format, "jpeg");

  const approved = await call("POST", `/api/photos/${id}/approve`, { cookie: who.owner });
  assert.equal(approved.status, 200);
  assert.ok(((await approved.json()) as { image_id: number }).image_id < 0);

  // A guest now sees it, as a free community photo credited to its author.
  const card = (await (await call("GET", "/api/outings/eins", {})).json()) as { images: any[] };
  const photo = card.images.find((i) => i.tier === "community");
  assert.ok(photo, JSON.stringify(card.images));
  assert.equal(photo.author, "Anna M.");
  assert.equal(photo.rights, "free");
  const media = await fetch(`${inst.origin}${photo.url}`);
  assert.equal(media.status, 200);

  // Decided once: no second verdict, and the preview is gone with the private file.
  assert.equal((await call("POST", `/api/photos/${id}/approve`, { cookie: who.owner })).status, 409);
  assert.equal((await call("GET", `/api/photos/${id}/preview`, { cookie: who.owner })).status, 409);

  const second = await created({ cookie: who.member });
  const filesBefore = readdirSync(inst.submissions).length;
  const rejected = await call("POST", `/api/photos/${second}/reject`, { cookie: who.owner }, { reason: "unscharf" });
  assert.equal(rejected.status, 204);
  const mine = (await (await call("GET", "/api/photos/mine", { cookie: who.member })).json()) as any[];
  assert.deepEqual(
    mine.filter((m) => m.id === second).map((m) => [m.status, m.reject_reason]),
    [["rejected", "unscharf"]],
  );
  const after = (await (await call("GET", "/api/photos/pending", { cookie: who.owner })).json()) as any[];
  assert.ok(!after.some((p) => p.id === second || p.id === id));
  // The private file goes with the verdict.
  assert.equal(readdirSync(inst.submissions).length, filesBefore - 1);
});

test("/auth/me says who reviews: a person in the owner household, nobody else", async () => {
  const me = async (cookie: string) =>
    ((await (await call("GET", "/auth/me", { cookie })).json()) as { reviewer?: boolean }).reviewer;
  assert.equal(await me(who.owner), true);
  assert.equal(await me(who.member), false);
  assert.equal(await me(who.device), false);
  assert.equal(await me(""), false, "a guest");
});

// Not a photo route, but the same rule (`curatorFor`): with sign-in on, a hard-reason discard
// by a person in the owner household retires the place for everybody; anybody else's is private.
test("a hard discard by the owner household is corpus-wide, by another household private", async () => {
  const status = () => {
    const db = open(inst.dbPath);
    const row = db.prepare("SELECT status FROM outing WHERE id = 9002").get() as { status: string };
    db.close();
    return row.status;
  };
  const other = await call("POST", "/api/outings/9002/discard", { cookie: who.other }, { reason: "not_an_outing" });
  assert.equal(other.status, 200);
  assert.equal(status(), "published");
  const owner = await call("POST", "/api/outings/9002/discard", { cookie: who.owner }, { reason: "not_an_outing" });
  assert.equal(owner.status, 200);
  assert.equal(status(), "rejected");
});

test("an uploader withdraws their own pending photo, and only that", async () => {
  const id = await created({ cookie: who.member });
  assert.equal((await call("DELETE", `/api/photos/${id}`, { cookie: who.other })).status, 403);
  assert.equal((await call("DELETE", `/api/photos/${id}`, { cookie: who.member })).status, 204);
  assert.equal((await call("DELETE", `/api/photos/${id}`, { cookie: who.member })).status, 404);
  const mine = (await (await call("GET", "/api/photos/mine", { cookie: who.member })).json()) as any[];
  assert.ok(!mine.some((m) => m.id === id));

  // A decided one is not withdrawn.
  const decided = await created({ cookie: who.member });
  assert.equal((await call("POST", `/api/photos/${decided}/reject`, { cookie: who.owner }, {})).status, 204);
  assert.equal((await call("DELETE", `/api/photos/${decided}`, { cookie: who.member })).status, 409);
});

test("one upload at a time per account: a second while the first is still arriving is told to wait", async () => {
  const url = new URL(`${inst.origin}/api/outings/9001/photos?${GOOD}`);
  const first = httpRequest(url, {
    agent: false, // a connection of its own, never a pooled one an earlier test left behind
    method: "POST",
    headers: { "content-type": "image/jpeg", "content-length": String(jpeg.length), cookie: who.member },
  });
  const answered = new Promise<number>((resolve, reject) => {
    first.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    first.on("error", reject);
  });
  // Part of the body, then wait until the server holds the slot. The probe has the wrong type,
  // so while the slot is free it is refused (400) without taking it.
  first.write(jpeg.subarray(0, 10));
  let busy: Response | undefined;
  for (let i = 0; i < 400; i++) {
    busy = await upload({ cookie: who.member }, { type: "text/plain" });
    if (busy.status !== 400) break;
    await busy.arrayBuffer();
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(busy?.status, 429);
  assert.equal(((await busy!.json()) as { reason: string }).reason, "busy");
  assert.equal((await upload({ cookie: who.member })).status, 429, "a real upload is held too");
  // Somebody else is not held up by it.
  assert.equal((await upload({ cookie: who.owner })).status, 201);

  first.end(jpeg.subarray(10));
  assert.equal(await answered, 201);
  // And the slot is free again afterwards.
  assert.equal((await upload({ cookie: who.member })).status, 201);
});

test("a write from another site is refused, the wrong method answers 405", async () => {
  const res = await upload({ cookie: who.member, origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  assert.equal(res.status, 403);
  assert.equal((await call("GET", "/api/outings/9001/photos", { cookie: who.member })).status, 405);
  assert.equal((await call("POST", "/api/photos/mine", { cookie: who.member }, {})).status, 405);
});

test("with sign-in off the household uploads and reviews", async () => {
  const off = await startServer({ WASGEHT_AUTH: "off" });
  seed(off.dbPath);
  const res = await fetch(`${off.origin}/api/outings/9001/photos?${GOOD}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg" },
    body: jpeg,
  });
  assert.equal(res.status, 201);
  const { id } = (await res.json()) as { id: number };
  const pending = (await (await fetch(`${off.origin}/api/photos/pending`)).json()) as any[];
  assert.ok(pending.some((p) => p.id === id));
  // With sign-in off /auth/me is what it was: no `reviewer` key.
  const me = (await (await fetch(`${off.origin}/auth/me`)).json()) as Record<string, unknown>;
  assert.ok(!("reviewer" in me), JSON.stringify(me));
  // Even without a cookie to look at, a cross-site upload is refused.
  const forged = await fetch(`${off.origin}/api/outings/9001/photos?${GOOD}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg", origin: "https://evil.example" },
    body: jpeg,
  });
  assert.equal(forged.status, 403);
});

test("with WASGEHT_ADMIN_EMAILS unset and sign-in on, the boot log says nobody can review", () => {
  assert.match(inst.log(), /WASGEHT_ADMIN_EMAILS is not set: no Google account can review uploaded photos/);
});

test("WASGEHT_ADMIN_EMAILS: a listed account's household reviews and curates, and sees no unverified picture", async () => {
  // Mixed case and stray spaces in the variable; the account's address is stored lowercased.
  const listed = await startServer({ ...PUBLIC, WASGEHT_ADMIN_EMAILS: " U5@Example.ORG ,  someone@else.example" });
  assert.doesNotMatch(listed.log(), /WASGEHT_ADMIN_EMAILS is not set/);
  const db = open(listed.dbPath);
  const now = "2026-09-02T00:00:00Z";
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
     VALUES (9001, 'eins', 'Eins', 'eins', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO image (id, outing_id, tier, url, licence, rights, created_at)
     VALUES (500, 9001, 'web', 'https://example.org/unverified.jpg', NULL, 'unverified', ?)`,
  ).run(now);
  const household = (name: string, creator: number) =>
    Number(db.prepare("INSERT INTO household (name, created_at, created_by) VALUES (?, ?, ?)").run(name, now, creator).lastInsertRowid);
  for (const [id, email] of [[5, "u5@example.org"], [6, "u6@example.org"], [7, "u7@example.org"]] as const) {
    db.prepare(
      `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).run(id, `sub-${id}`, email, `Konto ${id}`, now, now);
  }
  const owners = household("Betreiber", 5);
  const strangers = household("Fremde", 7);
  const join = db.prepare("INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (?, ?, ?, ?)");
  join.run(5, owners, "owner", now);
  join.run(6, owners, "member", now); // not listed: in the household of somebody who is
  join.run(7, strangers, "owner", now);
  const cookie = { listed: sessionFor(db, 5), coMember: sessionFor(db, 6), stranger: sessionFor(db, 7) };
  db.close();

  const get = (path: string, c: string) => fetch(`${listed.origin}${path}`, { headers: { cookie: c } });
  for (const [who, c, expected] of [
    ["the listed account", cookie.listed, true],
    ["its co-member", cookie.coMember, true],
    ["an unlisted household", cookie.stranger, false],
  ] as const) {
    const me = (await (await get("/auth/me", c)).json()) as { reviewer: boolean };
    assert.equal(me.reviewer, expected, `${who}: reviewer`);
    assert.equal((await get("/api/photos/pending", c)).status, expected ? 200 : 403, `${who}: review queue`);
    const card = (await (await get("/api/outings/eins", c)).json()) as { images: Array<{ rights: string }> };
    assert.equal(card.images.some((i) => i.rights === "unverified"), false, `${who}: unverified picture`);
  }
});

test("with WASGEHT_PHOTO_UPLOADS unset every photo route answers 404 and /auth/me says so", async () => {
  const off = await startServer({ WASGEHT_AUTH: "off", WASGEHT_PHOTO_UPLOADS: "" });
  for (const [method, path] of [["POST", "/api/outings/9001/photos"], ["GET", "/api/photos/mine"], ["GET", "/api/photos/pending"]] as const) {
    const res = await fetch(`${off.origin}${path}`, { method, headers: { origin: off.origin } });
    assert.equal(res.status, 404, path);
    assert.equal(((await res.json()) as { reason: string }).reason, "uploads_off", path);
  }
  const me = (await (await fetch(`${off.origin}/auth/me`)).json()) as { photoUploads: boolean };
  assert.equal(me.photoUploads, false);
  assert.match(off.log(), /photo uploads: off/);
});
