import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import sharp, { type OutputInfo } from "sharp";
import type { Db } from "../db/index.ts";
import { nowIso, tx } from "../db/index.ts";
import { encodeRendition, mediaDir, WIDTHS } from "../pipeline/stages/photos-store.ts";

/**
 * Photographs a signed-in user took of a place, held until the owner has looked at them.
 *
 * NOTHING IS SHOWN BEFORE APPROVAL. A pending upload is not an `image` row: it is a
 * `photo_submission` row and a file under `<data>/submissions/`, a directory no route serves
 * (`/media/` reads only the media dir, by a strict name pattern). Approval is the single moment
 * a picture enters the corpus, and it enters as `tier = 'community'`, credited to its uploader.
 *
 * WHAT THE UPLOADER SAID IS RECORDED, NOT VERIFIED. Code cannot tell whether someone took a
 * photograph themselves or whether a child in it is recognisable. Both consents are required
 * to upload at all and stored as the record of what was confirmed; the owner's review is the
 * check (CLAUDE.md rule 3: nothing here asserts on anyone's behalf).
 *
 * THE FILE IS RE-ENCODED, NEVER KEPT AS SENT. sharp writes no metadata unless asked, so the
 * re-encode is what strips EXIF and GPS — the phone's location of the family's day out is
 * exactly what must not travel. `.rotate()` first, so the picture keeps its orientation after
 * the orientation tag is gone.
 *
 * Who may call what is the route's business except for review: `approve`, `reject` and the
 * private preview take `isOwner` and refuse without it, so a route that forgets to check still
 * cannot publish anything. Signed-in-with-Google (not a guest, not a paired device) is the
 * route's to enforce before `createSubmission`.
 */

export const LICENCES = ["CC BY-SA 4.0", "CC BY 4.0", "CC0 1.0"] as const;
export type Licence = (typeof LICENCES)[number];
export const DEFAULT_LICENCE: Licence = "CC BY-SA 4.0";

/** 15 MB: a full-resolution phone JPEG is 3–8 MB; anything bigger is not a snapshot. */
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
/** Per user, pending at once. The owner reviews by hand; a queue nobody can finish is a leak. */
export const MAX_PENDING_PER_USER = 20;
export const AUTHOR_MAX = 60;
/** The private copy is kept big enough to judge, not at camera resolution. */
const PRIVATE_MAX_PX = 2560;

export type SubmissionDirs = {
  /** Private originals, re-encoded. NEVER the media dir or anything under it. */
  submissions: string;
  /** The served renditions (`/media/`). */
  media: string;
};

/** `<data>/submissions`, beside `<data>/media` and never inside it. */
export const submissionsDir = (): string =>
  process.env.WASGEHT_SUBMISSIONS
  ?? join(dirname(resolve(process.env.WASGEHT_DB ?? "data/was-geht.db")), "submissions");

export const defaultDirs = (): SubmissionDirs => ({ submissions: submissionsDir(), media: mediaDir() });

export type RefusalReason =
  | "consent" | "licence" | "author" | "outing" | "too_large" | "not_an_image" | "unreadable"
  | "pending_cap" | "not_owner" | "not_found" | "not_pending" | "not_yours";

/** A refusal the route turns into a 4xx; `reason` is stable, `message` is for logs. */
export class SubmissionRefused extends Error {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason, message: string) {
    super(message);
    this.name = "SubmissionRefused";
    this.reason = reason;
  }
}

/**
 * JPEG, PNG, WebP or HEIC by the first bytes, never by a content-type or a file name (see
 * `sniff` in photos-store for why). Narrower than that one on purpose: no GIF, no AVIF, no SVG.
 *
 * HEIC passes the sniff but the prebuilt sharp cannot decode HEVC, so it is refused as
 * `unreadable` at the re-encode. iOS converts to JPEG when a page asks for `image/jpeg`.
 */
export function sniffUpload(b: Buffer): "jpeg" | "png" | "webp" | "heic" | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (b.subarray(0, 4).toString("latin1") === "RIFF"
      && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (b.subarray(4, 8).toString("latin1") === "ftyp"
      && ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]
        .includes(b.subarray(8, 12).toString("latin1"))) return "heic";
  return null;
}

