import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrivate, keepPrivate } from "./private-file.ts";
import { dataKey, installSeal } from "./seal.ts";
import { checkDataKey, settleDataKey } from "./seal-state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "migrations");

export const DB_PATH = process.env.WASGEHT_DB ?? resolve(here, "../../data/was-geht.db");

export type Db = DatabaseSync;

/**
 * The household, as a user id.
 *
 * Migration 0023 creates one `app_user` row with the sentinel subject `local:household` and
 * backfills every visit, snooze, list, roster entry and bookmark that predates accounts onto
 * it. With `WASGEHT_AUTH=off` — a laptop, the test suite, a container nobody has locked — the
 * viewer IS this id, which is what lets there be a single, always-scoped code path instead of
 * one that means "the household" and another that means "whoever is signed in".
 *
 * The pipeline and the MCP curation server use it for the same reason: they act for the
 * household, and there is nobody logged in to ask.
 *
 * `src/api/auth.ts` adopts this row on the first real sign-in rather than adding a second
 * account, so the id keeps meaning the same person after a login exists.
 */
export const HOUSEHOLD_USER_ID = 1;

/**
 * Who an anonymous guest is, with `WASGEHT_PUBLIC=on`: nobody.
 *
 * No `app_user` row has id 0 (SQLite hands out rowids from 1), so this user belongs to no
 * household: `HOUSEHOLD_OF` (`core/household.ts`) yields NULL and every personal read — visits,
 * snoozes, favourites, the roster — matches nothing, while the corpus reads answer as usual.
 * `householdOf` throws for it, which is right: a guest never writes (the gate refuses), and a
 * write that got here by mistake must fail rather than land in somebody's household.
 *
 * NEVER `HOUSEHOLD_USER_ID` for a guest. That id is the owner household's own row; a stranger
 * reading as it would see the family's visits, children and lists.
 */
export const ANON_USER_ID = 0;

/**
 * The subject on the row that answers when nobody is signed in.
 *
 * A real `sub` claim is digits, so this can never collide with one — which is the point: it is
 * an identity no Google account can ever be. With `WASGEHT_AUTH=off` — a laptop, the test
 * suite, the MCP server — the viewer IS this row, so there is one scoped code path rather than
 * one meaning "everybody" and another meaning "whoever is signed in".
 *
 * It is NOT claimed by the first person to sign in. An earlier design had `openSession` adopt
 * it, which made the first arrival the owner of the household by accident of ordering; every
 * Google account now gets its own row instead. This one keeps the only `is_owner` flag, so
 * with sign-in on nobody curates the corpus through a browser — that arrives over
 * `pnpm pipeline push` and its `WASGEHT_SYNC_TOKEN`.
 */
export const HOUSEHOLD_GOOGLE_SUB = "local:household";

/**
 * Opens the database and brings it up to the latest schema.
 *
 * Migrations are numbered .sql files applied in order, tracked by SQLite's own
 * `user_version`. No migration library, no ORM: the schema is the SQL in
 * src/db/migrations and nothing generates it.
 *
 * With a data key the personal values are sealed on the way (`seal-state.ts`). A database sealed
 * with another key, or opened without one, is an error here and is left as it was.
 */
