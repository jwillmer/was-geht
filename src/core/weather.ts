import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { ENINGEN } from "../lib/geo.ts";
import { USER_AGENT } from "../lib/http.ts";
import { solarEvents } from "../lib/sun.ts";
import { hhmm, instantOf, localDay, TIME_ZONE } from "./time.ts";

/**
 * The weather line in the header, from a real source.
 *
 * THE SOURCE. Bright Sky (https://brightsky.dev), an MIT-licensed public API over Deutscher
 * Wetterdienst open data. No key, no registration, no account, and the nearest reporting
 * station is a few kilometres away. Two calls answer everything the header needs:
 * `/current_weather` for the observation and `/weather` for the hourly rows of the day.
 *
 * WHY THIS FILE IS ALLOWED TO EXIST AT ALL, given ADR 0002. Until now the header showed only
 * daylight, computed from Meeus arithmetic, and `public/js/sun.js` says in its own header
 * that weather is deliberately absent because "a plausible-looking `trocken bis 15 Uhr` would
 * be exactly the kind of confident fiction ADR 0002 forbids". That reasoning is untouched.
 * What changed is that there is now a source that ASSERTS it: every number below is copied
 * from DWD's own observation or forecast, and every sentence is assembled from those numbers
 * by the code in this file. No model is involved anywhere in this path.
 *
 * SO THE WHOLE FILE IS BUILT AROUND DECLINING. Any field Bright Sky does not state comes back
 * null, three separate `null`s that mean different things are kept apart rather than collapsed
 * (see `rain_outlook`), and when the upstream is unreachable the app serves the last reading
 * LABELLED AS OLD, or nothing at all with a reason. There is no branch in which a forecast is
 * synthesised, extrapolated from the season, or filled in from the previous day.
 *
 * IS THIS AN UPSTREAM IN THE `UPSTREAMS_OF` SENSE? No, and deliberately so. That machinery
 * (`src/pipeline/run.ts`, `src/pipeline/lanes.ts`) stops two long-running pipeline STAGES from
 * putting two clients on one rate-limited service for three hours at a time. This is a read on
 * the request path: it opens no `pipeline_run` row, makes at most two requests an hour behind
 * a cache, and no pipeline stage touches Bright Sky. Giving it a lane lock would mean the
 * header could not render while a harvest was running, which is the opposite of the point.
 */

// ─────────────────────────────────────────────────────────────────────── the shape

/** One of the icon names Bright Sky publishes. The set is OPEN — see `knownIcon`. */
const KNOWN_ICONS = new Set([
  "clear-day",
  "clear-night",
  "partly-cloudy-day",
  "partly-cloudy-night",
  "cloudy",
  "fog",
  "rain",
  "sleet",
  "snow",
  "hail",
  "thunderstorm",
  "wind",
]);

/**
 * What the sky is going to do for the rest of today, as four states that must not be merged.
 *
 * `dry_until: null` on its own is ambiguous in exactly the way ADR 0002 warns about: it is
 * the answer both when the whole remaining day is dry AND when the rows are too thin to say.
 * Those send a family out of the door and keep it in, so they get different names.
 *
 *   `dry`       — every remaining hour today positively says dry.
 *   `wet_later` — dry now, and the first wet hour is `dry_until` / `wet_from.time`.
 *   `wet_now`   — the hour we are in is already wet.
 *   `unknown`   — a row before the first wet hour states nothing usable, or there are no
 *                 rows left for today. We do not know, and saying "dry" would be a guess.
 */
export type RainOutlook = "dry" | "wet_later" | "wet_now" | "unknown";

export type WetFrom = {
  /** `18:00`, Berlin wall clock. */
  time: string;
  /** The full upstream timestamp of that hour, for anything that needs the instant. */
  at: string;
  /** `Regen`, `Schnee`, `Gewitter`… or `Niederschlag` when the source did not say which. */
  kind: string;
  /**
   * `Westen`, `Nordwesten`… or null. Null is the normal answer and the UI must simply omit
   * the phrase — see `arrivalDirection` for the three things that have to hold before a
   * direction is claimed.
   */
  direction: string | null;
};

export type WeatherStation = {
  /** Verbatim from Bright Sky, including its truncations (`REUTLINGEN-BETZING.`). */
  name: string;
  distance_km: number | null;
  dwd_station_id: string | null;
  role: "observation" | "forecast";
};

/** DWD open data requires the source be named wherever the data is shown. */
export type WeatherAttribution = {
  provider: string;
  via: string;
  stations: WeatherStation[];
  /** One ready-made German line, so a caller cannot forget half the credit. */
  text: string;
};

