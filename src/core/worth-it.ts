import type { Db } from "../db/index.ts";
import { favouriteIds, listOutings, type OutingFilter, type OutingSummary } from "./outings.ts";
import type { WeatherReading } from "./weather.ts";

/**
 * "Lohnt sich heute" — `GET /api/outings?order=worth_it`, the wall tablet's ranked list.
 *
 * A score per place from what the app already holds, nothing stored and nothing asked of a
 * model: endorsement, novelty, the household's favourites, the drive, and how the place fits
 * today's weather. The filters of `listOutings` still decide WHICH places qualify; this only
 * decides their order, and names the one factor that lifted each place most as a German tag
 * the tablet can show as it is. See `docs/deployment.md`, "order=worth_it".
 *
 * WHY `outing_facts.indoor` AND NOT `weather_dependent` ALONE. `weather_dependent` is written by
 * nothing and reads 0 on every row (migration 0009 says why), so on its own it would call every
 * forest playground rain-proof. `indoor` is the three-state fact a source asserts: 1 under a
 * roof, 0 open air, NULL nobody knows. NULL — most of the corpus — moves nothing in either
 * direction, because a rule that cannot tell a roof from no roof must decline both (ADR 0002).
 * `weather_dependent = 1` still counts as open air, so the day a stage sets it, it contributes.
 */

// ───────────────────────────────────────────────────────────────────────── the weights

/** Per point of endorsement (0–10): the main defence against a dud, so it carries the most. */
const ENDORSEMENT_PER_POINT = 1;
/** Never visited: discovery is the product, so a new place outranks an equal known one. */
const NEVER_VISITED_BONUS = 4;
/** A visited place earns back up to this much as its last visit recedes, below a new one. */
const LONG_AGO_MAX_BONUS = 3;
/** Days after which a visit counts as long ago in full; the bonus grows linearly until then. */
const LONG_AGO_FULL_DAYS = 365;
/** On the household's Favoriten list: a place the family chose to keep, above mere novelty. */
const FAVOURITE_BONUS = 5;
/** Per minute of drive: an hour costs 6, so a near place beats an equal far one, not a better one. */
const DRIVE_COST_PER_MINUTE = 0.1;
/** A place with no drive time is ranked as if it were at the edge of the hour. */
const UNKNOWN_DRIVE_MINUTES = 60;
/** Under a roof on a wet or dark day: the rainy-day answer, the strongest reason of the day. */
const INDOOR_BAD_DAY_BONUS = 6;
/** Open air on a wet or dark day: sinks below an equal place with no recorded roof. */
const OUTDOOR_BAD_DAY_PENALTY = 8;
/** Open air on a positively dry day with light left: a nudge, never above novelty. */
const OUTDOOR_FINE_DAY_BONUS = 2;
/** Rain starting within this many hours makes today a bad day for open air. */
const RAIN_SOON_HOURS = 3;
/** Sunset within this many hours (or already past) does too: no outing fits in before dark. */
const DARK_SOON_HOURS = 2;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ─────────────────────────────────────────────────────────────────────────── the shape

/** What the tablet shows next to a place, as it is. */
export type WorthItReason = "drinnen warm" | "Favorit" | "Neu für euch" | "draußen";

/** The part of the weather reading the ranking reads. */
export type WorthItWeather = Pick<WeatherReading, "rain_outlook" | "wet_from" | "daylight" | "stale">;

/**
 * `bad`: wet now, rain soon or dark soon. `fine`: the cache positively says dry for the rest of
 * the day and there is light left. `neutral`: anything else, including a reading too thin to say.
 */
export type WorthItDay = "bad" | "fine" | "neutral";

/** The facts about one place the score reads. */
export type WorthItPlace = Pick<OutingSummary, "endorsement" | "visits" | "last_visit" | "drive_minutes" | "weather_dependent"> & {
  /** `outing_facts.indoor`: 1 under a roof, 0 open air, null unknown. */
  indoor: number | null;
  favourite: boolean;
};

export type WorthItItem = OutingSummary & { reason: WorthItReason | null };

// ─────────────────────────────────────────────────────────────────────────── the rules

export function worthItDay(weather: WorthItWeather, now: Date): WorthItDay {
  const t = now.getTime();
  // A stale reading is the last one before Bright Sky went quiet: its rain may be long over, so
  // only the daylight window (local arithmetic, never stale) is read from it.
  const rain = weather.stale ? "unknown" : weather.rain_outlook;
  if (rain === "wet_now") return "bad";
  if (rain === "wet_later") {
    // An instant we cannot read is treated as soon: open air sinking is the careful direction.
    const at = weather.wet_from ? Date.parse(weather.wet_from.at) : Number.NaN;
    if (Number.isNaN(at) || at - t <= RAIN_SOON_HOURS * HOUR_MS) return "bad";
  }
  const sunset = weather.daylight ? Date.parse(weather.daylight.sunset) : Number.NaN;
  if (!Number.isNaN(sunset) && sunset - t <= DARK_SOON_HOURS * HOUR_MS) return "bad";
  if (rain === "dry" && !Number.isNaN(sunset)) return "fine";
  return "neutral";
}