export function openDb(path: string = DB_PATH, key: Buffer | null = dataKey()): Db {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  keepPrivate(path);

  /**
   * The rollback journal, not WAL — deliberately, and this is not the usual advice.
   *
   * WAL needs a shared-memory file beside the database, and a bind mount from a Windows host
   * into a Linux container cannot provide one. SQLite reports a bare "disk I/O error" the
   * moment WAL is touched and the container will not start at all. That is precisely how
   * this project is deployed: the pipeline writes `./data/was-geht.db` on the host and the
   * container serves the same file.
   *
   * Journal mode is a property of the file, not of the connection, so it is not enough to
   * fall back inside the container — a single pipeline run on the host would switch the file
   * back to WAL and break the next container start. Hence: pick one, and pick the one that
   * works everywhere.
   *
   * The cost is slower concurrent writes. For one household, one machine and a pipeline that
   * runs by hand, that is invisible; a container that will not boot is not. Set
   * WASGEHT_JOURNAL=WAL to opt back in where nothing shares the file.
   */
  const journal = (process.env.WASGEHT_JOURNAL ?? "DELETE").toUpperCase();
  try {
    db.exec(`PRAGMA journal_mode = ${journal === "WAL" ? "WAL" : "DELETE"}`);
  } catch {
    db.exec("PRAGMA journal_mode = DELETE");
  }
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");

  /**
   * 64 MiB of page cache, because the default 2 MiB is smaller than the `outing` table.
   *
   * This is the whole of the app's load time, and it is not a query problem: the deck's SQL
   * runs in 6.5 ms on the Windows host and 344 ms inside the container against the SAME file,
   * because Docker Desktop's bind mount charges roughly 0.14 ms per 4 KiB page and the 2.7 MiB
   * `outing` table does not fit in a 2 MiB cache, so every request re-reads it. Measured on
   * the live file, read-only, inside the running container:
   *
   *   deck count        156.2 ms -> 1.8 ms
   *   deck page (120)   189.4 ms -> 4.3 ms
   *   /api/meta         359 ms   -> 4.2 ms
   *
   * 8 MiB already buys the whole win; 64 fits the working set (`outing` 2.7 MiB, `event`
   * 2.2 MiB, `image` 0.9 MiB) with room to spare and is still nothing on a machine that runs
   * Docker. The 682 MB file is not the working set — `fetch_cache` is 92% of it and no request
   * touches it. Negative means KiB of memory rather than a page count.
   */
  db.exec("PRAGMA cache_size = -65536");

  // What is deleted or sealed is overwritten in the file, not only marked as free space.
  db.exec("PRAGMA secure_delete = ON");

  installSeal(db, key);
  const backupDir = process.env["WASGEHT_BACKUP_DIR"]?.trim();
  try {
    checkDataKey(db, key);
    copyBeforeMigrating(db, backupDir);
    migrate(db);
    settleDataKey(db, key, backupDir);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** How many copies made before a migration are kept, beside the nightly ones. */
const SCHEMA_COPIES = 3;
export const SCHEMA_COPY = /^was-geht-schema-\d{4}\.db$/;

/**
 * A copy of the database as it is, before a migration changes it, when `WASGEHT_BACKUP_DIR` is set.
 *
 * An update can only be taken back together with the data from before it, and the nightly copy is
 * up to a day old. Named after the schema it holds, so a container that restarts over a failing
 * migration rewrites the same copy instead of pushing the good ones out. The nightly rotation
 * (`pipeline/backup.ts`) does not count these, but takes them away once they are older than every
 * nightly copy, so a deleted account is gone from all copies when the privacy page says so.
 *
 * A copy that fails is an error in the log and nothing more: a migration that fails rolls back by
 * itself, and an app that stays down because a backup disk is full helps nobody.
 */
function copyBeforeMigrating(db: Db, dir: string | undefined): void {
  const version = userVersion(db);
  if (!dir || version === 0 || version >= latestVersion()) return;
  const name = `was-geht-schema-${String(version).padStart(4, "0")}.db`;
  const temp = join(dir, `.${name}.partial`);
  try {
    rmSync(temp, { force: true });
    createPrivate(temp);
    db.prepare("VACUUM INTO ?").run(temp);
    renameSync(temp, join(dir, name));
    const older = readdirSync(dir)
      .filter((f) => SCHEMA_COPY.test(f) && f !== name)
      .sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
    for (const f of older.slice(SCHEMA_COPIES - 1)) rmSync(join(dir, f));
    console.log(`[db] copied the database to ${name} before migrating it`);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* the directory itself is the problem, and is named below */
    }
    console.error(`[db] no copy before migrating from schema ${version}: writing to ${dir} failed: ${(err as Error).message}`);
  }
}

const migrationFiles = (): string[] => readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();

const latestVersion = (): number => Number(migrationFiles().at(-1)?.slice(0, 4) ?? 0);

export function migrate(db: Db): number {
  const files = migrationFiles();

  const current = userVersion(db);
  let applied = 0;

  for (const file of files) {
    const version = Number(file.slice(0, 4));
    if (!Number.isInteger(version) || version <= 0) {
      throw new Error(`migration ${file} must start with a 4-digit version`);
    }
    if (version <= current) continue;

    const sql = readFileSync(join(migrationsDir, file), "utf8");
    db.exec("BEGIN");
    try {
      db.exec(sql);
      // user_version does not accept a bound parameter
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${file} failed: ${(err as Error).message}`, { cause: err });
    }
    applied++;
  }
  return applied;
}

export function userVersion(db: Db): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

const txDepth = new WeakMap<Db, number>();

/**
 * Runs `fn` in a transaction, rolling back on any throw.
 *
 * Reentrant: a nested call becomes a SAVEPOINT rather than a second BEGIN, which SQLite
 * rejects outright. This matters because composable helpers each want their own atomic
 * unit — `discard()` writes several exclusion rows together, and is legitimately called
 * from inside a stage that is already batching a chunk.
 */
export function tx<T>(db: Db, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  const nested = depth > 0;
  const name = `wg_sp_${depth}`;

  db.exec(nested ? `SAVEPOINT ${name}` : "BEGIN");
  txDepth.set(db, depth + 1);

  try {
    const out = fn();
    db.exec(nested ? `RELEASE ${name}` : "COMMIT");
    return out;
  } catch (err) {
    // Rolling back to a savepoint leaves it on the stack; it still has to be released.
    db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : "ROLLBACK");
    throw err;
  } finally {
    txDepth.set(db, depth);
  }
}

export const nowIso = (): string => new Date().toISOString();