export type WeatherReading = {
  /** When the payload behind this answer was retrieved, or null when there is no payload. */
  fetched_at: string | null;
  /** True when the upstream could not be reached and this is the last reading we held. */
  stale: boolean;
  source: "brightsky";
  /** Why fields are null, in English, for the log. Null when nothing went wrong. */
  reason: string | null;

  temperature_now: number | null;
  /** The coarse DWD enum: `dry`, `rain`, `sleet`, `snow`, `hail`, `thunderstorm`, `fog`. */
  condition_now: string | null;
  /** A `KNOWN_ICONS` name, or null — including when the upstream sent one we do not know. */
  icon_now: string | null;
  observed_at: string | null;

  /** Over the DAYLIGHT hours only. The 03:00 low is not what anyone is asking about. */
  temperature_min: number | null;
  temperature_max: number | null;
  /** The window those two were taken over. Local arithmetic, so it survives an outage. */
  daylight: { sunrise: string; sunset: string } | null;

  rain_outlook: RainOutlook;
  /** `18:00` — dry from now until then. Null unless `rain_outlook` is `wet_later`. */
  dry_until: string | null;
  wet_from: WetFrom | null;

  /** One German sentence, assembled from the numbers above. Null when they are too thin. */
  headline: string | null;
  attribution: WeatherAttribution | null;
};

// ─────────────────────────────────────────────────────────── what counts as a wet hour

/**
 * WHICH FIELDS DECIDE "IS IT GOING TO RAIN ON US", AND WHY THOSE.
 *
 * Bright Sky gives three signals per hour and each can be null on any row, including all
 * three at once. `condition` is a coarse enum, `precipitation` is millimetres in that hour,
 * and `precipitation_probability` is a percentage that observation rows never carry at all —
 * every historical row measured here has it null, so reading null as zero would silently
 * declare every past hour dry.
 *
 * An hour is WET when ANY of these holds, because they are three partial views of one thing
 * and a family gets wet if any of them is right:
 *
 *   - `precipitation >= 0.2` mm. DWD reports to 0.1 mm, and 0.1 mm in an hour is the trace
 *     that dampens a bench. 0.2 is the smallest amount that is unambiguously more than that
 *     and is worth changing a plan over.
 *   - `precipitation_probability >= 50`. At even odds or better, "es regnet ab 16 Uhr" is
 *     more likely true than not, which is the weakest claim a sentence like that may rest on.
 *     Below 50 we say nothing rather than cancelling an afternoon on a one-in-three chance.
 *   - `condition` in the wet set. This is DWD's own word for the hour and it is sometimes the
 *     ONLY one that fires: on 18 August the 18:00 row read `condition: rain` with
 *     `precipitation: 0` and `precipitation_probability: null`, and it rained from 19:00.
 *     Ignoring the source's own statement to trust a zero would have been confidently wrong
 *     in the one direction this project cannot afford.
 *
 * An hour is DRY only when at least one field POSITIVELY says so. When all three are null the
 * hour is UNKNOWN, and unknown never becomes dry: a rule that cannot tell the two apart must
 * decline both (ADR 0002).
 */
const WET_MM = 0.2;
const WET_PROBABILITY = 50;
const WET_CONDITIONS = new Set(["rain", "sleet", "snow", "hail", "thunderstorm"]);
/** `fog` is unpleasant and it is not precipitation. It says the hour is dry. */
const DRY_CONDITIONS = new Set(["dry", "fog"]);

const KIND_OF_CONDITION: Record<string, string> = {
  rain: "Regen",
  sleet: "Schneeregen",
  snow: "Schnee",
  hail: "Hagel",
  thunderstorm: "Gewitter",
};

export type Wetness = "wet" | "dry" | "unknown";

export function hourWetness(hour: {
  precipitation: number | null;
  precipitation_probability: number | null;
  condition: string | null;
}): Wetness {
  const { precipitation: mm, precipitation_probability: pp, condition } = hour;

  if (mm !== null && mm >= WET_MM) return "wet";
  if (pp !== null && pp >= WET_PROBABILITY) return "wet";
  if (condition !== null && WET_CONDITIONS.has(condition)) return "wet";

  // Below the thresholds is only "dry" if a field was actually there to be below them.
  if (condition !== null && DRY_CONDITIONS.has(condition)) return "dry";
  if (mm !== null || pp !== null) return "dry";

  // Includes a condition string we have never seen: an open enum degrades to "we do not
  // know", never to "fine, go out".
  return "unknown";
}

