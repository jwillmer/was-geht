/**
 * An example household, the one a fresh database starts with. The names are invented.
 *
 * This file is no longer the live roster. The household lives in the `person` table now
 * (migration 0006) and is read through core/people.ts, because it became editable and two
 * phones have to agree about it. What stays here is where that table's seed came from and
 * why it is shaped the way it is — an age stated as true on a given day, aged forward, which
 * is what became a birth year in the database.
 *
 * Keeping it costs one file and answers the question a future reader will actually ask:
 * where did 2024, 2022 and 2019 come from, and how precise are they? To within a year, and
 * no more, because a year is all the app ever asks for.
 */

export type Kid = {
  name: string;
  /** Age in whole years on 2026-08-30, the day it was stated. */
  ageAsOf: number;
};

/** Seeded into `person` by migration 0006 as 2026 minus the age: 2024, 2022, 2019. */
export const KIDS: readonly Kid[] = [
  { name: "Emma", ageAsOf: 2 },
  { name: "Ben", ageAsOf: 4 },
  { name: "Paul", ageAsOf: 7 },
];

/**
 * Whether an outing's stated age range covers everyone coming.
 *
 * `null` means the range is unknown, which is not the same as unsuitable — most outings
 * have no age facts at all, and hiding them would empty the app. Callers decide what to do
 * with the uncertainty; only an explicit contradiction returns false.
 *
 * The ages are passed in rather than read from here, because who is coming is now a
 * question only the database can answer: `kidAgesFrom(db)` in core/people.ts. With nobody
 * to check against — an outing for the grown-ups — the answer is again null.
 */
export function suitsEveryone(
  facts: { age_min?: number | null; age_max?: number | null } | null,
  ages: readonly number[],
): boolean | null {
  if (!facts || ages.length === 0) return null;
  const { age_min, age_max } = facts;
  if (age_min == null && age_max == null) return null;
  if (age_min != null && age_min > Math.min(...ages)) return false;
  if (age_max != null && age_max < Math.max(...ages)) return false;
  return true;
}

/**
 * The youngest child was one year old when this was written, which is younger than the 3-10
 * band the corpus was gathered for. A place that is fine for a six-year-old can be
 * impossible with a pushchair and unsafe on an unfenced ledge, so these two facts carry more
 * weight than their size suggests: they are the difference between the whole family going
 * and half of it going. That is why `stroller_ok` and `carrier_needed` are the two facts the
 * app asks about first.
 */
export const HAS_TODDLER = true;
