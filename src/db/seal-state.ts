import type { Db } from "./index.ts";
import { SEALED, SEALED_COLUMNS, sealer, type Sealer } from "./seal.ts";

/**
 * Whether a database is sealed, and getting it there and back (`seal.ts` has the sealing itself).
 *
 * The state is the one row of `data_key` (0036), written in the same transaction as the values. So
 * a start that dies in between leaves either a plain database or a sealed one, never a mixture.
 */

const CHECK_TEXT = "was-geht";
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const now = (): string => new Date().toISOString();

const hasTable = (db: Db, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

type State = { key_check: string; cleaned_at: string | null };

function readState(db: Db): State | undefined {
  if (!hasTable(db, "data_key")) return undefined;
  return db.prepare("SELECT key_check, cleaned_at FROM data_key WHERE id = 1").get() as State | undefined;
}

/**
 * Whether the database is sealed. Throws when it is and `key` does not open it. It only reads, so
 * `openDb` asks before it migrates: a start with the wrong key leaves the file as it was.
 */
export function checkDataKey(db: Db, key: Buffer | null): boolean {
  const state = readState(db);
  if (state === undefined) return false;
  if (key === null) {
    throw new Error(
      "WASGEHT_DATA_KEY is not set, and the personal values in this database are sealed with one: set that key. Nothing was changed.",
    );
  }
  let opened: string | null = null;
  try {
    opened = sealer(key).unseal(state.key_check);
  } catch {
    /* another key; said below */
  }
  if (opened !== CHECK_TEXT) {
    throw new Error("WASGEHT_DATA_KEY is not the key this database was sealed with. Nothing was changed.");
  }
  return true;
}

/**
 * Why a server that is running with `key` must stop, or null. Somebody may have changed the key, or
 * unsealed the database, with `data-key` while it ran: what it wrote after that nobody could read.
 */
export function keyChangedUnderneath(db: Db, key: Buffer | null): string | null {
  try {
    if (checkDataKey(db, key) || key === null) return null;
    return "the database was unsealed while the server ran";
  } catch (err) {
    // A busy database says nothing about the key.
    return (err as { errcode?: number }).errcode === undefined ? (err as Error).message : null;
  }
}

/** `where` is true for the rows whose value belongs sealed. */
type Column = { table: string; column: string; same: boolean; where: string };

/** The sealed columns this database has: a copy from an older schema may lack some. */
function sealedColumns(db: Db): Column[] {
  return SEALED_COLUMNS.flatMap(({ table, columns, same = [], where = "1" }) => {
    const there = new Set(
      (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((c) => c.name),
    );
    return [
      ...columns.map((column) => ({ table, column, same: false, where })),
      ...same.map((column) => ({ table, column, same: true, where })),
    ].filter((c) => there.has(c.column));
  });
}

export type Counts = Record<string, { sealed: number; plain: number }>;

const isSealed = (column: string): string => `substr("${column}", 1, ${SEALED.length}) = '${SEALED}'`;

/** Per table. Values that are open on purpose (`where`) count as neither. */
export function countValues(db: Db): Counts {
  const counts: Counts = {};
  for (const { table, column, where } of sealedColumns(db)) {
    const found = db
      .prepare(
        `SELECT count(CASE WHEN ${isSealed(column)} THEN 1 END) AS sealed,
                count(CASE WHEN NOT ${isSealed(column)} AND (${where}) THEN 1 END) AS plain
           FROM "${table}"`,
      )
      .get() as { sealed: number; plain: number };
    const c = (counts[table] ??= { sealed: 0, plain: 0 });
    c.sealed += found.sealed;
    c.plain += found.plain;
  }
  return counts;
}

const sum = (counts: Counts, what: "sealed" | "plain"): number =>
  Object.values(counts).reduce((n, c) => n + c[what], 0);

/** "visit 12, person 4": what a log line may say about personal values. */
export const listed = (counts: Counts, what: "sealed" | "plain"): string =>
  Object.entries(counts).filter(([, c]) => c[what] > 0).map(([table, c]) => `${table} ${c[what]}`).join(", ") || "none";

/**
 * Puts every value that is sealed, or belongs sealed, through `change`; null leaves it alone. An error names the table, the column
 * and the row, never the value. With `apply` off it only goes through them all. `onTwin` is told of
 * a value that would become equal to another in a UNIQUE column, which then stays as it is; without
 * it that is an error like any other.
 */
function rewrite(
  db: Db,
  change: (value: string, same: boolean) => string | null,
  { apply = true, onTwin }: { apply?: boolean; onTwin?: (where: string) => void } = {},
): number {
  let n = 0;
  for (const { table, column, same, where } of sealedColumns(db)) {
    // As text: `born_year` is a number until it is sealed, and becomes one again by the column's type.
    const rows = db
      .prepare(
        `SELECT rowid AS rid, CAST("${column}" AS TEXT) AS value FROM "${table}"
          WHERE "${column}" IS NOT NULL AND (${isSealed(column)} OR (${where}))`,
      )
      .all() as Array<{ rid: number; value: string }>;
    const update = db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`);
    for (const { rid, value } of rows) {
      try {
        const next = change(value, same);
        if (next === null) continue;
        if (apply) update.run(next, rid);
        n++;
      } catch (err) {
        if (onTwin && (err as { errcode?: number }).errcode === SQLITE_CONSTRAINT_UNIQUE) {
          onTwin(`${table}.${column}, row ${rid}`);
          continue;
        }
        throw new Error(`${table}.${column}, row ${rid}: ${(err as Error).message}`, { cause: err });
      }
    }
  }
  return n;
}

const close = (s: Sealer, value: string, same: boolean): string => (same ? s.sealSame(value) : s.seal(value));

function opens(s: Sealer, value: string): boolean {
  try {
    s.unseal(value);
    return true;
  } catch {
    return false;
  }
}

/** Runs `fn` as the only writer. Not `tx`: the lock has to be there before the first read. */
function locked<T>(db: Db, how: "IMMEDIATE" | "EXCLUSIVE", fn: () => T): T {
  db.exec(`BEGIN ${how}`);
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Seals what is not sealed yet, when there is a key. `openDb` calls it after migrating.
 *
 * The first time that is everything. Later it is what a migration wrote, or a release from before
 * the sealing that was started on this file in between.
 */
export function settleDataKey(db: Db, key: Buffer | null, backupDir?: string): void {
  if (key === null) return;
  const s = sealer(key);
  if (readState(db) === undefined || sum(countValues(db), "plain") > 0) {
    const twins: string[] = [];
    const { first, n, before } = locked(db, "IMMEDIATE", () => {
      // Again, now that nobody else can write: another process may have sealed it meanwhile.
      const first = !checkDataKey(db, key);
      const before = countValues(db);
      const n = rewrite(db, (value, same) => {
        // Before the first sealing this can be something a person typed; afterwards it is sealed.
        if (value.startsWith(SEALED) && (!first || opens(s, value))) return null;
        return close(s, value, same);
      }, { onTwin: (where) => twins.push(where) });
      if (first) db.prepare("INSERT INTO data_key (id, key_check, sealed_at) VALUES (1, ?, ?)").run(s.seal(CHECK_TEXT), now());
      else if (n > 0) db.exec("UPDATE data_key SET cleaned_at = NULL");
      return { first, n, before };
    });
    // An older release ran on the sealed database and wrote, say, an account a second time.
    if (twins.length > 0) {
      console.error(`[db] not sealed, because the same value is already there sealed: ${twins.join("; ")}. One of the two rows has to go.`);
    }
    if (n > 0) console.log(
      `[db] sealed ${n} personal values (${listed(before, "plain")})`
        + (first ? `; backups made before this still hold them unsealed until they rotate out${backupDir ? `: ${backupDir}` : ""}` : ""),
    );
  }
  if (readState(db)?.cleaned_at === null) cleanFile(db);
}

/**
 * Builds the file anew, so that nothing of the old values is left in its free pages. A failure (a
 * full disk, another process reading) is said and tried again at the next start.
 */
function cleanFile(db: Db): void {
  try {
    db.exec("VACUUM");
    // With WASGEHT_JOURNAL=WAL the old pages are in the log beside the file as well.
    const wal = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
    if (wal?.busy) throw new Error("another process is reading the write-ahead log");
    db.prepare("UPDATE data_key SET cleaned_at = ?").run(now());
  } catch (err) {
    console.error(
      `[db] the values are sealed, but the file may still hold old copies of them in unused space; tried again at the next start: ${(err as Error).message}`,
    );
  }
}

/** Every value back in plain, and the database as if it had never been sealed. Returns how many. */
export function unsealAll(db: Db, key: Buffer, apply: boolean): number {
  const s = sealer(key);
  const run = (): number => {
    checkDataKey(db, key);
    const n = rewrite(db, (value) => (value.startsWith(SEALED) ? s.unseal(value) : null), { apply });
    if (apply) db.exec("DELETE FROM data_key");
    return n;
  };
  return apply ? locked(db, "EXCLUSIVE", run) : run();
}

/** Every value from one key to the next, and the old ones out of the file. Returns how many. */
export function rotateKey(db: Db, from: Buffer, to: Buffer, apply: boolean): number {
  const old = sealer(from);
  const next = sealer(to);
  const run = (): number => {
    checkDataKey(db, from);
    const n = rewrite(db, (value, same) => close(next, old.unseal(value), same), { apply });
    if (apply) {
      db.prepare("UPDATE data_key SET key_check = ?, sealed_at = ?, cleaned_at = NULL").run(next.seal(CHECK_TEXT), now());
    }
    return n;
  };
  if (!apply) return run();
  const n = locked(db, "EXCLUSIVE", run);
  cleanFile(db);
  return n;
}