/**
 * Where a shower is arriving from, or null.
 *
 * `wind_direction` is the bearing the wind comes FROM, in degrees, which is exactly what
 * "von Westen" states. Three things have to hold before we print it, because a single
 * instantaneous bearing on a calm hour is not evidence of anything:
 *
 *   1. the wet hour has a direction at all,
 *   2. its wind is at least `MIN_CARRYING_WIND` km/h — a still hour carries nothing, and its
 *      bearing is noise,
 *   3. the hour BEFORE it agrees within 45°, so the flow was already established rather than
 *      being a one-row swing.
 *
 * Fail any of them and the caller omits the phrase entirely. "Ab 16 Uhr Schauer" is a true
 * sentence; "Ab 16 Uhr Schauer von Westen" with an invented direction is the sort of detail
 * that makes the whole card look authoritative when it is not.
 */
const MIN_CARRYING_WIND = 5;
const AGREE_WITHIN_DEG = 45;

const COMPASS = [
  "Norden",
  "Nordosten",
  "Osten",
  "Südosten",
  "Süden",
  "Südwesten",
  "Westen",
  "Nordwesten",
] as const;

export function compassLabel(degrees: number): string {
  // 45° buckets; 337.5–22.5 wraps back to Norden.
  const bearing = (((degrees % 360) + 360) % 360) / 45;
  return COMPASS[Math.round(bearing) % 8]!;
}

/** The smaller of the two ways round the circle between two bearings, in degrees. */
const angleGap = (a: number, b: number): number => {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
};

export function arrivalDirection(
  wet: { wind_direction: number | null; wind_speed: number | null },
  previous: { wind_direction: number | null } | null,
): string | null {
  if (wet.wind_direction === null) return null;
  if (wet.wind_speed === null || wet.wind_speed < MIN_CARRYING_WIND) return null;
  if (previous === null || previous.wind_direction === null) return null;
  if (angleGap(wet.wind_direction, previous.wind_direction) > AGREE_WITHIN_DEG) return null;
  return compassLabel(wet.wind_direction);
}

// ────────────────────────────────────────────────────────────── reading the upstream

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** One hourly row, reduced to the fields we use, every one of them nullable. */
type Hour = {
  at: Date;
  timestamp: string;
  source_id: number | null;
  temperature: number | null;
  condition: string | null;
  icon: string | null;
  precipitation: number | null;
  precipitation_probability: number | null;
  cloud_cover: number | null;
  wind_speed: number | null;
  wind_direction: number | null;
};

type Source = {
  id: number | null;
  name: string | null;
  distance_m: number | null;
  dwd_station_id: string | null;
};

function readSources(payload: Record<string, unknown> | null): Source[] {
  const raw = payload?.["sources"];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s) => {
    const r = rec(s);
    if (!r) return [];
    return [
      {
        id: num(r["id"]),
        name: str(r["station_name"]),
        distance_m: num(r["distance"]),
        dwd_station_id: str(r["dwd_station_id"]),
      },
    ];
  });
}

function readHours(payload: Record<string, unknown> | null): Hour[] {
  const raw = payload?.["weather"];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((h) => {
    const r = rec(h);
    const timestamp = str(r?.["timestamp"]);
    if (!r || timestamp === null) return [];
    // Through the shared parser rather than `new Date(...)`. Bright Sky always sends an
    // offset because we always pass `tz`, so today this is the zoned branch every time — but
    // the assumption is the upstream's to break, and a naive timestamp read as UTC would
    // silently shift every hour of the forecast by one or two.
    const at = instantOf(timestamp);
    if (at === null) return [];
    return [
      {
        at,
        timestamp,
        source_id: num(r["source_id"]),
        temperature: num(r["temperature"]),
        condition: str(r["condition"]),
        icon: str(r["icon"]),
        precipitation: num(r["precipitation"]),
        precipitation_probability: num(r["precipitation_probability"]),
        cloud_cover: num(r["cloud_cover"]),
        wind_speed: num(r["wind_speed"]),
        wind_direction: num(r["wind_direction"]),
      },
    ];
  });
}

const knownIcon = (icon: string | null): string | null =>
  icon !== null && KNOWN_ICONS.has(icon) ? icon : null;

// ────────────────────────────────────────────────────────────────── time, in Berlin

const HOUR_MS = 3_600_000;

/** `18:00` -> `18 Uhr`, which is how the headline says it. */
const uhr = (time: string): string => `${Number(time.slice(0, 2))} Uhr`;

// ─────────────────────────────────────────────────────────────────── the derivation

export type DeriveInput = {
  /** The parsed `/current_weather` payload, or null when we have none. */
  current: unknown;
  /** The parsed `/weather` payload, or null when we have none. */
  forecast: unknown;
  now: Date;
  lat: number;
  lon: number;
};

