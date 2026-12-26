import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import { HOUSEHOLD_GOOGLE_SUB, HOUSEHOLD_USER_ID } from "./index.ts";
import { createPrivate } from "./private-file.ts";
import { dataKey } from "./seal.ts";
import { checkDataKey, unsealAll } from "./seal-state.ts";

/**
 * The database, minus the 92% of it that is a scratch pad, small enough to move around.
 *
 * KEEP THE ARCHIVE PRIVATE. It holds the household's visits and roster. It is ignored by git and
 * is not part of the image; mount it at WASGEHT_SEED_DIR to start a deployment from it.
 * Its values are NOT sealed: the deployment it is for has a key of its own, and seals them with
 * that at its first start.
 *
 * The working database is 722.8 MB and **665.4 MB of that is `fetch_cache`** — every page the
 * pipeline has ever downloaded, kept so a re-run does not ask a village's web server the same
 * question twice. It is the most valuable table on this laptop and the most worthless one in the
 * container: the deployed app never fetches anything. Dropping it, and nothing else, takes the
 * file to roughly 57 MB, of which 23 MB is the embedding index that makes search work on the
 * first boot rather than after an Ollama run.
 *
 * What is deliberately KEPT, because the container needs it or because nothing can rebuild it:
 *
 * - `visit` — the family's own history. It is the one table no pipeline can reproduce, and the
 *   seed only ever writes into an empty volume (see `seed.ts`), so shipping it can never
 *   overwrite a deployment's own.
 * - `outing_embedding` — 23 MB, and without it search silently degrades to substring matching
 *   until somebody runs `index` against an Ollama the container may not have.
 * - `pipeline_run` — small, and `/api/meta` reads its latest `ok` row for the "data as of" line.
 *
 * `VACUUM INTO` rather than a file copy: the working database runs in WAL mode, so the `.db`
 * file on its own is not a consistent snapshot of what has been committed.
 */

const SOURCE = process.env["WASGEHT_DB"] ?? "data/was-geht.db";
const OUT_DIR = process.env["WASGEHT_SEED_DIR"] ?? "data/seed";

export const SEED_NAME = "was-geht.seed.db";
export const SEED_ARCHIVE = `${SEED_NAME}.gz`;

/**
 * Tables whose CONTENTS are dropped from the export. Their schema is kept.
 *
 * `fetch_cache` is dropped for size. The others are dropped because not one of them is content — each is
 * per-deployment state that a fresh container must start WITHOUT:
 *
 * - `session` holds sha256 session tokens and `auth_flow` holds PKCE verifiers. Hashed, and
 *   short-lived, are not reasons to hand them on.
 * - `push_subscription` holds `endpoint`, `p256dh` and `auth` — the Web Push encryption keys of
 *   real phones. Shipping them would make every fresh container a second sender to the family's
 *   devices, alongside the deployment those subscriptions actually belong to.
 * - `notification_log` is the send-dedupe ledger. A container that inherits one believes it has
 *   already sent reminders it has never sent.
 */
export const DROPPED_TABLES = [
  "fetch_cache",
  "session",
  "auth_flow",
  "push_subscription",
  "notification_log",
  // 0027: a device row is a credential (its token and pairing-code hashes), as `session` is,
  // and `interaction` is a per-deployment browsing log. Neither belongs in a seed.
  "device",
  "interaction",
  // 0028: an invite code and an assistant key are credentials too (their hashes), like `device`.
  "household_invite",
  "assist_key",
  // 0035: guards against a replay by this deployment's phones, which no other one hears from.
  "deleted_visit",
] as const;

/**
 * Hand the seed over UNCLAIMED.
 *
 * `app_user` cannot simply be emptied like the tables above: every visit, list, roster entry and
 * snooze references it `ON DELETE CASCADE`, and row 1 is the household that owns all of it —
 * emptying the table would take the family's history with it. But once anybody has signed in on
 * the laptop, that row carries a real Google subject claim and address, and THAT is what would
 * ship, into git and into a registry layer. Worse, a fresh container would boot already claimed
 * by an account whose cookie nobody on that machine holds.
 *
 * So row 1 goes back to the sentinel `local:household` that migration 0023 writes — the state
 * a container runs in with `WASGEHT_AUTH=off`, and the row a first sign-in leaves alone rather
 * than claiming. Every OTHER account is a second adult or a test account belonging to the
 * exporting deployment, and cascades out with its own lists and visits: a fresh container has
 * no business starting up holding a stranger's data.
 */
const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