/** The score of one place today, and the tag of the factor that lifted it most (or null). */
export function scoreWorthIt(
  place: WorthItPlace,
  day: WorthItDay,
  now: Date,
): { score: number; reason: WorthItReason | null } {
  let novelty = 0;
  if (place.visits === 0) {
    novelty = NEVER_VISITED_BONUS;
  } else if (place.last_visit !== null) {
    // The day only: a visit written with a time of day must still age.
    const last = Date.parse(`${place.last_visit.slice(0, 10)}T12:00:00Z`);
    if (!Number.isNaN(last)) {
      const days = Math.max(0, (now.getTime() - last) / DAY_MS);
      novelty = LONG_AGO_MAX_BONUS * Math.min(1, days / LONG_AGO_FULL_DAYS);
    }
  }
  const favourite = place.favourite ? FAVOURITE_BONUS : 0;
  const drive = -DRIVE_COST_PER_MINUTE * (place.drive_minutes ?? UNKNOWN_DRIVE_MINUTES);

  // `indoor = 1` wins over `weather_dependent`: a source saying "under a roof" is the stronger claim.
  const underRoof = place.indoor === 1;
  const openAir = !underRoof && (place.indoor === 0 || place.weather_dependent === 1);
  const indoorBonus = underRoof && day === "bad" ? INDOOR_BAD_DAY_BONUS : 0;
  const outdoor = openAir ? (day === "bad" ? -OUTDOOR_BAD_DAY_PENALTY : day === "fine" ? OUTDOOR_FINE_DAY_BONUS : 0) : 0;

  const score = ENDORSEMENT_PER_POINT * place.endorsement + novelty + favourite + drive + indoorBonus + outdoor;

  // Only the four factors that have a tag compete; ties go to the earlier one in this list.
  const tagged: Array<[number, WorthItReason]> = [
    [indoorBonus, "drinnen warm"],
    [favourite, "Favorit"],
    [place.visits === 0 ? novelty : 0, "Neu für euch"],
    [outdoor, "draußen"],
  ];
  let reason: WorthItReason | null = null;
  let best = 0;
  for (const [lift, tag] of tagged) {
    if (lift > best) {
      best = lift;
      reason = tag;
    }
  }
  return { score, reason };
}

// ─────────────────────────────────────────────────────────────────────────── the read

/** The cap `listOutings` puts on one read, so candidates are read in pages of this size. */
const CANDIDATES = 1000;
/** A page of the ranking when the caller names no `limit`, as `listOutings` does. */
const DEFAULT_LIMIT = 200;

/**
 * The places `filter` selects, snoozed ones always left out, in worth-it order, paged by its
 * `limit` and `offset`. Every candidate is scored, so the page is a page of the ranking and not
 * a ranking of the nearest page. `total` counts the same set. With `q` or semantic `ids` the
 * search only decides which places qualify, as with `longest_ago`: its relevance order is not kept.
 */
export function listWorthIt(
  db: Db,
  userId: number,
  filter: OutingFilter,
  weather: WorthItWeather,
  now: Date,
): { items: WorthItItem[]; total: number } {
  const { order: _order, preserveIdOrder: _preserve, limit, offset, ...rest } = filter;
  const base: OutingFilter = { ...rest, includeSnoozed: false };
  const candidates: OutingSummary[] = [];
  for (;;) {
    const page = listOutings(db, userId, { ...base, limit: CANDIDATES, offset: candidates.length });
    candidates.push(...page);
    if (page.length < CANDIDATES) break;
  }

  const favourites = favouriteIds(db, userId);
  const indoorRows = db
    .prepare("SELECT outing_id, indoor FROM outing_facts WHERE indoor IS NOT NULL")
    .all() as Array<{ outing_id: number; indoor: number }>;
  const indoor = new Map(indoorRows.map((r) => [r.outing_id, r.indoor]));
  const day = worthItDay(weather, now);

  const scored = candidates.map((o) => {
    const { score, reason } = scoreWorthIt(
      { ...o, indoor: indoor.get(o.id) ?? null, favourite: favourites.has(o.id) },
      day,
      now,
    );
    return { item: { ...o, reason }, score };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score
      || (a.item.drive_minutes ?? Infinity) - (b.item.drive_minutes ?? Infinity)
      || a.item.id - b.item.id,
  );

  // Clamped the way SQL's LIMIT/OFFSET would be used: a negative offset must not count from the end.
  const from = Math.max(0, Math.trunc(offset ?? 0));
  const size = Math.min(Math.max(0, Math.trunc(limit ?? DEFAULT_LIMIT)), CANDIDATES);
  return { items: scored.slice(from, from + size).map((s) => s.item), total: candidates.length };
}