export type Derived = Omit<WeatherReading, "fetched_at" | "stale" | "source"> & {
  reason: string | null;
};

/**
 * The hour instants the rest of today should still have, from the hour `now` falls in to the
 * last hour of the Berlin day.
 *
 * One definition, used twice on purpose: `deriveWeather` walks it to decide whether it may say
 * "dry", and the forecast cache asks whether a stored payload still covers it before calling
 * that payload fresh. Two separate notions of "covers the rest of today" would eventually
 * disagree, and the way they would disagree is a cached payload being served for a stretch of
 * day the header then has to decline on — the exact combination this whole area is about.
 *
 * Berlin sits a whole number of hours from UTC in both halves of the year, so flooring the
 * instant lands on a Berlin hour boundary on all 365 days, the 23- and 25-hour ones included.
 */
export function remainingHourInstants(now: Date, today: string): number[] {
  const out: number[] = [];
  for (
    let cursor = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
    localDay(new Date(cursor), TIME_ZONE) === today;
    cursor += HOUR_MS
  ) {
    out.push(cursor);
    // A guard rather than a possibility: a 25-hour day is 25 iterations, and an unbounded
    // loop here would hang the request path if `today` ever disagreed with `now`.
    if (out.length > 26) break;
  }
  return out;
}

/**
 * Everything the header shows, from two payloads and a clock. Pure: no database, no network,
 * no clock of its own — which is what makes the whole of this file testable offline against
 * captured responses.
 */
export function deriveWeather(input: DeriveInput): Derived {
  const { now, lat, lon } = input;
  const current = rec(input.current);
  const forecast = rec(input.forecast);
  const reasons: string[] = [];

  // ---- the observation
  const observation = rec(current?.["weather"]);
  const temperature_now = num(observation?.["temperature"]);
  const condition_now = str(observation?.["condition"]);
  const observed_at = str(observation?.["timestamp"]);
  const rawIcon = str(observation?.["icon"]);
  const icon_now = knownIcon(rawIcon);
  if (observation === null) reasons.push("no current observation available");
  else if (rawIcon !== null && icon_now === null) {
    // Not a failure: the set is open, the UI falls back to its neutral glyph, and the coarse
    // `condition_now` still says what is happening.
    reasons.push(`unrecognised icon '${rawIcon}' from the observation`);
  }

  // ---- today's hourly rows
  const today = localDay(now, TIME_ZONE);
  const allHours = readHours(forecast);
  const hours = allHours.filter((h) => localDay(h.at, TIME_ZONE) === today);
  if (forecast === null) reasons.push("no forecast available");
  else if (hours.length === 0) {
    // The signature of a cached payload from an earlier day being served after an outage.
    reasons.push("the forecast we hold covers no hours of today");
  }

  // ---- the daylight window, and the temperatures inside it
  //
  // Local arithmetic, so it is filled even when both payloads are missing: the header can
  // still say how long it stays light. Midday of the Berlin day is passed in because the
  // formula wants a date and the hour it is given moves sunset by seconds.
  const events = solarEvents(new Date(`${today}T12:00:00Z`), lat, lon);
  const daylight =
    events === null
      ? null
      : { sunrise: events.rise.toISOString(), sunset: events.set.toISOString() };

  // A row timestamped H describes the hour [H, H+1), so it counts as daylight when that
  // interval overlaps sunrise..sunset at all.
  const daylightHours =
    events === null
      ? []
      : hours.filter(
          (h) =>
            h.at.getTime() + HOUR_MS > events.rise.getTime() &&
            h.at.getTime() < events.set.getTime(),
        );

  const temps = daylightHours.map((h) => h.temperature).filter((t): t is number => t !== null);
  const temperature_min = temps.length > 0 ? Math.min(...temps) : null;
  const temperature_max = temps.length > 0 ? Math.max(...temps) : null;

  // ---- rain: walk the hours the rest of today SHOULD have, not the rows we happen to hold
  //
  // Driven by the clock rather than by the array, and that distinction is the whole point.
  // Iterating over whatever rows exist cannot tell "every remaining hour says dry" apart from
  // "we hold one row and it says dry", and it answered `dry` to both — the two-cases-it-cannot-
  // tell-apart failure ADR 0002 forbids. It was reachable: the forecast is cached by
  // (kind, coord) for an hour, so at 00:20 yesterday's payload is still within its TTL and
  // contains exactly ONE row for today, the 00:00 one that closes its `last_date` range. The
  // header said "Trocken." for the whole day on the evidence of a single midnight hour.
  //
  // So a MISSING hour is treated exactly like an hour that states nothing: both stop the walk
  // and both decline. `dry` is asserted only when the walk actually reaches tomorrow, which
  // also closes the interior-gap case — rows jumping 10:00 -> 20:00 no longer read as a dry
  // afternoon.
  const byHour = new Map(hours.map((h) => [h.at.getTime(), h]));
  /** The hour we are standing in — the one that makes a wet hour `wet_now` rather than later. */
  const startHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;

  let rain_outlook: RainOutlook = "unknown";
  let dry_until: string | null = null;
  let wet_from: WetFrom | null = null;

  let firstWet: Hour | null = null;
  let gap = false;
  let silent = false;
  let reachedTomorrow = false;

  reachedTomorrow = true;
  for (const cursor of remainingHourInstants(now, today)) {
    const hour = byHour.get(cursor);
    if (hour === undefined) {
      gap = true;
      reachedTomorrow = false;
      break;
    }
    const wetness = hourWetness(hour);
    if (wetness === "wet") {
      firstWet = hour;
      reachedTomorrow = false;
      break;
    }
    if (wetness === "unknown") {
      silent = true;
      reachedTomorrow = false;
      break;
    }
  }

  if (firstWet !== null) {
    const wet = firstWet;
    const time = hhmm(wet.at);
    // The neighbour is looked up in the FULL day, not from the walk, so a shower that starts
    // in the hour we are standing in still has an hour before it to corroborate the wind
    // against.
    const previous = allHours.find((h) => h.at.getTime() === wet.at.getTime() - HOUR_MS) ?? null;
    wet_from = {
      time,
      at: wet.timestamp,
      kind:
        (wet.condition !== null ? KIND_OF_CONDITION[wet.condition] : undefined) ??
        // Triggered by millimetres or by probability with no condition to name it. DWD did
        // not say what kind, so neither do we.
        "Niederschlag",
      direction: arrivalDirection(wet, previous),
    };
    if (wet.at.getTime() === startHour) {
      rain_outlook = "wet_now";
    } else {
      rain_outlook = "wet_later";
      dry_until = time;
    }
  } else if (reachedTomorrow) {
    rain_outlook = "dry";
  } else {
    rain_outlook = "unknown";
    if (silent) reasons.push("the forecast stops stating precipitation before any wet hour");
    // Suppressed when there are no rows for today at all — that is already reported above,
    // and saying it twice reads like two separate problems.
    else if (gap && hours.length > 0) reasons.push("the forecast does not cover the rest of today");
  }

  const attribution = buildAttribution(current, forecast, hours);

  return {
    reason: reasons.length > 0 ? reasons.join("; ") : null,
    temperature_now,
    condition_now,
    icon_now,
    observed_at,
    temperature_min,
    temperature_max,
    daylight,
    rain_outlook,
    dry_until,
    wet_from,
    headline: headlineOf({ daylightHours, rain_outlook, dry_until, wet_from }),
    attribution,
  };
}

