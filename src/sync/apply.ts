import type { Db } from "../db/index.ts";
import { tx } from "../db/index.ts";
import type { TableSpec } from "./tables.ts";
import { verifySchema } from "./tables.ts";
import type { WireRow, WireValue } from "./wire.ts";
import { decodeRow, digestRow, encodeValue, keyString, SyncRefused } from "./wire.ts";

/**
 * What a push does once it lands: the three operations the container performs on its corpus.
 *
 * THE TRANSACTION BOUNDARY IS ONE HTTP REQUEST, and that is a deliberate choice rather than a
 * shortcut. A single transaction spanning a 57 MB push would hold a write lock on the file the
 * app is serving from for as long as the upload takes — and this database runs in rollback-journal
 * mode, not WAL (see `db/index.ts`), where a writer blocks readers. The family opening the deck
 * during a push would get a busy timeout, which is a worse failure than a stale row.
 *
 * SO WHAT DOES A HALF-APPLIED PUSH LOOK LIKE? Every batch is all-or-nothing, every write is an
 * upsert on a stable key, and the tables are walked parents-first, so the corpus after an
 * interrupted push is internally consistent — foreign keys hold, nothing is half a row, no user
 * row was touched — and merely partly old. The visible worst case is an outing whose new
 * photograph has arrived but whose new summary has not, or a card that has lost its picture rows
 * a moment before it regains them. Both degrade to what the app already handles: a missing
 * rendition falls back to the remote URL, and a missing tag is a filter that matches less.
 *
 * Re-running finishes the job, and costs almost nothing: the census means the second run asks
 * only for what is still different.
 */

/**
 * How much of a table one push may remove before the server wants it said out loud.
 *
 * The removal step is driven entirely by what the client claims to hold, so a client bug that
 * queries the wrong database — an empty one, a fresh one, the wrong path — asks the container to
 * delete the corpus, and it would comply. Nothing else in this design catches that: an empty
 * census is a perfectly well-formed request.
 *
 * So a removal that is large in BOTH senses is refused, and the refusal names the number. The
 * client turns that into a sentence for the person at the keyboard and does it again with
 * `--force-prune` if that is genuinely what was meant. The floor keeps small tables — `tag` has
 * 31 rows — from tripping on ordinary churn.
 */
export const PRUNE_FLOOR = 50;
export const PRUNE_FRACTION = 0.2;

const quote = (id: string): string => `"${id}"`;

/** `WHERE <corpus filter>` or the empty string. Never anything from a request. */
const filterClause = (spec: TableSpec, joiner = "WHERE"): string =>
  spec.corpusFilter ? ` ${joiner} ${spec.corpusFilter}` : "";

/**
 * One census entry: the key values of a row, then the digest of the whole row.
 *
 * Parsed rather than trusted — arity against the spec, and every value through the wire decoder.
 */
export type CensusEntry = { key: WireRow; digest: string };

export function parseCensus(spec: TableSpec, raw: unknown): CensusEntry[] {
  if (!Array.isArray(raw)) throw new SyncRefused(400, "census must be an array");
  const width = spec.key.length;
  return raw.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== width + 1) {
      throw new SyncRefused(400, `a census entry must hold ${width} key value(s) and a digest`);
    }
    const digest = entry[width];
    if (typeof digest !== "string") throw new SyncRefused(400, "a census digest was not a string");
    return { key: decodeRow(entry.slice(0, width), width) as WireRow, digest };
  });
}

/** The bare key list the removal step takes. Same parsing, without the digest. */
export function parseKeys(spec: TableSpec, raw: unknown): WireRow[] {
  if (!Array.isArray(raw)) throw new SyncRefused(400, "keys must be an array");
  const width = spec.key.length;
  return raw.map((entry) => decodeRow(entry, width) as WireRow);
}

/**
 * What the container is missing or holds differently, and how much of it is surplus.
 *
 * Read-only on purpose. The plan step changes nothing, so a push that dies between planning and
 * sending has done nothing at all, and the answer to "what would this push do" is obtainable
 * without doing it.
 */
export function planTable(
  db: Db,
  spec: TableSpec,
  census: CensusEntry[],
): { needed: WireRow[]; surplus: number } {
  verifySchema(db);

  const cols = spec.columns.map(quote).join(", ");
  const sql = `SELECT ${cols} FROM ${quote(spec.name)}${filterClause(spec)}`;

  // Only the key and the digest are kept. Holding 46 000 whole `poi` rows to compare them would
  // cost tens of megabytes on a container that has better uses for them.
  const have = new Map<string, string>();
  for (const row of db.prepare(sql).iterate() as Iterable<Record<string, unknown>>) {
    const wire = spec.columns.map((c) => encodeValue(row[c]));
    const key = spec.key.map((k) => encodeValue(row[k]));
    have.set(keyString(key), digestRow(wire));
  }

  const needed: WireRow[] = [];
  const claimed = new Set<string>();
  for (const entry of census) {
    const k = keyString(entry.key);
    claimed.add(k);
    if (have.get(k) !== entry.digest) needed.push(entry.key);
  }

  let surplus = 0;
  for (const k of have.keys()) if (!claimed.has(k)) surplus += 1;

  return { needed, surplus };
}

/**
 * The upsert, built once from the spec and run over a batch inside one transaction.
 *
 * Every identifier in the statement is a constant from `tables.ts`. The request supplies values
 * and a table NAME that was already resolved to a spec; it never supplies a fragment of SQL.
 */