const STEM = /^[0-9a-f]{20}$/;

/** The private file of a submission. The stem is ours (random hex), checked anyway. */
export function privatePath(dirs: SubmissionDirs, stem: string): string {
  if (!STEM.test(stem)) throw new Error(`photo_submission: bad file_stem ${JSON.stringify(stem)}`);
  return join(dirs.submissions, `${stem}.jpg`);
}

const renditionIn = (media: string, stem: string, width: number): string =>
  join(media, stem.slice(0, 2), `${stem}-${width}.webp`);

/** The stable source string an approved upload's image row carries. */
export const sourceUrlFor = (id: number): string => `was-geht:submission/${id}`;

export type NewSubmission = {
  userId: number;
  outingId: number;
  bytes: Buffer;
  licence: string;
  authorName: string;
  consentOwn: boolean;
  consentPeople: boolean;
};

export type Submission = {
  id: number;
  userId: number;
  outingId: number;
  outingName: string;
  status: "pending" | "approved" | "rejected";
  licence: Licence;
  authorName: string;
  width: number;
  height: number;
  bytes: number;
  createdAt: string;
  reviewedBy: number | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  imageId: number | null;
  /** NULL once the verdict is in. */
  fileStem: string | null;
};

type Row = {
  id: number; user_id: number; outing_id: number; outing_name: string; status: Submission["status"];
  licence: Licence; author_name: string; width: number; height: number; bytes: number;
  created_at: string; reviewed_by: number | null; reviewed_at: string | null;
  reject_reason: string | null; image_id: number | null; file_stem: string | null;
};

const SELECT = `SELECT s.id, s.user_id, s.outing_id, o.name AS outing_name, s.status, s.licence,
                       s.author_name, s.width, s.height, s.bytes, s.created_at, s.reviewed_by,
                       s.reviewed_at, s.reject_reason, s.image_id, s.file_stem
                  FROM photo_submission s JOIN outing o ON o.id = s.outing_id`;

const toSubmission = (r: Row): Submission => ({
  id: r.id, userId: r.user_id, outingId: r.outing_id, outingName: r.outing_name, status: r.status,
  licence: r.licence, authorName: r.author_name, width: r.width, height: r.height, bytes: r.bytes,
  createdAt: r.created_at, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at,
  rejectReason: r.reject_reason, imageId: r.image_id, fileStem: r.file_stem,
});

export function getSubmission(db: Db, id: number): Submission | null {
  const r = db.prepare(`${SELECT} WHERE s.id = ?`).get(id) as Row | undefined;
  return r ? toSubmission(r) : null;
}

/** Everything still waiting, oldest first: the owner's review queue. */
export function listPending(db: Db): Submission[] {
  return (db.prepare(`${SELECT} WHERE s.status = 'pending' ORDER BY s.created_at, s.id`).all() as Row[])
    .map(toSubmission);
}

/** One user's own uploads, newest first, any status — for "meine Fotos". */
export function listMine(db: Db, userId: number): Submission[] {
  return (db.prepare(`${SELECT} WHERE s.user_id = ? ORDER BY s.created_at DESC, s.id DESC`)
    .all(userId) as Row[]).map(toSubmission);
}

const pendingCount = (db: Db, userId: number): number =>
  (db.prepare("SELECT count(*) AS n FROM photo_submission WHERE user_id = ? AND status = 'pending'")
    .get(userId) as { n: number }).n;

/** The cheap checks, run before the decode and again inside the insert's transaction. */
function admissible(db: Db, userId: number, outingId: number): void {
  const o = db.prepare("SELECT status FROM outing WHERE id = ?").get(outingId) as
    { status: string } | undefined;
  if (!o || o.status !== "published") {
    throw new SubmissionRefused("outing", `outing ${outingId} does not exist or is not published`);
  }
  if (pendingCount(db, userId) >= MAX_PENDING_PER_USER) {
    throw new SubmissionRefused(
      "pending_cap",
      `user ${userId} already has ${MAX_PENDING_PER_USER} uploads waiting for review`,
    );
  }
}

/**
 * Validate, re-encode into the private dir, and queue for review. Returns the new row.
 *
 * Every refusal is a `SubmissionRefused`, decided before anything is written; a failed insert
 * removes the file it had just written.
 */