// ──────────────────────────────────────────────────────────────────────── the credit

const distanceKm = (metres: number | null): number | null =>
  metres === null ? null : Math.round(metres / 100) / 10;

/**
 * Picks the station a set of rows actually came from, or null.
 *
 * Bright Sky answers with a LIST of sources and fills each field from the nearest station that
 * has it, so `sources[0]` is not reliably the one that produced the numbers — a response can
 * name five stations from Metzingen to Stuttgart. The rows carry their own `source_id`, and
 * the nearest of the stations THEY name is the one to credit.
 *
 * When nothing the rows point at can be found, this returns null rather than falling back to
 * the nearest listed station. Naming the wrong station would be this codebase writing
 * something the source did not say, in the one field whose whole job is to report faithfully
 * who said it — and the credit that legally matters, DWD, is carried separately and survives.
 */
function creditedSource(sources: Source[], usedIds: Set<number>): Source | null {
  return (
    sources
      .filter((s) => s.id !== null && usedIds.has(s.id))
      .sort((a, b) => (a.distance_m ?? Infinity) - (b.distance_m ?? Infinity))[0] ?? null
  );
}

/**
 * The DWD credit, the stations and the distances, as one object.
 *
 * DWD open data may be used freely and requires the source be named wherever it is shown, so
 * this is never optional decoration: `attribution` is present whenever any reading is.
 *
 * Station names are passed through VERBATIM, truncations and shouting included
 * (`REUTLINGEN-BETZING.`, `Stuttgart (Schnarren`). Tidying them up would be this codebase
 * writing something the source did not say, over the one field whose whole job is to report
 * faithfully who said it.
 */