export function applyRows(db: Db, spec: TableSpec, rawRows: unknown): number {
  verifySchema(db);
  if (!Array.isArray(rawRows)) throw new SyncRefused(400, "rows must be an array");

  const width = spec.columns.length;
  const rows = rawRows.map((r) => decodeRow(r, width));
  if (rows.length === 0) return 0;

  const keySet = new Set(spec.key);
  const assignments = spec.columns
    .filter((c) => !keySet.has(c) || spec.set?.[c] !== undefined)
    .map((c) => `${quote(c)} = ${spec.set?.[c] ?? `excluded.${quote(c)}`}`);

  // A table that is nothing but its key — none today — would produce an empty SET, which SQLite
  // will not parse. DO NOTHING is the same outcome and does parse.
  const onConflict = assignments.length === 0
    ? `ON CONFLICT ${spec.conflict} DO NOTHING`
    : `ON CONFLICT ${spec.conflict} DO UPDATE SET ${assignments.join(", ")}`
      + (spec.updateWhere ? ` WHERE ${spec.updateWhere}` : "");

  const stmt = db.prepare(
    `INSERT INTO ${quote(spec.name)} (${spec.columns.map(quote).join(", ")})`
    + ` VALUES (${spec.columns.map(() => "?").join(", ")}) ${onConflict}`,
  );

  const makeRoom = spec.makeRoom ? db.prepare(spec.makeRoom) : null;
  const keyAt = spec.key.map((k) => spec.columns.indexOf(k));

  return tx(db, () => {
    for (const row of rows) {
      makeRoom?.run(...keyAt.map((i) => row[i] ?? null));
      stmt.run(...row);
    }
    return rows.length;
  });
}

/**
 * Remove what the laptop no longer holds — by deleting it, by retiring it, or not at all.
 *
 * The comparison runs through a temporary table rather than a giant `NOT IN (…)`, because the
 * census can carry 46 000 keys and because a compound key does not fit that shape at all. The
 * index on it is not an optimisation: without one this is a 46 000 x 46 000 scan.
 */
export function pruneTable(
  db: Db,
  spec: TableSpec,
  keys: WireRow[],
  opts: { force?: boolean; now?: string } = {},
): { removed: number; total: number } {
  verifySchema(db);
  if (spec.removal === "keep") return { removed: 0, total: 0 };

  const kcols = spec.key.map((_, i) => `k${i}`);
  const matches = kcols
    .map((k, i) => `c.${quote(k)} IS ${quote(spec.name)}.${quote(spec.key[i] as string)}`)
    .join(" AND ");
  const missing = `NOT EXISTS (SELECT 1 FROM temp.sync_census c WHERE ${matches})`;
  const extra = spec.removal === "retire" && spec.retire ? ` AND ${spec.retire.where}` : "";
  const where = `${spec.corpusFilter ? `${spec.corpusFilter} AND ` : ""}${missing}${extra}`;

  return tx(db, () => {
    db.exec("DROP TABLE IF EXISTS temp.sync_census");
    db.exec(`CREATE TEMP TABLE sync_census (${kcols.map(quote).join(", ")})`);
    try {
      const ins = db.prepare(
        `INSERT INTO temp.sync_census (${kcols.map(quote).join(", ")})`
        + ` VALUES (${kcols.map(() => "?").join(", ")})`,
      );
      for (const k of keys) ins.run(...(k as Array<null | number | string>));
      db.exec(`CREATE INDEX temp.sync_census_key ON sync_census (${kcols.map(quote).join(", ")})`);

      const total = (db
        .prepare(`SELECT COUNT(*) AS n FROM ${quote(spec.name)}${filterClause(spec)}`)
        .get() as { n: number }).n;
      const doomed = (db
        .prepare(`SELECT COUNT(*) AS n FROM ${quote(spec.name)} WHERE ${where}`)
        .get() as { n: number }).n;

      if (!opts.force && doomed > PRUNE_FLOOR && doomed > total * PRUNE_FRACTION) {
        throw new SyncRefused(
          409,
          `refusing to remove ${doomed} of ${total} rows from ${spec.name} without --force-prune`,
          { table: spec.name, wouldRemove: doomed, total },
        );
      }

      if (doomed === 0) return { removed: 0, total };

      if (spec.removal === "retire" && spec.retire) {
        db.prepare(`UPDATE ${quote(spec.name)} SET ${spec.retire.set} WHERE ${where}`)
          .run(opts.now ?? new Date().toISOString());
      } else {
        db.prepare(`DELETE FROM ${quote(spec.name)} WHERE ${where}`).run();
      }
      return { removed: doomed, total };
    } finally {
      // Inside the transaction, so a rollback undoes the DDL too. Left behind, the table would
      // be found by the next request on this connection and silently believed.
      db.exec("DROP TABLE IF EXISTS temp.sync_census");
    }
  });
}

/** The digest of one row as the client will compute it. Exported so the client cannot drift. */
export function rowDigest(spec: TableSpec, row: Record<string, unknown>): string {
  return digestRow(spec.columns.map((c) => encodeValue(row[c])));
}

/** The key of one row, in the spec's key order, as wire values. */
export function rowKey(spec: TableSpec, row: Record<string, unknown>): WireValue[] {
  return spec.key.map((k) => encodeValue(row[k]));
}