export async function createSubmission(
  db: Db,
  s: NewSubmission,
  dirs: SubmissionDirs = defaultDirs(),
): Promise<Submission> {
  if (s.consentOwn !== true || s.consentPeople !== true) {
    throw new SubmissionRefused("consent", "both consents are required");
  }
  if (!(LICENCES as readonly string[]).includes(s.licence)) {
    throw new SubmissionRefused("licence", `licence ${JSON.stringify(s.licence)} is not offered`);
  }
  const author = typeof s.authorName === "string" ? s.authorName.trim().replace(/\s+/g, " ") : "";
  // Code points, not UTF-16 units: "Jürgen" is six characters whatever the encoding.
  const authorLen = [...author].length;
  if (authorLen < 1 || authorLen > AUTHOR_MAX || /[\u0000-\u001f\u007f]/.test(author)) {
    throw new SubmissionRefused("author", `author name must be 1–${AUTHOR_MAX} characters`);
  }
  if (!Buffer.isBuffer(s.bytes) || s.bytes.length > MAX_UPLOAD_BYTES) {
    throw new SubmissionRefused("too_large", `upload exceeds ${MAX_UPLOAD_BYTES} bytes`);
  }
  if (sniffUpload(s.bytes) === null) {
    throw new SubmissionRefused("not_an_image", "upload is not a JPEG, PNG, WebP or HEIC file");
  }
  admissible(db, s.userId, s.outingId);

  let out: { data: Buffer; info: OutputInfo };
  try {
    out = await sharp(s.bytes, { animated: false })
      .rotate()
      .resize({ width: PRIVATE_MAX_PX, height: PRIVATE_MAX_PX, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    throw new SubmissionRefused("unreadable", `upload could not be decoded: ${(err as Error).message}`);
  }

  const stem = randomBytes(10).toString("hex");
  const file = privatePath(dirs, stem);
  await mkdir(dirs.submissions, { recursive: true });
  await writeFile(file, out.data, { mode: 0o600 });

  try {
    const id = tx(db, () => {
      admissible(db, s.userId, s.outingId);
      return Number(db.prepare(
        `INSERT INTO photo_submission (user_id, outing_id, status, licence, author_name,
                                       consent_own, consent_people, file_stem, width, height,
                                       bytes, created_at)
         VALUES (?, ?, 'pending', ?, ?, 1, 1, ?, ?, ?, ?, ?)`,
      ).run(s.userId, s.outingId, s.licence, author, stem, out.info.width, out.info.height,
        out.data.length, nowIso()).lastInsertRowid);
    });
    return getSubmission(db, id)!;
  } catch (err) {
    await rm(file, { force: true });
    throw err;
  }
}

function pendingFor(db: Db, id: number): Submission & { fileStem: string } {
  const sub = getSubmission(db, id);
  if (!sub) throw new SubmissionRefused("not_found", `photo_submission ${id} does not exist`);
  if (sub.status !== "pending" || sub.fileStem === null) {
    throw new SubmissionRefused("not_pending", `photo_submission ${id} is ${sub.status}`);
  }
  return sub as Submission & { fileStem: string };
}

const requireOwner = (isOwner: boolean, what: string): void => {
  if (isOwner !== true) throw new SubmissionRefused("not_owner", `only the owner may ${what}`);
};

/** The private file, for the owner's review screen only. */
export function previewPath(db: Db, id: number, isOwner: boolean, dirs: SubmissionDirs = defaultDirs()): string {
  requireOwner(isOwner, "preview a submission");
  return privatePath(dirs, pendingFor(db, id).fileStem);
}

/**
 * Publish: render the served renditions, insert the `community` image row, close the
 * submission, delete the private file. Returns the image id.
 *
 * The image id is minted BELOW ZERO. The laptop's push owns every `image` row without an
 * `event_id` and numbers them from 1; events sit from 1 000 000 000 up. A negative id is a range
 * neither can reach and neither 0025 trigger touches, and `sync/tables.ts` keeps the tier off
 * the push, so an approved upload survives the next `pipeline push`.
 */
export async function approve(
  db: Db,
  id: number,
  reviewerId: number,
  isOwner: boolean,
  dirs: SubmissionDirs = defaultDirs(),
): Promise<number> {
  requireOwner(isOwner, "approve a submission");
  const sub = pendingFor(db, id);
  const source = sourceUrlFor(id);
  // A fresh random stem per attempt, not a hash of `source`: two approvals racing (a double
  // tap) must never write, or clean up, each other's files.
  const stem = randomBytes(10).toString("hex");

  let original: Buffer;
  try {
    original = await readFile(privatePath(dirs, sub.fileStem));
  } catch (err) {
    // Rejected or withdrawn between the check above and this read.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SubmissionRefused("not_pending", `photo_submission ${id} is no longer pending`);
    }
    throw err;
  }

  let imageId: number;
  try {
    let width = 0;
    let height = 0;
    for (const w of WIDTHS) {
      const encoded = await encodeRendition(original, w);
      const out = renditionIn(dirs.media, stem, w);
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, encoded);
      if (w === WIDTHS[WIDTHS.length - 1]) {
        const m = await sharp(encoded).metadata();
        width = m.width ?? 0;
        height = m.height ?? 0;
      }
    }

    imageId = tx(db, () => {
      // Re-read inside the transaction: a reject or withdraw may have landed while we rendered.
      pendingFor(db, id);
      const minted = (db.prepare("SELECT COALESCE(MIN(id), 0) - 1 AS id FROM image WHERE id < 0")
        .get() as { id: number }).id;
      const at = nowIso();
      db.prepare(
        `INSERT INTO image (id, outing_id, tier, url, local_path, width, height, licence,
                            attribution, author, source_url, is_primary, rights, created_at)
         VALUES (?, ?, 'community', ?, ?, ?, ?, ?, ?, ?, ?, 0, 'free', ?)`,
      ).run(minted, sub.outingId, `/media/${stem}-${WIDTHS[WIDTHS.length - 1]}.webp`, stem, width,
        height, sub.licence, `© ${sub.authorName}`, sub.authorName, source, at);
      db.prepare(
        `UPDATE photo_submission
            SET status = 'approved', reviewed_by = ?, reviewed_at = ?, image_id = ?, file_stem = NULL
          WHERE id = ?`,
      ).run(reviewerId, at, minted, id);
      return minted;
    });
  } catch (err) {
    // Nothing points at these renditions; leave no public file of an unapproved photo.
    for (const w of WIDTHS) await rm(renditionIn(dirs.media, stem, w), { force: true });
    throw err;
  }

  await rm(privatePath(dirs, sub.fileStem), { force: true });
  return imageId;
}