function buildAttribution(
  current: Record<string, unknown> | null,
  forecast: Record<string, unknown> | null,
  hours: Hour[],
): WeatherAttribution | null {
  const stations: WeatherStation[] = [];

  const observation = rec(current?.["weather"]);
  if (observation !== null) {
    const id = num(observation["source_id"]);
    const source = creditedSource(readSources(current), new Set(id === null ? [] : [id]));
    if (source?.name) {
      stations.push({
        name: source.name,
        distance_km: distanceKm(source.distance_m),
        dwd_station_id: source.dwd_station_id,
        role: "observation",
      });
    }
  }

  if (hours.length > 0) {
    const used = new Set(hours.flatMap((h) => (h.source_id === null ? [] : [h.source_id])));
    const source = creditedSource(readSources(forecast), used);
    if (source?.name) {
      stations.push({
        name: source.name,
        distance_km: distanceKm(source.distance_m),
        dwd_station_id: source.dwd_station_id,
        role: "forecast",
      });
    }
  }

  // No reading at all means no credit to give. A reading whose station could not be named
  // still gets one — the provider is the part DWD's terms are actually about, and dropping it
  // because a station name was missing would be the one failure that is not allowed here.
  if (observation === null && hours.length === 0) return null;

  const provider = "Deutscher Wetterdienst (DWD)";
  const via = "Bright Sky (brightsky.dev)";
  const label = (s: WeatherStation): string => {
    const what = s.role === "observation" ? "Messung" : "Vorhersage";
    // German decimal comma, because this string is shown to the family.
    const km =
      s.distance_km === null ? "" : ` ${s.distance_km.toFixed(1).replace(".", ",")} km`;
    return `${what} ${s.name}${km}`;
  };
  const named = stations.map(label).join(" · ");
  return {
    provider,
    via,
    stations,
    text: `${provider} über ${via}${named === "" ? "" : ` · ${named}`}`,
  };
}

// ───────────────────────────────────────────────────────────────────── the sentence

/**
 * "Bewölkt, aber trocken bis 18 Uhr." — written by this function, from the numbers.
 *
 * Two clauses, each of which can be absent, and null when both are. A sentence is only
 * assembled from fields the source stated: no cloud cover anywhere in the daylight rows means
 * no cloud clause, and `rain_outlook: unknown` means no rain clause, rather than a cheerful
 * default. The UI shows nothing when this is null, which is the correct thing to show.
 *
 * The cloud bands are the ordinary German reading of okta cover and are only ever used to
 * pick an adjective — nothing downstream branches on them.
 */
function cloudLabel(meanCover: number): string {
  if (meanCover <= 20) return "Sonnig";
  if (meanCover <= 50) return "Heiter";
  if (meanCover <= 80) return "Wechselnd bewölkt";
  return "Bewölkt";
}

export function headlineOf(input: {
  daylightHours: Array<{ cloud_cover: number | null }>;
  rain_outlook: RainOutlook;
  dry_until: string | null;
  wet_from: WetFrom | null;
}): string | null {
  const covers = input.daylightHours
    .map((h) => h.cloud_cover)
    .filter((c): c is number => c !== null);
  const cloud =
    covers.length > 0 ? cloudLabel(covers.reduce((a, b) => a + b, 0) / covers.length) : null;

  let rain: string | null = null;
  if (input.rain_outlook === "dry") rain = "trocken";
  else if (input.rain_outlook === "wet_later" && input.dry_until !== null) {
    rain = `trocken bis ${uhr(input.dry_until)}`;
  } else if (input.rain_outlook === "wet_now" && input.wet_from !== null) {
    rain = input.wet_from.kind;
  }

  if (cloud === null && rain === null) return null;
  if (cloud === null) return `${rain!.charAt(0).toUpperCase()}${rain!.slice(1)}.`;
  if (rain === null) return `${cloud}.`;

  // "aber" only where there is something to contrast with: "Sonnig, aber trocken" is not a
  // sentence anybody would write.
  const dryish = input.rain_outlook === "dry" || input.rain_outlook === "wet_later";
  const overcast = cloud === "Wechselnd bewölkt" || cloud === "Bewölkt";
  const joiner = dryish && overcast ? ", aber " : " und ";
  return `${cloud}${joiner}${rain}.`;
}

// ────────────────────────────────────────────────────────── fetching, and the cache

const BRIGHT_SKY = "https://api.brightsky.dev";

