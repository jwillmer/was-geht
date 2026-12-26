import type { Db } from "../db/index.ts";
import { nowIso, tx } from "../db/index.ts";
import { HOUSEHOLD_OF } from "./household.ts";

/**
 * Facts the family answered by hand.
 *
 * This is the other half of ADR 0002. The pipeline refuses to invent whether a place works
 * with a pushchair, so most of these are NULL and the app asks instead — and the answer that
 * comes back is the only trustworthy source we will ever have for it.
 *
 * AN ANSWER IS ONE PERSON'S, AND IT IS AN OVERLAY. `outing_facts` is evidence about a place:
 * a changing table either exists or it does not, so what the pipeline derived stays there,
 * global, one row per outing. What a signed-in person answers goes into `user_outing_facts`
 * instead — one row per user, outing and field — and is read on top of the global row for
 * that viewer and nobody else. A test account can therefore answer freely without editing
 * what the household believes, and the household's answers are not a test account's to see.
 *
 * WHY THIS NO LONGER STAMPS `outing.field_layers`. That stamp is what stops a re-sync
 * overwriting a human answer, and `outing` is corpus: stamping it would let one account
 * freeze a field for everybody. It is not needed any more either, because the answer now
 * lives in a table the pipeline does not write and cannot reach — the protection is
 * structural rather than a flag somebody has to keep checking. Stamps written before this
 * change stay where they are and are still honoured. What a viewer answered is reported back
 * to them AS a `human` layer (see `layersWith`), so the interface reads exactly as it did.
 *
 * Clearing a field is an explicit, supported answer ("we do not actually know"): the overlay
 * row is deleted, and the viewer falls back to whatever a source asserted — which is the
 * honest thing to show rather than a NULL that hides it.
 */

/** Only these are writable by hand, and only as these types. */
const WRITABLE = {
  age_min: "int",
  age_max: "int",
  duration_minutes: "int",
  stroller_ok: "bool",
  carrier_needed: "bool",
  toilets: "bool",
  changing_table: "bool",
  food_onsite: "bool",
  picnic_ok: "bool",
  bbq_ok: "bool",
  shade: "bool",
  cost_adult_cents: "int",
  cost_child_cents: "int",
  cost_note: "text",
  opening_hours: "text",
} as const;

export type WritableFact = keyof typeof WRITABLE;

export const WRITABLE_FACTS = Object.keys(WRITABLE) as WritableFact[];

export type FactsPatch = Partial<Record<WritableFact, unknown>>;

export type FactsResult = {
  updated: WritableFact[];
  cleared: WritableFact[];
  rejected: Array<{ field: string; why: string }>;
};

function coerce(kind: (typeof WRITABLE)[WritableFact], value: unknown): number | string | null {
  if (value === null || value === "") return null;
  if (kind === "bool") {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value === 1 || value === 0 || value === "1" || value === "0") return Number(value);
    if (value === "yes" || value === "ja") return 1;
    if (value === "no" || value === "nein") return 0;
    throw new Error("expected true/false");
  }
  if (kind === "int") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error("expected a number");
    if (n < 0) throw new Error("must not be negative");
    return Math.round(n);
  }
  const text = String(value).trim();
  if (text.length > 500) throw new Error("too long");
  return text.length === 0 ? null : text;
}

/**
 * The value `field` would be stored as, by the same rules `setFacts` writes by: null for a
 * value that clears the field, and a thrown Error (with the reason) for one it refuses.
 * Throws as well for a field that is not writable.
 */
export function coerceFact(field: string, value: unknown): number | string | null {
  const kind = WRITABLE[field as WritableFact];
  if (!kind) throw new Error("not a writable fact");
  return coerce(kind, value);
}

/**
 * `ageMs` is how long ago the person answered, for an answer that waited on a phone without a
 * signal: it does not replace a later one. An age and not a time, because a phone's clock may be
 * wrong. What is no age, or would lie in the future, counts as just now.
 */