/** At most 500 characters, counted as code points; blank or absent is NULL. */
const cleanReason = (reason: unknown): string | null =>
  (typeof reason === "string" ? [...reason.trim()].slice(0, 500).join("") : "") || null;

/** Refuse: delete the private file, keep the row and the reason. */
export async function reject(
  db: Db,
  id: number,
  reviewerId: number,
  reason: string | null,
  isOwner: boolean,
  dirs: SubmissionDirs = defaultDirs(),
): Promise<void> {
  requireOwner(isOwner, "reject a submission");
  const stem = tx(db, () => {
    const sub = pendingFor(db, id);
    db.prepare(
      `UPDATE photo_submission
          SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, reject_reason = ?,
              file_stem = NULL
        WHERE id = ?`,
    ).run(reviewerId, nowIso(), cleanReason(reason), id);
    return sub.fileStem;
  });
  await rm(privatePath(dirs, stem), { force: true });
}

/**
 * The uploader takes it back while it is still pending. The row goes too: nothing was ever
 * shown, and there is no verdict to keep.
 */
export async function withdraw(
  db: Db,
  id: number,
  userId: number,
  dirs: SubmissionDirs = defaultDirs(),
): Promise<void> {
  const stem = tx(db, () => {
    const sub = pendingFor(db, id);
    if (sub.userId !== userId) {
      throw new SubmissionRefused("not_yours", `photo_submission ${id} belongs to another user`);
    }
    db.prepare("DELETE FROM photo_submission WHERE id = ?").run(id);
    return sub.fileStem;
  });
  await rm(privatePath(dirs, stem), { force: true });
}