/**
 * How long a payload is served without asking again.
 *
 * The observation is a synoptic report that lands roughly every half hour, so twenty minutes
 * keeps it honest without a request per app open. The hourly rows change on the hour at best,
 * so an hour is already generous to the upstream and invisible to the family. Between them,
 * the header costs at most two requests an hour no matter how often the app is opened, which
 * is what makes this cheap enough to call on every open.
 */
const CURRENT_TTL_MS = 20 * 60 * 1000;
const FORECAST_TTL_MS = 60 * 60 * 1000;

/**
 * Eight seconds, and no retries.
 *
 * `lib/http.ts`'s `cachedFetch` retries with a back-off measured in tens of seconds, which is
 * right for a pipeline stage and wrong here: a phone is waiting. One attempt, a real deadline,
 * and a stale reading on the way out is a better answer than a spinner.
 */
const TIMEOUT_MS = 8_000;

type Kind = "current" | "forecast";

/** `48.474,9.237` — three decimals is ~110 m, far finer than the 5 km to the station. */
const coordKey = (lat: number, lon: number): string => `${lat.toFixed(3)},${lon.toFixed(3)}`;

type CacheRow = {
  fetched_at: string;
  status: number;
  body: string;
};

type Payload = {
  data: unknown;
  fetched_at: string | null;
  stale: boolean;
  error: string | null;
};

const EMPTY: Payload = { data: null, fetched_at: null, stale: false, error: null };

/**
 * In-flight requests, so two phones opening the app in the same second make one request.
 *
 * Per process and deliberately not persisted: it exists to collapse a burst, not to be a
 * second cache. The database row is the cache.
 */
const inFlight = new Map<string, Promise<Payload>>();

function cached(db: Db, kind: Kind, coord: string): CacheRow | null {
  return (
    (db
      .prepare("SELECT fetched_at, status, body FROM weather_cache WHERE kind = ? AND coord = ?")
      .get(kind, coord) as CacheRow | undefined) ?? null
  );
}

/** Reads a stored payload back, treating an unparseable body as no payload at all. */
function parsed(row: CacheRow | null): unknown {
  if (row === null) return null;
  try {
    return JSON.parse(row.body);
  } catch {
    return null;
  }
}

