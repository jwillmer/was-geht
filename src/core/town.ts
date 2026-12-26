import type { Db } from "../db/index.ts";
import { normalizeName } from "../lib/geo.ts";

/**
 * The `town=` filter: which of the place names a table holds the caller meant.
 *
 * A town is matched as whole words of the normalised name, the same casefolding `name_norm`
 * uses, so `Tübingen`, `tuebingen` and `TUEBINGEN` are one town, and `Eningen` finds
 * `Eningen unter Achalm` without `lingen` finding `Reutlingen`.
 *
 * The comparison runs in JavaScript over the DISTINCT names, not over the rows: a few hundred
 * municipalities rather than thousands of places, and the query that follows is a plain
 * `IN (…)` on the column. SQLite's own `lower()` folds ASCII only, so doing it in SQL would
 * either miss the umlauts or need a second copy of the normalisation that could drift.
 */

/** Longest `town=` the API accepts. Real names are well under it. */
export const MAX_TOWN_LENGTH = 60;

/** Whether `value` names `town`, as whole words after normalisation. */
export function namesTown(value: string, town: string): boolean {
  const t = normalizeName(town);
  if (t === "") return false;
  return ` ${normalizeName(value)} `.includes(` ${t} `);
}

/**
 * Words that are part of many town names and name none on their own: `Bad` would return every
 * spa town, `Weil`'s neighbours share `im` and `der`. Asked alone they match only exactly.
 */
const GENERIC_WORDS: ReadonlySet<string> = new Set(["bad", "sankt", "st", "ob", "unter", "der", "im", "am", "an"]);

/**
 * The distinct values one query returns that name `town`. `sql` must select one text column
 * called `v`; it is trusted SQL from this codebase, never caller input.
 *
 * A value that IS the town wins outright: `Weil` means Weil, not Weil der Stadt and Weil im
 * Schönbuch as well. Only when no value is exactly the town are whole words matched, and then
 * only for at least three letters that are not a generic word, so `Eningen` still finds
 * `Eningen unter Achalm` and `Bad` finds nothing.
 */
export function townValues(db: Db, sql: string, town: string): string[] {
  const t = normalizeName(town);
  if (t === "") return [];
  const values = (db.prepare(sql).all() as Array<{ v: string | null }>).flatMap((r) =>
    r.v !== null ? [r.v] : [],
  );
  const exact = values.filter((v) => normalizeName(v) === t);
  if (exact.length > 0) return exact;
  if (t.length < 3 || GENERIC_WORDS.has(t)) return [];
  return values.filter((v) => namesTown(v, t));
}

/** `col IN (?, …)` for the values, or a predicate that matches nothing when there are none. */
export function inList<T extends string | number>(
  col: string,
  values: readonly T[],
): { sql: string; params: T[] } {
  if (values.length === 0) return { sql: "0", params: [] };
  return { sql: `${col} IN (${values.map(() => "?").join(", ")})`, params: [...values] };
}

/**
 * Whether an address or a title names the town already, as words of its own: "Schulmensa" does not
 * name Ulm, and "Beurener Straße" does not name Beuren.
 */
export const mentionsTown = (text: string, town: string): boolean =>
  ` ${normalizeName(text)} `.includes(` ${normalizeName(town)} `);