function scrubAccounts(db: DatabaseSync): void {
  // node:sqlite starts with foreign keys OFF. Without this the cascade below does not fire and
  // the delete leaves rows pointing at a user_id that no longer exists.
  db.exec("PRAGMA foreign_keys = ON");

  const { n } = db
    .prepare("SELECT COUNT(*) AS n FROM app_user WHERE id <> ?")
    .get(HOUSEHOLD_USER_ID) as { n: number };
  db.prepare("DELETE FROM app_user WHERE id <> ?").run(HOUSEHOLD_USER_ID);

  const reset = db
    .prepare(
      `UPDATE app_user
          SET google_sub = ?, email = 'haushalt@localhost', display_name = 'Haushalt',
              picture_url = NULL, is_owner = 1
        WHERE id = ?`,
    )
    .run(HOUSEHOLD_GOOGLE_SUB, HOUSEHOLD_USER_ID);

  // 0028: a household whose every member just went goes too, with whatever it still holds —
  // including rows the sentinel recorded there before it left. What survives is the sentinel's
  // household alone, and every shared row in it was recorded by the sentinel (the others'
  // rows cascaded with their accounts). It ships under a neutral name, with the sentinel as
  // its owner and creator, so a seed never names a real person nor points at a dropped
  // account. Invites and assistant keys are emptied above, in DROPPED_TABLES.
  if (hasTable(db, "household")) {
    // Visits first: their household refuses to go while it holds one (0028, ON DELETE RESTRICT).
    db.exec("DELETE FROM visit WHERE household_id NOT IN (SELECT household_id FROM household_member)");
    db.exec("DELETE FROM household WHERE id NOT IN (SELECT household_id FROM household_member)");
    db.prepare(
      `UPDATE household SET name = 'Haushalt', created_by = ?
        WHERE id = (SELECT household_id FROM household_member WHERE user_id = ?)`,
    ).run(HOUSEHOLD_USER_ID, HOUSEHOLD_USER_ID);
    db.prepare("UPDATE household_member SET role = 'owner' WHERE user_id = ?").run(HOUSEHOLD_USER_ID);
  }

  console.log(`  dropped ${n} account(s) beside the household`);
  console.log(
    reset.changes === 1
      ? "  household account handed over unclaimed"
      : "  no household row to reset (a database from before accounts)",
  );
}

const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

export type ExportOptions = { source?: string; outDir?: string; key?: Buffer | null };

export async function exportSeed(opts: ExportOptions = {}): Promise<{ raw: number; packed: number }> {
  const source = resolve(opts.source ?? SOURCE);
  const outDir = resolve(opts.outDir ?? OUT_DIR);
  const key = opts.key === undefined ? dataKey() : opts.key;
  await mkdir(outDir, { recursive: true });

  const plain = join(outDir, SEED_NAME);
  const archive = join(outDir, SEED_ARCHIVE);
  // VACUUM INTO refuses to write over an existing file, and a half-written seed left by an
  // interrupted run is worse than no seed at all.
  await rm(plain, { force: true });
  await rm(archive, { force: true });

  const before = (await stat(source)).size;
  console.log(`reading ${source} (${mb(before)})`);
  let raw = 0;

  {
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      checkDataKey(db, key);
      createPrivate(plain);
      db.prepare("VACUUM INTO ?").run(plain);
    } finally {
      db.close();
    }
  }

  try {
    const db = new DatabaseSync(plain);
    try {
      for (const table of DROPPED_TABLES) {
        // A database old enough to predate a table is not an error to export — `session`,
        // `auth_flow` and `push_subscription` all arrived in migrations, and the export has to
        // work on a snapshot taken before them.
        if (!hasTable(db, table)) continue;
        const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
        db.prepare(`DELETE FROM ${table}`).run();
        console.log(`  dropped ${n} rows from ${table}`);
      }
      if (hasTable(db, "app_user")) scrubAccounts(db);
      if (key !== null && checkDataKey(db, key)) {
        console.log(`  unsealed ${unsealAll(db, key, true)} personal values: keep the archive private`);
      }
      // The DELETE only frees the pages inside the file; the second VACUUM hands them back.
      db.exec("VACUUM");
    } finally {
      // Windows will not unlink a file whose handle is still open, so a throw above would leave
      // `plain` behind and break the NEXT export with "VACUUM INTO refuses to overwrite".
      db.close();
    }
    raw = (await stat(plain)).size;
    await pipeline(createReadStream(plain), createGzip({ level: 9 }), createWriteStream(archive, { mode: 0o600 }));
  } finally {
    // The plain copy is an intermediate. Leaving it beside the archive doubles the size of the
    // directory, and it holds the household's entries for anybody to read.
    await rm(plain, { force: true });
  }
  const gz = (await stat(archive)).size;

  console.log(
    `\nwrote ${archive}\n`
      + `  working database   ${mb(before)}\n`
      + `  without the cache  ${mb(raw)}\n`
      + `  compressed         ${mb(gz)}`,
  );
  return { raw, packed: gz };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await exportSeed();
}