async function fetchPayload(
  db: Db,
  kind: Kind,
  coord: string,
  url: string,
  ttlMs: number,
  force: boolean,
  /**
   * Whether a cached payload still ANSWERS THE QUESTION, beyond merely being recent.
   *
   * The forecast passes a check that it holds rows for today; the observation passes null,
   * because a synoptic reading is an instant rather than a day and age alone settles it.
   *
   * Without this, a forecast fetched at 23:30 is still inside its 60-minute TTL at 00:20 and
   * is served for a day it barely covers — Bright Sky closes a `date..last_date` range with
   * the next day's 00:00 row, so yesterday's payload holds exactly ONE row for today.
   * `deriveWeather` now declines on that rather than calling the day dry, but declining is
   * the wrong outcome when a refetch would simply answer the question.
   *
   * Asked of the payload's CONTENTS rather than of its `fetched_at`, deliberately. The stamp
   * records when we asked, on the real clock; what matters is which day the rows are about,
   * and only the rows can say that.
   */
  usable: ((data: unknown) => boolean) | null,
): Promise<Payload> {
  const row = cached(db, kind, coord);
  // Deliberately the REAL clock, not the caller's `now`. Freshness is a property of the cache
  // and the wall clock; `now` is the instant the reading is derived "as of", and a caller
  // holding it fixed — a test, a replay — must not thereby make every row look fresh forever.
  //
  // `age >= 0` as well as `< ttlMs`: a row stamped in the future is a clock that has stepped,
  // or a corrupt stamp parsing to NaN, and both make the arithmetic say "fresh forever".
  // Refetching is the conservative answer to a stamp we cannot trust.
  const age = row === null ? NaN : Date.now() - Date.parse(row.fetched_at);
  if (!force && age >= 0 && age < ttlMs) {
    const data = parsed(row);
    if (data !== null && (usable === null || usable(data))) {
      return { data, fetched_at: row!.fetched_at, stale: false, error: null };
    }
  }

  const key = `${kind}:${coord}`;
  const running = inFlight.get(key);
  if (running) return running;

  const attempt = (async (): Promise<Payload> => {
    let failure: string;
    try {
      const res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        failure = `HTTP ${res.status} from Bright Sky`;
      } else {
        // Parse BEFORE storing: a 200 carrying truncated JSON must not replace a good
        // reading with something that cannot be read back.
        const data: unknown = JSON.parse(text);
        const at = nowIso();
        db.prepare(
          `INSERT INTO weather_cache (kind, coord, fetched_at, status, body, last_error,
                                      last_error_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)
           ON CONFLICT(kind, coord) DO UPDATE SET
             fetched_at    = excluded.fetched_at,
             status        = excluded.status,
             body          = excluded.body,
             last_error    = NULL,
             last_error_at = NULL`,
        ).run(kind, coord, at, res.status, text);
        return { data, fetched_at: at, stale: false, error: null };
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }

    // Never touches `body`: the point of the table is that the last good reading survives an
    // outage. A row that does not exist is not created, because there is nothing to record
    // against and nothing to serve.
    db.prepare(
      "UPDATE weather_cache SET last_error = ?, last_error_at = ? WHERE kind = ? AND coord = ?",
    ).run(failure, nowIso(), kind, coord);

    const data = parsed(row);
    if (data === null) return { ...EMPTY, error: failure };
    return { data, fetched_at: row?.fetched_at ?? null, stale: true, error: failure };
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, attempt);
  return attempt;
}

// ────────────────────────────────────────────────────────────────────── the read path

export type WeatherOptions = {
  now?: Date;
  lat?: number;
  lon?: number;
  /** Skip the TTL and ask upstream. For a diagnostic, never for the app's own opens. */
  force?: boolean;
};

/**
 * The whole answer for `GET /api/weather`.
 *
 * Never throws for an upstream problem — an unreachable Bright Sky is a normal state of the
 * world for a box on a home connection, and the reading it produces then is either the last
 * one, labelled `stale`, or nulls with a `reason`. It is allowed to throw for a bug, which
 * the server's 500 handler is there for.
 *
 * The home coordinate is `ENINGEN` from `lib/geo.ts`, which is the one the whole pipeline
 * measures drive times and radii from. There is deliberately no second copy of it here.
 */
export async function getWeather(db: Db, opts: WeatherOptions = {}): Promise<WeatherReading> {
  const now = opts.now ?? new Date();
  const lat = opts.lat ?? ENINGEN.lat;
  const lon = opts.lon ?? ENINGEN.lon;
  const coord = coordKey(lat, lon);
  const force = opts.force === true;

  // The Berlin calendar day, NOT `toISOString().slice(0, 10)`. Between 22:00 UTC and midnight
  // the Berlin day is already tomorrow, and asking Bright Sky for the UTC day would return
  // yesterday's rows all evening — the same trap `core/events.ts` documents for `heute`.
  const today = localDay(now, TIME_ZONE);
  // `date=X&last_date=X` returns roughly one row, so the range has to run to the NEXT day and
  // be filtered back down; `deriveWeather` keeps only the rows whose Berlin day is today.
  const tomorrow = localDay(new Date(Date.parse(`${today}T12:00:00Z`) + 24 * HOUR_MS), TIME_ZONE);

  const query = `lat=${lat}&lon=${lon}`;
  const [current, forecast] = await Promise.all([
    fetchPayload(
      db,
      "current",
      coord,
      `${BRIGHT_SKY}/current_weather?${query}`,
      CURRENT_TTL_MS,
      force,
      null,
    ),
    fetchPayload(
      db,
      "forecast",
      coord,
      `${BRIGHT_SKY}/weather?${query}&date=${today}&last_date=${tomorrow}&tz=${encodeURIComponent(TIME_ZONE)}`,
      FORECAST_TTL_MS,
      force,
      // Recent is not the same as relevant. "Holds a row for today" is too weak a test — it
      // is satisfied by exactly the single 00:00 boundary row that closes yesterday's range,
      // which is the payload that caused the trouble. So the cache asks the same question the
      // header will: does this still cover the rest of the day?
      (data) => {
        const held = new Set(
          readHours(rec(data)).map((h) => h.at.getTime()),
        );
        return remainingHourInstants(now, today).every((instant) => held.has(instant));
      },
    ),
  ]);

  const derived = deriveWeather({ current: current.data, forecast: forecast.data, now, lat, lon });

  const parts = [derived.reason, current.error, forecast.error].filter(
    (r): r is string => r !== null,
  );
  // Deduplicated: both halves time out together far more often than not, and "fetch failed;
  // fetch failed" reads like two different problems.
  const reason = parts.length > 0 ? [...new Set(parts)].join("; ") : null;

  // The OLDER of the two, so `fetched_at` cannot flatter a reading whose forecast half is
  // hours out of date.
  const stamps = [current.fetched_at, forecast.fetched_at].filter((s): s is string => s !== null);
  const fetched_at =
    stamps.length > 0 ? stamps.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b)) : null;

  return {
    fetched_at,
    stale: current.stale || forecast.stale,
    source: "brightsky",
    ...derived,
    reason,
  };
}
