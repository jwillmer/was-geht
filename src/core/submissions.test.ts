import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import sharp from "sharp";
import { WIDTHS } from "../pipeline/stages/photos-store.ts";
import {
  approve,
  createSubmission,
  listPending,
  MAX_PENDING_PER_USER,
  MAX_UPLOAD_BYTES,
  previewPath,
  privatePath,
  reject,
  sniffUpload,
  sourceUrlFor,
  SubmissionRefused,
  withdraw,
  type NewSubmission,
  type SubmissionDirs,
} from "./submissions.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const NOW = "2026-12-11T00:00:00Z";
const OWNER = 1; // the sentinel row 0023 creates, the only `is_owner`

function migrated(upTo = Infinity): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    if (Number(f.slice(0, 4)) > upTo) break;
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let root = "";
let dirs: SubmissionDirs;
let db: DatabaseSync;
let user = 0;
let jpeg: Buffer;

const addUser = (sub: string): number => Number(db.prepare(
  `INSERT INTO app_user (google_sub, email, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)`,
).run(sub, `${sub}@example.org`, "Test", NOW, NOW).lastInsertRowid);

const addOuting = (id: number, status = "published"): void => {
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.5, 9.2, 'u0v9abc', ?, 'anchor', ?, ?)`,
  ).run(id, `slug-${id}`, `Ort ${id}`, `ort ${id}`, status, NOW, NOW);
};

const upload = (over: Partial<NewSubmission> = {}): NewSubmission => ({
  userId: user,
  outingId: 1,
  bytes: jpeg,
  licence: "CC BY-SA 4.0",
  authorName: "  Anna   Muster ",
  consentOwn: true,
  consentPeople: true,
  ...over,
});

const refusedWith = (reason: string) => (err: unknown): boolean => {
  assert.ok(err instanceof SubmissionRefused, String(err));
  assert.equal(err.reason, reason);
  return true;
};

async function filesUnder(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => relative(dir, join(e.parentPath, e.name)));
  } catch {
    return [];
  }
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wasgeht-submissions-"));
  // A camera JPEG as a phone would send it: maker, and the GPS position of the family's day.
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 30, b: 30 } } })
    .jpeg()
    .withExif({
      IFD0: { Make: "TestCam" },
      IFD3: { GPSLatitudeRef: "N", GPSLatitude: "48/1 29/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "9/1 12/1 0/1" },
    })
    .toBuffer();
  const exif = (await sharp(jpeg).metadata()).exif;
  assert.ok(exif?.includes("TestCam"), "the fixture must carry EXIF, or the strip test proves nothing");
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

let n = 0;
beforeEach(() => {
  n += 1;
  dirs = { submissions: join(root, `t${n}`, "submissions"), media: join(root, `t${n}`, "media") };
  db = migrated();
  user = addUser(`g-${n}`);
  addOuting(1);
});

// ---- the migration ------------------------------------------------------------------------

const schemaOf = (d: DatabaseSync) =>
  (d.prepare(
    `SELECT type, name, sql FROM sqlite_master
      WHERE tbl_name = 'image' AND type IN ('index','trigger') ORDER BY type, name`,
  ).all() as Array<{ type: string; name: string; sql: string | null }>).map((r) => ({ ...r }));

test("0032 keeps every index and both 0025 triggers on image, byte for byte", () => {
  const beforeIt = schemaOf(migrated(31));
  const afterIt = schemaOf(migrated());
  assert.ok(beforeIt.some((r) => r.type === "trigger"), "0025's triggers exist before 0032");
  assert.deepEqual(afterIt, beforeIt);

  const tableSql = (d: DatabaseSync) =>
    (d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'image'").get() as { sql: string }).sql;
  // The only difference in the table itself is the extra tier in the CHECK.
  assert.equal(
    tableSql(migrated()).replace(/\s+/g, " "),
    tableSql(migrated(31)).replace(/\s+/g, " ").replace("'generated'))", "'generated','community'))"),
  );
});

test("a 'community' image inserts, and an unknown tier still fails the CHECK", () => {
  const ins = db.prepare(
    "INSERT INTO image (outing_id, tier, url, rights, created_at) VALUES (1, ?, 'u', 'free', ?)",
  );
  ins.run("community", NOW);
  assert.throws(() => ins.run("community-ish", NOW), /CHECK constraint failed/);
});

test("0032 carries existing image rows over unchanged", () => {
  const d = migrated(31);
  d.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, created_at, updated_at)
     VALUES (1, 's', 'n', 'n', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', ?, ?)`,
  ).run(NOW, NOW);
  d.prepare("INSERT INTO image (outing_id, tier, url, rights, created_at) VALUES (1, 'press', 'u', 'unverified', ?)").run(NOW);
  const rows = () => d.prepare("SELECT * FROM image").all().map((r) => ({ ...r }));
  const was = rows();
  d.exec(readFileSync(join(migrationsDir, "0032_photo_submissions.sql"), "utf8"));
  assert.deepEqual(rows(), was);
});

