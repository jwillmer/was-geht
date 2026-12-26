import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, userVersion } from "./index.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

/** A database an older release left behind, at schema 2. */
function oldDatabase(path: string): void {
  const db = new DatabaseSync(path);
  for (const f of readdirSync(migrationsDir).sort().slice(0, 2)) db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  db.exec("PRAGMA user_version = 2");
  db.close();
}

test("an update copies the database before migrating it, once, and only where backups go", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wg-schema-"));
  const backups = mkdtempSync(join(tmpdir(), "wg-schema-backup-"));
  const before = process.env["WASGEHT_BACKUP_DIR"];
  t.after(() => {
    if (before === undefined) delete process.env["WASGEHT_BACKUP_DIR"];
    else process.env["WASGEHT_BACKUP_DIR"] = before;
    for (const d of [dir, backups]) rmSync(d, { recursive: true, force: true });
  });
  t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  const open = (name: string, backupDir?: string): number => {
    if (backupDir === undefined) delete process.env["WASGEHT_BACKUP_DIR"];
    else process.env["WASGEHT_BACKUP_DIR"] = backupDir;
    const db = openDb(join(dir, name));
    const version = userVersion(db);
    db.close();
    return version;
  };

  // A new installation has nothing to copy.
  const latest = open("new.db", backups);
  assert.deepEqual(readdirSync(backups), []);

  // Without a backup directory: migrated, no copy.
  oldDatabase(join(dir, "a.db"));
  assert.equal(open("a.db"), latest);
  assert.deepEqual(readdirSync(backups), []);

  // With one: the copy holds the old schema; older copies go, nightly ones and others stay.
  const others = ["was-geht-20260901-0400.db", "notes.txt"];
  for (const f of others) writeFileSync(join(backups, f), "x");
  for (const v of [1, 7, 8, 9]) {
    const f = join(backups, `was-geht-schema-000${v}.db`);
    writeFileSync(f, "x");
    utimesSync(f, 1_000 * v, 1_000 * v);
  }
  oldDatabase(join(dir, "b.db"));
  assert.equal(open("b.db", backups), latest);
  assert.deepEqual(
    readdirSync(backups).sort(),
    [...others, "was-geht-schema-0002.db", "was-geht-schema-0008.db", "was-geht-schema-0009.db"].sort(),
  );
  const copy = new DatabaseSync(join(backups, "was-geht-schema-0002.db"), { readOnly: true });
  assert.equal(userVersion(copy), 2);
  assert.equal(copy.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
  copy.close();

  // The next start has nothing to migrate and copies nothing.
  rmSync(join(backups, "was-geht-schema-0002.db"));
  open("b.db", backups);
  assert.ok(!existsSync(join(backups, "was-geht-schema-0002.db")));

  // A directory that is not there is said, and the app starts all the same.
  assert.equal(error.mock.callCount(), 0);
  oldDatabase(join(dir, "c.db"));
  assert.equal(open("c.db", join(backups, "missing")), latest);
  assert.match(String(error.mock.calls[0]?.arguments[0]), /no copy before migrating from schema 2/);
});
