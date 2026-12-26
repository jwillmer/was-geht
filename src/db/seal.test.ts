import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { runBackup } from "../pipeline/backup.ts";
import { dataKeyCommand } from "./data-key.ts";
import { exportSeed, SEED_ARCHIVE } from "./export.ts";
import { openDb } from "./index.ts";
import { installSeal, SEALED_COLUMNS, sealer } from "./seal.ts";
import { countValues, keyChangedUnderneath } from "./seal-state.ts";

const dir = mkdtempSync(join(tmpdir(), "wg-seal-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const KEY = randomBytes(32);
const OTHER = randomBytes(32);
/** In every value a person could have typed, so one search through the bytes finds any of them. */
const MARK = "Quarkbach";
/** A note of the pipeline's own, which stays open. */
const CORPUS_NOTE = "Dublette von Zoo";

let made = 0;
/** A database in use, never sealed: every sealed column filled, and deleted notes in its free space. */
function plainDb(): string {
  const path = join(dir, `${++made}.db`);
  const db = openDb(path, null);
  db.exec("PRAGMA secure_delete = OFF");
  const t = "'2026-09-01'";
  db.exec(`
    INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, field_layers, created_at, updated_at)
      VALUES (1, 'zoo', 'Zoo', 'zoo', 48.47, 9.23, 'u0v9xyz', 'published', 'anchor', 20, '{}', ${t}, ${t});
    INSERT INTO app_user (id, google_sub, email, display_name, picture_url, created_at, last_login_at)
      VALUES (2, 'sub-${MARK}', 'z@${MARK}.example', 'Zoë ${MARK} 🦆', 'https://p.example/${MARK}', ${t}, ${t});
    INSERT INTO household (id, name, created_at, created_by) VALUES (2, 'Haus ${MARK}', ${t}, 2);
    INSERT INTO household_member (user_id, household_id, role, joined_at) VALUES (2, 2, 'owner', ${t});
    INSERT INTO session (token, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES ('t', 2, ${t}, ${t}, ${t}, 'UA ${MARK}');
    INSERT INTO person (user_id, household_id, name, role, born_year, likes, note, created_at, updated_at)
      VALUES (2, 2, '${MARK} jun.', 'kid', 2021, '["${MARK}"]', '', ${t}, ${t});
    INSERT INTO visit (user_id, household_id, outing_id, visited_on, note, kids_ages, created_at) VALUES (2, 2, 1, ${t}, 'mit ${MARK}', '[5]', ${t});
    INSERT INTO visit (user_id, household_id, outing_id, visited_on, note, created_at) VALUES (2, 2, 1, ${t}, NULL, ${t});
    INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at) VALUES (2, 2, 1, ${t}, '${MARK} krank', ${t});
    INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, note, group_id, decided_at, decided_by)
      VALUES (2, 2, 'outing_id', '1', 'gone', 1, 'sagt ${MARK}', 'g', ${t}, 'human'),
             (NULL, NULL, 'osm_id', 'way/1', 'gone', 1, '${CORPUS_NOTE}', 'h', ${t}, 'pipeline');
    INSERT INTO collection (user_id, household_id, name, slug, created_at) VALUES (2, 2, 'Für ${MARK}', 'fuer-${MARK}', ${t});
    INSERT INTO device (user_id, name, created_at) VALUES (2, 'Tablet ${MARK}', ${t});
    INSERT INTO assist_key (household_id, created_by, name, key_hash, created_at) VALUES (2, 2, '${MARK}', 'h', ${t});
    INSERT INTO push_subscription (user_id, endpoint, p256dh, auth, device_label, created_at, last_seen_at)
      VALUES (2, 'https://push.example/${MARK}', 'p', 'a', 'Handy ${MARK}', ${t}, ${t});
  `);
  const ins = db.prepare(`INSERT INTO visit (user_id, household_id, outing_id, visited_on, note, created_at) VALUES (2, 2, 1, ${t}, ?, ${t})`);
  for (let i = 0; i < 40; i++) ins.run(`gelöscht ${MARK} ${"x".repeat(900)}`);
  db.exec("DELETE FROM visit WHERE note LIKE 'gelöscht%'");
  db.close();
  return path;
}

const holdsMark = (path: string): boolean => readFileSync(path).includes(MARK);

function look<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

type Rows = Array<Array<Record<string, unknown>>>;

/** Every sealed column as it stands in the file, types included. */
const stored = (path: string): Rows =>
  look(path, (db) => SEALED_COLUMNS.map(({ table, columns, same = [] }) =>
    db.prepare(`SELECT ${[...columns, ...same].join(", ")} FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r }))));

/** The same, read through `unseal` with `key`. */
const opened = (path: string, key: Buffer): Rows =>
  look(path, (db) => {
    installSeal(db, key);
    return SEALED_COLUMNS.map(({ table, columns, same = [] }) =>
      db.prepare(`SELECT ${[...columns, ...same].map((c) => `unseal(${c}) AS ${c}`).join(", ")} FROM ${table} ORDER BY rowid`)
        .all().map((r) => ({ ...r })));
  });

/** What `unseal` hands back for a number is its text. */
const asText = (rows: Rows): Rows =>
  rows.map((t) => t.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? String(v) : v]))));

const command = (path: string, args: string[], env: Record<string, string>): { code: number; said: string } => {
  let said = "";
  const say = (s: string): void => void (said += s);
  const code = dataKeyCommand(args, { path, env, out: say, err: say });
  return { code, said };
};
const using = (key: Buffer): Record<string, string> => ({ WASGEHT_DATA_KEY: key.toString("base64") });

test("the first start with a key seals what is there: no name in the file, nor in a backup of it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const path = plainDb();
  const before = stored(path);
  assert.ok(holdsMark(path));

  const db = openDb(path, KEY);
  const copy = await runBackup(db, { dir: mkdtempSync(join(dir, "backup-")), keep: 3 });
  assert.ok(copy.ok);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  // Looked up by equality, and still UNIQUE.
  assert.equal(db.prepare("SELECT id FROM app_user WHERE google_sub = seal_same(?)").get("local:household")?.["id"], 1);
  assert.throws(
    () => db.prepare("INSERT INTO collection (user_id, household_id, name, slug, created_at) VALUES (2, 2, 'x', seal_same(?), 'x')").run(`fuer-${MARK}`),
    /UNIQUE/,
  );
  db.close();

  for (const file of [path, copy.file]) {
    assert.equal(holdsMark(file), false, file);
    assert.equal(statSync(file).mode & 0o777, 0o600, "readable by the app's account only");
  }
  for (const [table, c] of Object.entries(look(path, countValues))) assert.equal(c.plain, 0, table);
  assert.deepEqual(opened(path, KEY), asText(before));
  // The pipeline's own exclusions are no person's words, and a push carries them as they are.
  assert.deepEqual(
    look(path, (d) => d.prepare("SELECT note FROM exclusion WHERE note NOT LIKE 'enc1:%'").all().map((r) => r["note"])),
    [CORPUS_NOTE],
  );
  const lines = log.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.filter((l) => l.includes("sealed")).length, 1);
  assert.doesNotMatch(lines.join(), new RegExp(MARK));

  // The next start has nothing to do.
  const bytes = readFileSync(path);
  openDb(path, KEY).close();
  assert.ok(readFileSync(path).equals(bytes));
});

test("a wrong key and no key refuse to open, and change nothing", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  openDb(path, KEY).close();
  // An update is waiting as well: it must not run before the key is known to fit.
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA user_version = 35");
  raw.close();
  const bytes = readFileSync(path);
  assert.throws(() => openDb(path, OTHER), /WASGEHT_DATA_KEY is not the key/);
  assert.throws(() => openDb(path, null), /WASGEHT_DATA_KEY is not set/);
  assert.ok(readFileSync(path).equals(bytes));
});

test("a start that was cut short leaves nothing half done, and the next one completes it", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  const before = stored(path);
  const raw = (sql: string): void => {
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
  };

  // Within the transaction: the last table refuses.
  raw("CREATE TRIGGER stop BEFORE UPDATE ON push_subscription BEGIN SELECT RAISE(ABORT, 'cut short'); END");
  assert.throws(() => openDb(path, KEY), /push_subscription\.\w+, row 1: cut short/);
  assert.deepEqual(stored(path), before);
  raw("DROP TRIGGER stop");
  openDb(path, KEY).close();
  assert.equal(holdsMark(path), false);

  // Between the commit and the cleaning: sealed, with old text still in unused space.
  raw(`CREATE TABLE scrap (x); INSERT INTO scrap VALUES ('${MARK}'); DROP TABLE scrap; UPDATE data_key SET cleaned_at = NULL`);
  assert.ok(holdsMark(path));
  openDb(path, KEY).close();
  assert.equal(holdsMark(path), false);

  // A value written in plain since, by an older release say, is sealed at the next start.
  raw(`UPDATE visit SET note = 'neu ${MARK}' WHERE note IS NULL`);
  assert.ok(holdsMark(path));
  openDb(path, KEY).close();
  assert.equal(holdsMark(path), false);
  look(path, (db) => {
    installSeal(db, KEY);
    assert.ok(db.prepare("SELECT 1 FROM visit WHERE unseal(note) = ?").get(`neu ${MARK}`));
  });

  // That release did not find the account and made it again. The start says so and goes on.
  const error = t.mock.method(console, "error", () => {});
  raw(`INSERT INTO app_user (id, google_sub, email, created_at, last_login_at) VALUES (3, 'sub-${MARK}', 'x', 'x', 'x')`);
  openDb(path, KEY).close();
  assert.match(String(error.mock.calls[0]?.arguments[0]), /already there sealed: app_user\.google_sub, row 3/);
});

test("a text that only looks sealed is sealed like any other", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  const db = new DatabaseSync(path);
  db.exec("UPDATE household SET name = 'enc1:hallo' WHERE id = 2");
  db.close();
  const before = stored(path);
  openDb(path, KEY).close();
  assert.deepEqual(opened(path, KEY), asText(before));
  assert.equal(command(path, ["unseal", "--apply"], using(KEY)).code, 0);
  assert.deepEqual(stored(path), before);
});

test("unseal gives back exactly what was there, and the database opens without a key again", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  const before = stored(path);
  openDb(path, KEY).close();

  const bytes = readFileSync(path);
  assert.equal(command(path, ["unseal"], using(KEY)).code, 0, "a dry run");
  assert.equal(command(path, ["unseal", "--apply"], using(OTHER)).code, 1);
  assert.ok(readFileSync(path).equals(bytes));
  assert.match(command(path, ["status"], using(KEY)).said, /^sealed, and WASGEHT_DATA_KEY opens it\n[^]*visit: 2 sealed, 0 not/);

  assert.equal(command(path, ["unseal", "--apply"], using(KEY)).code, 0);
  assert.deepEqual(stored(path), before, "numbers are numbers again, too");
  openDb(path, null).close();
  assert.equal(command(path, ["unseal", "--apply"], using(KEY)).code, 2, "nothing left to unseal");
});

test("rotate moves every value to the new key, and only the new key opens the database", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  const before = asText(stored(path));
  openDb(path, KEY).close();
  const env = { ...using(KEY), WASGEHT_DATA_KEY_NEW: OTHER.toString("base64") };

  assert.equal(command(path, ["rotate", "--apply"], using(KEY)).code, 2, "no new key");
  assert.equal(command(path, ["rotate"], env).code, 0);
  assert.deepEqual(opened(path, KEY), before, "the dry run changed nothing");
  assert.equal(command(path, ["rotate", "--apply"], env).code, 0);
  assert.throws(() => openDb(path, KEY), /not the key/);
  openDb(path, OTHER).close();
  assert.deepEqual(opened(path, OTHER), before);
});

test("a damaged value is an error that names the row, and nothing is changed", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  openDb(path, KEY).close();
  const db = new DatabaseSync(path);
  db.exec("UPDATE household SET name = substr(name, 1, 10) || CASE substr(name, 11, 1) WHEN 'A' THEN 'B' ELSE 'A' END || substr(name, 12) WHERE id = 2");
  db.close();
  const before = stored(path);
  assert.throws(() => opened(path, KEY), /cannot be read/);
  for (const args of [["unseal"], ["unseal", "--apply"]]) {
    const { code, said } = command(path, args, using(KEY));
    assert.equal(code, 1);
    assert.match(said, /household\.name, row 2/);
  }
  assert.deepEqual(stored(path), before);
});

test("--apply refuses while another process has the database open", { skip: process.platform !== "linux" }, async (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  openDb(path, KEY).close();
  // Idle, as a server mostly is: it holds no lock.
  const idle = "const d = new (require('node:sqlite').DatabaseSync)(process.argv[1]); console.log('open'); setInterval(() => d, 1e6)";
  const child = spawn(process.execPath, ["-e", idle, path], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => child.stdout.once("data", resolve));
  const { code, said } = command(path, ["unseal", "--apply"], using(KEY));
  assert.equal(code, 2);
  assert.match(said, /open in process \d+: stop the server/);
  assert.equal(command(path, ["status"], using(KEY)).code, 0, "looking is allowed");
});

test("a seed made from a sealed database is unsealed, and the next deployment seals it with its own key", async (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  const db = openDb(path, KEY);
  db.prepare("UPDATE person SET note = seal(?) WHERE household_id = 1").run(`mag ${MARK}`);
  db.close();
  const outDir = join(dir, "seed");
  await assert.rejects(exportSeed({ source: path, outDir, key: null }), /WASGEHT_DATA_KEY is not set/);
  await exportSeed({ source: path, outDir, key: KEY });
  assert.equal(statSync(join(outDir, SEED_ARCHIVE)).mode & 0o777, 0o600);

  const seeded = join(dir, "seeded.db");
  await pipeline(createReadStream(join(outDir, SEED_ARCHIVE)), createGunzip(), createWriteStream(seeded));
  for (const [table, c] of Object.entries(look(seeded, countValues))) assert.equal(c.sealed, 0, table);
  const fresh = openDb(seeded, OTHER);
  assert.equal(fresh.prepare("SELECT unseal(note) AS note FROM person").get()?.["note"], `mag ${MARK}`);
  fresh.close();
});

test("without a key, a text that looks sealed is kept as text and read again", () => {
  const open = sealer(null);
  assert.equal(open.unseal(open.seal("enc1:Liste")).trim(), "enc1:Liste");
});

test("a running server is told when its key no longer fits, and otherwise left alone", (t) => {
  t.mock.method(console, "log", () => {});
  const path = plainDb();
  const db = openDb(path, KEY);
  assert.equal(keyChangedUnderneath(db, KEY), null);
  assert.match(keyChangedUnderneath(db, OTHER) ?? "", /not the key/, "rotated by somebody else");
  db.exec("DELETE FROM data_key");
  assert.match(keyChangedUnderneath(db, KEY) ?? "", /unsealed while/);
  assert.equal(keyChangedUnderneath(db, null), null, "a server without a key on a plain database");
  db.close();
});