// ---- createSubmission ---------------------------------------------------------------------

test("both consents are required", async () => {
  await assert.rejects(createSubmission(db, upload({ consentOwn: false }), dirs), refusedWith("consent"));
  await assert.rejects(createSubmission(db, upload({ consentPeople: false }), dirs), refusedWith("consent"));
  assert.equal(listPending(db).length, 0);
});

test("only the offered licences are accepted", async () => {
  await assert.rejects(createSubmission(db, upload({ licence: "All rights reserved" }), dirs), refusedWith("licence"));
  for (const licence of ["CC BY 4.0", "CC0 1.0"]) {
    assert.equal((await createSubmission(db, upload({ licence }), dirs)).licence, licence);
  }
});

test("the author name is trimmed and 1–60 characters", async () => {
  await assert.rejects(createSubmission(db, upload({ authorName: "   " }), dirs), refusedWith("author"));
  await assert.rejects(createSubmission(db, upload({ authorName: "x".repeat(61) }), dirs), refusedWith("author"));
  assert.equal((await createSubmission(db, upload(), dirs)).authorName, "Anna Muster");
});

test("the outing must exist and be published", async () => {
  addOuting(2, "candidate");
  await assert.rejects(createSubmission(db, upload({ outingId: 2 }), dirs), refusedWith("outing"));
  await assert.rejects(createSubmission(db, upload({ outingId: 999 }), dirs), refusedWith("outing"));
});

test("the file type is decided by its first bytes, not its name", async () => {
  const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(32)]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  for (const bytes of [gif, svg, Buffer.alloc(4)]) {
    await assert.rejects(createSubmission(db, upload({ bytes }), dirs), refusedWith("not_an_image"));
  }
  assert.equal(sniffUpload(jpeg), "jpeg");
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(16)]);
  assert.equal(sniffUpload(heic), "heic");
  // A JPEG header on garbage passes the sniff and is refused by the decoder instead.
  const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
  await assert.rejects(createSubmission(db, upload({ bytes: fake }), dirs), refusedWith("unreadable"));
  assert.deepEqual(await filesUnder(dirs.submissions), []);
});

test("an upload over the size cap is refused before it is decoded", async () => {
  const big = Buffer.concat([jpeg, Buffer.alloc(MAX_UPLOAD_BYTES)]);
  await assert.rejects(createSubmission(db, upload({ bytes: big }), dirs), refusedWith("too_large"));
});

test("at most MAX_PENDING_PER_USER uploads wait per user", async () => {
  for (let i = 0; i < MAX_PENDING_PER_USER; i++) await createSubmission(db, upload(), dirs);
  await assert.rejects(createSubmission(db, upload(), dirs), refusedWith("pending_cap"));
  // Another user is not affected, and a verdict frees a slot.
  const other = addUser("g-other");
  await createSubmission(db, upload({ userId: other }), dirs);
  await reject(db, listPending(db)[0]!.id, OWNER, "unscharf", true, dirs);
  await createSubmission(db, upload(), dirs);
});

test("the private copy has no EXIF and no GPS, and lives outside the media dir", async () => {
  const sub = await createSubmission(db, upload(), dirs);
  assert.equal(sub.status, "pending");
  assert.equal(sub.width, 64);
  const file = privatePath(dirs, sub.fileStem!);
  const meta = await sharp(readFileSync(file)).metadata();
  assert.equal(meta.exif, undefined, "EXIF must be gone");
  assert.equal(meta.xmp, undefined);
  assert.ok(!readFileSync(file).includes("TestCam"));
  assert.deepEqual(await filesUnder(dirs.media), [], "nothing is served before approval");
  assert.ok(relative(dirs.media, file).startsWith(".."), "private file is not under the media dir");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM image").get() as { n: number }).n,
    0,
    "a pending upload is not an image row",
  );
});

// ---- review -------------------------------------------------------------------------------

