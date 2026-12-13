import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupName, backupSettingsFromEnv, runBackup } from "./backup.ts";

// The household's wall clock is Europe/Berlin; in November that is UTC+1.
const at = (local: string): Date => new Date(`${local}+01:00`);
const TZ = "Europe/Berlin";

function sourceDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE visit (id INTEGER PRIMARY KEY, note TEXT)");
  const ins = db.prepare("INSERT INTO visit (note) VALUES (?)");
  for (let i = 0; i < 250; i++) ins.run(`row ${i}`);
  return db;
}

const tempDir = (): string => mkdtempSync(join(tmpdir(), "was-geht-backup-"));

test("settings: off unless a directory is named, 14 kept unless told otherwise", () => {
  assert.deepEqual(backupSettingsFromEnv({}).settings, { dir: null, keep: 14 });
  assert.deepEqual(
    backupSettingsFromEnv({ WASGEHT_BACKUP_DIR: "/backup", WASGEHT_BACKUP_KEEP: "3" }).settings,
    { dir: "/backup", keep: 3 },
  );
  const bad = backupSettingsFromEnv({ WASGEHT_BACKUP_DIR: "/backup", WASGEHT_BACKUP_KEEP: "zero" });
  assert.deepEqual(bad.settings, { dir: "/backup", keep: 14 });
  assert.match(bad.error ?? "", /WASGEHT_BACKUP_KEEP.*zero/);
});

test("the backup is a readable database with the same rows, under its dated name", async () => {
  const dir = tempDir();
  try {
    const result = await runBackup(sourceDb(), { dir, keep: 14 }, at("2026-11-26T03:30:00"), TZ);
    assert.equal(result.ok, true);
    assert.deepEqual(readdirSync(dir), ["was-geht-20261126-0330.db"], "no temporary file left");

    const copy = new DatabaseSync(join(dir, "was-geht-20261126-0330.db"), { readOnly: true });
    const { n } = copy.prepare("SELECT count(*) AS n FROM visit").get() as { n: number };
    copy.close();
    assert.equal(n, 250);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotation keeps the newest N of its own and leaves everything else alone", async () => {
  const dir = tempDir();
  try {
    for (const day of ["20261120", "20261121", "20261122", "20261123"]) {
      writeFileSync(join(dir, `was-geht-${day}-0330.db`), "old");
    }
    writeFileSync(join(dir, "was-geht.db"), "the live database, say");
    writeFileSync(join(dir, "was-geht-20261101-0330.db.bak"), "somebody's");
    writeFileSync(join(dir, "notes.txt"), "somebody's");

    const result = await runBackup(sourceDb(), { dir, keep: 2 }, at("2026-11-26T03:30:00"), TZ);
    assert.equal(result.ok, true);
    assert.deepEqual(readdirSync(dir).sort(), [
      "notes.txt",
      "was-geht-20261101-0330.db.bak",
      "was-geht-20261123-0330.db",
      "was-geht-20261126-0330.db",
      "was-geht.db",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing directory is a failure that names it, and nothing is thrown", async () => {
  const dir = join(tempDir(), "not-mounted");
  const result = await runBackup(sourceDb(), { dir, keep: 14 }, at("2026-11-26T03:30:00"), TZ);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.dir, dir);
    assert.ok(result.error.length > 0);
  }
});

test("the name follows the household's clock, not UTC", () => {
  assert.equal(backupName(new Date("2026-11-25T23:30:00Z"), TZ), "was-geht-20261126-0030.db");
});

test("a partial file a dead process left behind is cleared; foreign dot files are not", async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, ".was-geht-20261120-0330.db.partial"), "half");
    writeFileSync(join(dir, ".was-geht.db.partial"), "somebody's");
    const result = await runBackup(sourceDb(), { dir, keep: 14 }, at("2026-11-26T03:30:00"), TZ);
    assert.equal(result.ok, true);
    assert.deepEqual(readdirSync(dir).sort(), [".was-geht.db.partial", "was-geht-20261126-0330.db"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
