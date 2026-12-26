import { chmodSync, statSync, writeFileSync } from "node:fs";

/**
 * Files only the account that runs the app may read: the database and every copy of it.
 *
 * A mount from Windows or a network share may keep no rights at all. That is said once and stops
 * nothing: the app is no worse off than before.
 */

let said = false;

export function keepPrivate(path: string): void {
  try {
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  } catch (err) {
    if (said || (err as NodeJS.ErrnoException).code === "ENOENT") return; // `:memory:` has no file
    said = true;
    console.warn(`[db] other accounts on this machine may read ${path}: ${(err as Error).message}`);
  }
}

/** An empty private file for SQLite to write a copy into, so it is never open to others half done. */
export function createPrivate(path: string): void {
  writeFileSync(path, "", { mode: 0o600 });
  keepPrivate(path);
}
