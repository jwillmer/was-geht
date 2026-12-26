import { backup } from "node:sqlite";
import { readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_COPY, type Db } from "../db/index.ts";
import { createPrivate, keepPrivate } from "../db/private-file.ts";
import { localDay, hhmm, TIME_ZONE } from "../core/time.ts";

/**
 * The nightly copy of the server's database.
 *
 * The events can be harvested again; the family's own entries — visits, bookmarks, the
 * roster, the push subscriptions — cannot. Until this there was no copy of them anywhere.
 *
 * The rules:
 *
 *   - Off unless `WASGEHT_BACKUP_DIR` names a directory. Nothing is created: a directory
 *     that is not there is a mount that is missing, and writing into the container's own
 *     layer instead would be a backup that vanishes with the container.
 *   - SQLite's online backup API, never a file copy. The server keeps serving while the copy
 *     is taken, and a plain copy of a live database can catch a write half done.
 *   - Written under a temporary name and renamed when complete, so a file named like a
 *     backup is always a whole one. Only the account that runs the app may read it.
 *   - Keeps the newest `WASGEHT_BACKUP_KEEP` (default 14) and deletes older ones — only files
 *     named exactly like its own. Anything else in the directory is somebody else's.
 *   - A failure is returned, never thrown: a full disk must not stop the server or the night.
 */

export type BackupSettings = { dir: string | null; keep: number };

const DEFAULT_KEEP = 14;

/** `was-geht-20261126-0330.db`: the only names rotation will ever delete. */
const OWN_NAME = /^was-geht-\d{8}-\d{4}\.db$/;
/** The temporary name a copy is written under; one left behind means a process died mid-copy. */
const OWN_PARTIAL = /^\.was-geht-\d{8}-\d{4}\.db\.partial$/;

export function backupSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): { settings: BackupSettings; error?: string } {
  const dir = env["WASGEHT_BACKUP_DIR"]?.trim() || null;
  const raw = env["WASGEHT_BACKUP_KEEP"]?.trim();
  if (!raw) return { settings: { dir, keep: DEFAULT_KEEP } };
  const keep = Number(raw);
  if (Number.isInteger(keep) && keep >= 1) return { settings: { dir, keep } };
  return {
    settings: { dir, keep: DEFAULT_KEEP },
    error: `WASGEHT_BACKUP_KEEP is "${raw}", which is not a whole number of at least 1; keeping ${DEFAULT_KEEP}`,
  };
}

export type BackupResult =
  | { ok: true; file: string; removed: string[] }
  | { ok: false; dir: string; error: string };

/** The file name for a backup taken at `now`, on the household's wall clock. */
export function backupName(now: Date, timeZone: string = TIME_ZONE): string {
  return `was-geht-${localDay(now, timeZone).replaceAll("-", "")}-${hhmm(now, timeZone).replace(":", "")}.db`;
}

export async function runBackup(
  db: Db,
  settings: { dir: string; keep: number },
  now: Date = new Date(),
  timeZone: string = TIME_ZONE,
): Promise<BackupResult> {
  const name = backupName(now, timeZone);
  const target = join(settings.dir, name);
  // A leading dot and a suffix the pattern does not match: rotation never sees a half file.
  const temp = join(settings.dir, `.${name}.partial`);
  try {
    createPrivate(temp);
    await backup(db, temp);
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { force: true });
    return { ok: false, dir: settings.dir, error: (err as Error).message };
  }

  // Rotation failing is not a failed backup: the copy is there. Say so, and keep it.
  let removed: string[] = [];
  try {
    removed = rotate(settings.dir, settings.keep, `.${name}.partial`);
  } catch (err) {
    return { ok: false, dir: settings.dir, error: `backup written, old ones not removed: ${(err as Error).message}` };
  }
  return { ok: true, file: target, removed };
}

/**
 * Delete this app's own backups beyond the newest `keep` (the name sorts by time), and its own
 * partial files left by a process that died mid-copy — never `writing`, the one in hand. The copies
 * made before a migration (`openDb`) go once they are older than the oldest nightly one kept.
 */
export function rotate(dir: string, keep: number, writing?: string): string[] {
  const files = readdirSync(dir);
  const own = files.filter((f) => OWN_NAME.test(f)).sort().reverse();
  const stale = files.filter((f) => OWN_PARTIAL.test(f) && f !== writing);
  const writtenAt = (f: string): number => statSync(join(dir, f)).mtimeMs;
  const oldestKept = own[keep - 1];
  const outlived = own.length > keep && oldestKept !== undefined
    ? files.filter((f) => SCHEMA_COPY.test(f) && writtenAt(f) < writtenAt(oldestKept))
    : [];
  const old = [...own.slice(keep), ...stale, ...outlived];
  for (const f of old) rmSync(join(dir, f));
  // The ones that stay may be from a release that left them readable for everybody.
  for (const f of files) if (!old.includes(f) && (OWN_NAME.test(f) || SCHEMA_COPY.test(f))) keepPrivate(join(dir, f));
  return old;
}

/** One line for the container log. */
export function describeBackup(result: BackupResult): string {
  return result.ok
    ? `backup: wrote ${result.file}${result.removed.length > 0 ? `, removed ${result.removed.length} older` : ""}`
    : `backup: FAILED in ${result.dir} — ${result.error}`;
}