export function setFacts(
  db: Db,
  userId: number,
  outingId: number,
  patch: FactsPatch,
  ageMs?: unknown,
): FactsResult {
  const result: FactsResult = { updated: [], cleared: [], rejected: [] };
  const values: Record<string, number | string | null> = {};

  for (const [field, raw] of Object.entries(patch)) {
    const kind = WRITABLE[field as WritableFact];
    if (!kind) {
      result.rejected.push({ field, why: "not a writable fact" });
      continue;
    }
    try {
      const value = coerce(kind, raw);
      values[field] = value;
      (value === null ? result.cleared : result.updated).push(field as WritableFact);
    } catch (err) {
      result.rejected.push({ field, why: (err as Error).message });
    }
  }

  if (result.updated.length === 0 && result.cleared.length === 0) return result;

  const now = nowIso();
  const age = typeof ageMs === "number" && ageMs > 0 ? Math.min(ageMs, Date.parse(now)) : 0;
  const at = new Date(Date.parse(now) - age).toISOString();
  tx(db, () => {
    const write = db.prepare(
      `INSERT INTO user_outing_facts (user_id, household_id, outing_id, field, value, answered_at)
       VALUES (?, ${HOUSEHOLD_OF}, ?, ?, ?, ?)
       ON CONFLICT(household_id, outing_id, field) DO UPDATE SET
         value = excluded.value, answered_at = excluded.answered_at, user_id = excluded.user_id
       ${at === now ? "" : "WHERE excluded.answered_at >= user_outing_facts.answered_at"}`,
    );
    for (const field of result.updated) write.run(userId, userId, outingId, field, String(values[field]), at);

    const forget = db.prepare(
      `DELETE FROM user_outing_facts WHERE household_id = ${HOUSEHOLD_OF} AND outing_id = ? AND field = ?
         ${at === now ? "" : "AND answered_at <= ?"}`,
    );
    for (const field of result.cleared) forget.run(userId, outingId, field, ...(at === now ? [] : [at]));
  });

  return result;
}

/** One value out of the overlay, back in the type the column would have had. */
function decode(field: string, value: string): number | string | null {
  const kind = WRITABLE[field as WritableFact];
  if (kind === undefined) return null; // a field this build no longer writes
  if (kind === "text") return value;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * What one viewer's household has answered about one outing (migration 0028: an answer is
 * the household's, whoever of them gave it; `user_id` is who answered last).
 *
 * Keys are column names of `outing_facts`, so the caller can spread this straight over the
 * global row and get the answer this person is owed.
 */
export function userFacts(
  db: Db,
  userId: number,
  outingId: number,
): Record<string, number | string> {
  const rows = db
    .prepare(`SELECT field, value FROM user_outing_facts WHERE household_id = ${HOUSEHOLD_OF} AND outing_id = ?`)
    .all(userId, outingId) as Array<{ field: string; value: string }>;
  return decodeFacts(rows);
}

/**
 * The same, from the `json_group_object(field, value)` a list query can fetch per row.
 *
 * The deck reads one hundred and twenty outings at a time and cannot afford a statement each,
 * so the overlay travels with the row as a small JSON object and is unpacked here — by the
 * module that owns the type table, so there is still only one place that knows a `shade` is
 * a number and a `cost_note` is not.
 */
export function decodeFactsJson(raw: unknown): Record<string, number | string> {
  if (typeof raw !== "string" || raw === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A malformed overlay must not cost the family the card; it only means their own answers
    // are missing from it until the next read.
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return decodeFacts(
    Object.entries(parsed as Record<string, unknown>).map(([field, value]) => ({
      field,
      value: String(value),
    })),
  );
}

function decodeFacts(rows: Array<{ field: string; value: string }>): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  for (const r of rows) {
    const value = decode(r.field, r.value);
    if (value !== null) out[r.field] = value;
  }
  return out;
}

/**
 * The field layers as this viewer should see them: whatever the corpus recorded, plus their
 * own answers marked `human`.
 *
 * Their own answers come last and win. That is the point of an overlay — if the pipeline has
 * since written the same field, the person who stood in front of the place still sees theirs.
 */
export function layersWith(
  layers: Record<string, string>,
  overlay: Record<string, number | string>,
): Record<string, string> {
  const merged = { ...layers };
  for (const field of Object.keys(overlay)) merged[field] = "human";
  return merged;
}