test("approve renders renditions, inserts a credited community image and removes the private file", async () => {
  const sub = await createSubmission(db, upload({ licence: "CC BY 4.0" }), dirs);
  const privateFile = privatePath(dirs, sub.fileStem!);
  assert.equal(previewPath(db, sub.id, true, dirs), privateFile);

  const imageId = await approve(db, sub.id, OWNER, true, dirs);
  assert.ok(imageId < 0, "community ids sit below zero, out of the laptop's and the events' ranges");

  const img = { ...db.prepare("SELECT * FROM image WHERE id = ?").get(imageId) };
  const stem = img["local_path"] as string;
  assert.match(stem, /^[0-9a-f]{20}$/);
  assert.deepEqual(
    { ...img, created_at: "" },
    {
      id: imageId, outing_id: 1, event_id: null, host_key: null, tier: "community",
      url: `/media/${stem}-1080.webp`, local_path: stem, width: 64, height: 48,
      licence: "CC BY 4.0", attribution: "© Anna Muster", author: "Anna Muster",
      source_url: `was-geht:submission/${sub.id}`, distance_m: null, is_primary: 0, rights: "free",
      created_at: "",
    },
  );
  assert.deepEqual(
    (await filesUnder(dirs.media)).sort(),
    WIDTHS.map((w) => join(stem.slice(0, 2), `${stem}-${w}.webp`)).sort(),
  );
  for (const w of WIDTHS) {
    const m = await sharp(readFileSync(join(dirs.media, stem.slice(0, 2), `${stem}-${w}.webp`))).metadata();
    assert.equal(m.exif, undefined);
  }
  assert.equal(existsSync(privateFile), false);

  const row = { ...db.prepare("SELECT status, image_id, reviewed_by, file_stem FROM photo_submission WHERE id = ?").get(sub.id) };
  assert.deepEqual(row, { status: "approved", image_id: imageId, reviewed_by: OWNER, file_stem: null });
  assert.deepEqual(listPending(db), []);

  // A second approval mints the next id down, and the 0025 triggers leave both alone.
  const second = await approve(db, (await createSubmission(db, upload(), dirs)).id, OWNER, true, dirs);
  assert.equal(second, imageId - 1);
  // A verdict is final.
  await assert.rejects(approve(db, sub.id, OWNER, true, dirs), refusedWith("not_pending"));
});

test("reject removes the private file and keeps the row with its reason", async () => {
  const sub = await createSubmission(db, upload(), dirs);
  await reject(db, sub.id, OWNER, "  Kinder erkennbar ", true, dirs);
  assert.equal(existsSync(privatePath(dirs, sub.fileStem!)), false);
  const row = { ...db.prepare("SELECT status, reject_reason, reviewed_by, image_id FROM photo_submission WHERE id = ?").get(sub.id) };
  assert.deepEqual(row, { status: "rejected", reject_reason: "Kinder erkennbar", reviewed_by: OWNER, image_id: null });
  assert.deepEqual(await filesUnder(dirs.media), []);
});

test("only the owner may approve, reject or preview", async () => {
  const sub = await createSubmission(db, upload(), dirs);
  await assert.rejects(approve(db, sub.id, user, false, dirs), refusedWith("not_owner"));
  await assert.rejects(reject(db, sub.id, user, "nein", false, dirs), refusedWith("not_owner"));
  assert.throws(() => previewPath(db, sub.id, false, dirs), refusedWith("not_owner"));
  assert.equal(listPending(db).length, 1);
  assert.ok(existsSync(privatePath(dirs, sub.fileStem!)));
  assert.deepEqual(await filesUnder(dirs.media), []);
});

test("the uploader may withdraw while pending; nobody else may", async () => {
  const sub = await createSubmission(db, upload(), dirs);
  const other = addUser("g-other");
  await assert.rejects(withdraw(db, sub.id, other, dirs), refusedWith("not_yours"));
  await withdraw(db, sub.id, user, dirs);
  assert.equal(existsSync(privatePath(dirs, sub.fileStem!)), false);
  assert.equal(listPending(db).length, 0);
  await assert.rejects(withdraw(db, sub.id, user, dirs), refusedWith("not_found"));

  const approved = await createSubmission(db, upload(), dirs);
  await approve(db, approved.id, OWNER, true, dirs);
  await assert.rejects(withdraw(db, approved.id, user, dirs), refusedWith("not_pending"));
});

test("a double-tapped approve publishes once and keeps the winner's files", async () => {
  const sub = await createSubmission(db, upload(), dirs);
  const results = await Promise.allSettled([
    approve(db, sub.id, OWNER, true, dirs),
    approve(db, sub.id, OWNER, true, dirs),
  ]);
  const won = results.filter((r) => r.status === "fulfilled");
  assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.status)));
  const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  refusedWith("not_pending")(lost.reason);
  const { local_path: stem } = db.prepare("SELECT local_path FROM image WHERE tier = 'community'").get() as
    { local_path: string };
  assert.deepEqual(
    (await filesUnder(dirs.media)).sort(),
    WIDTHS.map((w) => join(stem.slice(0, 2), `${stem}-${w}.webp`)).sort(),
  );
});

test("a reject without a reason stores NULL", async () => {
  const sub = await createSubmission(db, upload(), dirs);
  await reject(db, sub.id, OWNER, null, true, dirs);
  assert.equal(
    (db.prepare("SELECT reject_reason FROM photo_submission WHERE id = ?").get(sub.id) as { reject_reason: null })
      .reject_reason,
    null,
  );
});
