import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { ENINGEN } from "../lib/geo.ts";
import {
  arrivalDirection,
  compassLabel,
  deriveWeather,
  getWeather,
  headlineOf,
  hourWetness,
} from "./weather.ts";

/**
 * The weather layer, offline, against responses Bright Sky actually sent.
 *
 * THE FIXTURES ARE REAL AND THEIR PROVENANCE MATTERS, because half of what is asserted below
 * is only interesting if the payload was not written to make the assertion pass. All three
 * were captured from `api.brightsky.dev` on 2026-09-02 for the household's own coordinate
 * (48.4831, 9.2522), verbatim apart from the coordinate:
 *
 *   brightsky-current.json       GET /current_weather — one synoptic observation, station
 *                                Metzingen, 7.6 km.
 *   brightsky-forecast-dry.json  GET /weather?date=2026-09-02&last_date=2026-09-03 — a whole
 *                                day that stays dry, from the Reutlingen-Betzingen forecast
 *                                point 5.1 km away. `precipitation_probability` peaks at 2.
 *   brightsky-forecast-rain.json GET /weather?date=2026-08-18&last_date=2026-08-19 — an
 *                                OBSERVED day, so every row has `precipitation_probability:
 *                                null`, and the 18:00 row reads `condition: rain` with
 *                                `precipitation: 0` before the real rain lands at 19:00. It is
 *                                the fixture that proves null is not read as zero and that
 *                                DWD's own word for the hour is not discarded for a zero.
 *
 * Where a case does not occur in the real corpus — an unknown icon, an hour that states
 * nothing at all — the fixture is CLONED and one field is changed, and the test says which.
 * Nothing here fabricates a whole response.
 */

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

type Payload = { weather?: unknown; sources?: unknown };

const fixture = (name: string): Payload =>
  JSON.parse(readFileSync(join(here, "fixtures", name), "utf8")) as Payload;

const CURRENT = fixture("brightsky-current.json");
const DRY_DAY = fixture("brightsky-forecast-dry.json");
const RAIN_DAY = fixture("brightsky-forecast-rain.json");

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The hourly rows of a cloned payload, so a test can bend exactly one of them. */
const rowsOf = (payload: Payload): Array<Record<string, unknown>> =>
  payload.weather as Array<Record<string, unknown>>;

const rowAt = (payload: Payload, hhmm: string): Record<string, unknown> => {
  const row = rowsOf(payload).find((r) => String(r["timestamp"]).slice(11, 16) === hhmm);
  assert.ok(row, `fixture has no ${hhmm} row`);
  return row;
};

const HOME = { lat: ENINGEN.lat, lon: ENINGEN.lon };

/** 08:30 on the dry fixture's day, and 09:00 on the rainy one — Berlin, hence the +02:00. */
const DRY_MORNING = new Date("2026-09-02T08:30:00+02:00");
const RAIN_MORNING = new Date("2026-08-18T09:00:00+02:00");

// ────────────────────────────────────────────────────────── what counts as a wet hour

test("an hour is wet on DWD's own word even when the millimetres are zero", () => {
  // The real 18:00 row of 18 August. Reading `precipitation: 0` as "dry" and ignoring
  // `condition: rain` would have promised a dry evening an hour before it rained.
  assert.equal(
    hourWetness({ precipitation: 0, precipitation_probability: null, condition: "rain" }),
    "wet",
  );
});

test("a null probability is not read as zero, and is not read as rain either", () => {
  // Observation rows never carry a probability at all — every row of the rainy fixture has
  // it null — so null has to mean "not stated" in both directions.
  for (const row of rowsOf(RAIN_DAY)) {
    assert.equal(row["precipitation_probability"], null);
  }
  // Null alone decides nothing: the other two fields still do.
  assert.equal(
    hourWetness({ precipitation: 0, precipitation_probability: null, condition: "dry" }),
    "dry",
  );
  assert.equal(
    hourWetness({ precipitation: 1.8, precipitation_probability: null, condition: null }),
    "wet",
  );
});

test("an hour that states nothing is unknown, never dry", () => {
  assert.equal(
    hourWetness({ precipitation: null, precipitation_probability: null, condition: null }),
    "unknown",
  );
  // An enum value we have never seen is the same case: the set is open, so it degrades to
  // "we do not know" rather than to "fine, go out".
  assert.equal(
    hourWetness({ precipitation: null, precipitation_probability: null, condition: "drizzle" }),
    "unknown",
  );
});

test("the thresholds are where they are documented, on both sides", () => {
  const at = (mm: number | null, pp: number | null) =>
    hourWetness({ precipitation: mm, precipitation_probability: pp, condition: null });
  assert.equal(at(0.1, null), "dry", "0.1 mm is the trace DWD's resolution can barely see");
  assert.equal(at(0.2, null), "wet");
  assert.equal(at(null, 49), "dry", "below even odds we say nothing rather than cancelling");
  assert.equal(at(null, 50), "wet");
});

// ──────────────────────────────────────────────────────────────── a day that stays dry

test("a dry day answers dry_until null — and says dry, not 00:00", () => {
  const w = deriveWeather({ current: CURRENT, forecast: DRY_DAY, now: DRY_MORNING, ...HOME });

  assert.equal(w.rain_outlook, "dry");
  assert.equal(w.dry_until, null, "null means the whole remaining day is dry");
  assert.equal(w.wet_from, null);
  assert.equal(w.reason, null);
  assert.equal(w.headline, "Wechselnd bewölkt, aber trocken.");
});

test("min and max come from the daylight hours, not from the 03:00 low", () => {
  const bent = clone(DRY_DAY);
  // Two impossible readings, planted outside the daylight window. If either reaches the card,
  // the window is not being applied.
  rowAt(bent, "03:00")["temperature"] = -40;
  rowAt(bent, "23:00")["temperature"] = 99;

  const w = deriveWeather({ current: CURRENT, forecast: bent, now: DRY_MORNING, ...HOME });
  assert.equal(w.temperature_min, 11.4);
  assert.equal(w.temperature_max, 23.6);

  // And the window it used is reported, so a card can label what those two numbers are of.
  assert.ok(w.daylight);
  assert.match(w.daylight.sunrise, /^2026-09-02T04:4/); // ~06:42 Berlin
  assert.match(w.daylight.sunset, /^2026-09-02T18:0/); // ~20:05 Berlin
});

// ────────────────────────────────────────────────────────────────── rain, and when

test("rain later in the day gives the hour it starts and the direction it comes from", () => {
  const w = deriveWeather({ current: CURRENT, forecast: RAIN_DAY, now: RAIN_MORNING, ...HOME });

  assert.equal(w.rain_outlook, "wet_later");
  assert.equal(w.dry_until, "18:00");
  assert.deepEqual(w.wet_from, {
    time: "18:00",
    at: "2026-08-18T18:00:00+02:00",
    kind: "Regen",
    // 17:00 blows from 260° and 18:00 from 280°: two readings, 20° apart, at 12–20 km/h.
    direction: "Westen",
  });
  assert.equal(w.headline, "Bewölkt, aber trocken bis 18 Uhr.");
});

test("rain in the hour we are standing in is wet_now, and dry_until stays null", () => {
  const w = deriveWeather({
    current: CURRENT,
    forecast: RAIN_DAY,
    now: new Date("2026-08-18T19:20:00+02:00"),
    ...HOME,
  });
  assert.equal(w.rain_outlook, "wet_now");
  assert.equal(w.dry_until, null, "there is no dry stretch to promise");
  assert.equal(w.wet_from?.time, "19:00");
});

test("precipitation with no condition to name it is called Niederschlag, not Regen", () => {
  const bent = clone(DRY_DAY);
  const afternoon = rowAt(bent, "15:00");
  afternoon["precipitation"] = 1.4;
  afternoon["condition"] = null;

  const w = deriveWeather({ current: CURRENT, forecast: bent, now: DRY_MORNING, ...HOME });
  assert.equal(w.dry_until, "15:00");
  assert.equal(w.wet_from?.kind, "Niederschlag", "DWD did not say what kind, so neither do we");
});

test("one row left over from yesterday is not a dry day", () => {
  // The real reachable case, and the reason the walk is driven by the clock rather than by
  // the array. The forecast is cached by (kind, coord) for an hour, so at 00:20 yesterday's
  // payload is still inside its TTL — and because Bright Sky closes a date..last_date range
  // with the next day's 00:00 row, it holds exactly ONE row belonging to today. Answering
  // "dry" from that single midnight hour is the two-cases-it-cannot-tell-apart failure.
  const yesterday = clone(DRY_DAY);
  for (const row of rowsOf(yesterday)) {
    row["timestamp"] = String(row["timestamp"])
      .replace("2026-09-02", "2026-09-01")
      .replace("2026-09-03", "2026-09-02");
  }
  const forToday = rowsOf(yesterday).filter((r) =>
    String(r["timestamp"]).startsWith("2026-09-02"),
  );
  assert.equal(forToday.length, 1, "exactly the one boundary row, which is the whole trap");

  const w = deriveWeather({
    current: CURRENT,
    forecast: yesterday,
    now: new Date("2026-09-02T00:20:00+02:00"),
    ...HOME,
  });
  assert.equal(w.rain_outlook, "unknown");
  assert.notEqual(w.rain_outlook, "dry");
  assert.equal(w.headline, null, "and no 'Trocken.' assembled from one midnight hour");
  assert.match(w.reason ?? "", /does not cover the rest of today/);
});

test("hours missing from the middle of the day decline, they do not read as dry", () => {
  // A row that STATES nothing already declined; a row that is simply absent did not, and the
  // difference was invisible to the family. Both are "we do not know".
  const gapped = clone(DRY_DAY);
  gapped.weather = rowsOf(gapped).filter((r) => {
    const ts = String(r["timestamp"]);
    const hour = ts.slice(11, 13);
    return !(ts.startsWith("2026-09-02") && hour >= "12" && hour <= "16");
  });

  const w = deriveWeather({ current: CURRENT, forecast: gapped, now: DRY_MORNING, ...HOME });
  assert.equal(w.rain_outlook, "unknown");
  assert.equal(w.dry_until, null);
  assert.equal(w.headline, "Wechselnd bewölkt.", "cloud may still be stated; rain may not");
});

test("a forecast that stops before the end of the day cannot claim the day is dry", () => {
  const truncated = clone(DRY_DAY);
  truncated.weather = rowsOf(truncated).filter(
    (r) =>
      !(String(r["timestamp"]).startsWith("2026-09-02") &&
        String(r["timestamp"]).slice(11, 13) >= "18"),
  );
  const w = deriveWeather({ current: CURRENT, forecast: truncated, now: DRY_MORNING, ...HOME });
  assert.equal(w.rain_outlook, "unknown");
});

test("the last hour of the day still reads dry when it is the only one left", () => {
  // The mirror of the case above: at 23:40 one row remains and it DOES cover the rest of the
  // day, so declining here would be over-correction.
  const w = deriveWeather({
    current: CURRENT,
    forecast: DRY_DAY,
    now: new Date("2026-09-02T23:40:00+02:00"),
    ...HOME,
  });
  assert.equal(w.rain_outlook, "dry");
});

test("a gap in the forecast declines rather than promising a dry afternoon", () => {
  const bent = clone(DRY_DAY);
  const noon = rowAt(bent, "12:00");
  noon["precipitation"] = null;
  noon["precipitation_probability"] = null;
  noon["condition"] = null;

  const w = deriveWeather({ current: CURRENT, forecast: bent, now: DRY_MORNING, ...HOME });
  assert.equal(w.rain_outlook, "unknown");
  assert.notEqual(w.rain_outlook, "dry");
  assert.equal(w.dry_until, null);
  assert.equal(w.wet_from, null);
  assert.match(w.reason ?? "", /stops stating precipitation/);
  // Nothing may be said about rain when the rows stop saying anything.
  assert.equal(w.headline, "Wechselnd bewölkt.");
});

// ───────────────────────────────────────────────────────────── the direction, declined

test("a direction is only claimed when two agreeing hours of real wind support it", () => {
  const westerly = { wind_direction: 280, wind_speed: 12.6 };
  assert.equal(arrivalDirection(westerly, { wind_direction: 260 }), "Westen");

  assert.equal(
    arrivalDirection({ wind_direction: 280, wind_speed: 1.4 }, { wind_direction: 260 }),
    null,
    "a still hour carries nothing and its bearing is noise",
  );
  assert.equal(
    arrivalDirection(westerly, { wind_direction: 120 }),
    null,
    "a one-row swing is not an established flow",
  );
  assert.equal(arrivalDirection(westerly, null), null, "one reading is not corroboration");
  assert.equal(arrivalDirection(westerly, { wind_direction: null }), null);
  assert.equal(arrivalDirection({ wind_direction: null, wind_speed: 20 }, { wind_direction: 260 }), null);
});

test("compass bearings land in the German eight-point names", () => {
  assert.equal(compassLabel(0), "Norden");
  assert.equal(compassLabel(359), "Norden");
  assert.equal(compassLabel(90), "Osten");
  assert.equal(compassLabel(280), "Westen");
  assert.equal(compassLabel(310), "Nordwesten");
});

// ─────────────────────────────────────────────────────────────── the icon, and credit

test("an icon we have never seen degrades to null instead of throwing", () => {
  const bent = clone(CURRENT);
  (bent.weather as Record<string, unknown>)["icon"] = "meteor-shower";

  const w = deriveWeather({ current: bent, forecast: DRY_DAY, now: DRY_MORNING, ...HOME });
  assert.equal(w.icon_now, null, "the UI shows its own neutral glyph");
  assert.equal(w.condition_now, "dry", "the coarse enum still says what is happening");
  assert.equal(w.temperature_now, 15.3);
  assert.match(w.reason ?? "", /meteor-shower/);
});

test("the DWD credit names the provider, the stations and how far away they are", () => {
  const w = deriveWeather({ current: CURRENT, forecast: DRY_DAY, now: DRY_MORNING, ...HOME });
  assert.ok(w.attribution);
  assert.equal(w.attribution.provider, "Deutscher Wetterdienst (DWD)");
  assert.deepEqual(w.attribution.stations, [
    { name: "Metzingen", distance_km: 7.6, dwd_station_id: "03278", role: "observation" },
    { name: "REUTLINGEN-BETZING.", distance_km: 5.1, dwd_station_id: null, role: "forecast" },
  ]);
  assert.match(w.attribution.text, /Deutscher Wetterdienst \(DWD\)/);
  assert.match(w.attribution.text, /7,6 km/);
});

test("a station that cannot be identified is left unnamed, but DWD is still credited", () => {
  // Both payloads cloned with a `source_id` that appears in no `sources` entry — the shape a
  // response would have if Bright Sky changed how it reports provenance. Guessing the nearest
  // listed station instead would put a name on the card that the source never said.
  const current = clone(CURRENT);
  (current.weather as Record<string, unknown>)["source_id"] = 999_999;
  const forecast = clone(DRY_DAY);
  for (const row of rowsOf(forecast)) row["source_id"] = 999_999;

  const w = deriveWeather({ current, forecast, now: DRY_MORNING, ...HOME });
  assert.ok(w.attribution, "the credit DWD's terms are about must not be dropped");
  assert.deepEqual(w.attribution.stations, []);
  assert.equal(w.attribution.text, "Deutscher Wetterdienst (DWD) über Bright Sky (brightsky.dev)");
  assert.equal(w.temperature_now, 15.3, "and the reading itself is unaffected");
});

test("the headline is null when there is nothing true to say", () => {
  assert.equal(
    headlineOf({ daylightHours: [], rain_outlook: "unknown", dry_until: null, wet_from: null }),
    null,
  );
  // Cloud alone is still a sentence.
  assert.equal(
    headlineOf({
      daylightHours: [{ cloud_cover: 10 }],
      rain_outlook: "unknown",
      dry_until: null,
      wet_from: null,
    }),
    "Sonnig.",
  );
  // "Sonnig, aber trocken" is not something anybody would write.
  assert.equal(
    headlineOf({
      daylightHours: [{ cloud_cover: 5 }],
      rain_outlook: "dry",
      dry_until: null,
      wet_from: null,
    }),
    "Sonnig und trocken.",
  );
});

// ────────────────────────────────────────────────────── the fetch, the cache, the fall

type Handler = (url: string) => { status: number; body: string };

/** Replaces `fetch` for the duration of `fn`, and reports every URL that was asked for. */
async function withFetch<T>(handler: Handler, fn: (urls: string[]) => Promise<T>): Promise<T> {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    urls.push(url);
    const { status, body } = handler(url);
    return new Response(body, { status });
  }) as typeof fetch;
  try {
    return await fn(urls);
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * Bright Sky, near enough: the forecast it returns is ABOUT THE DAY THAT WAS ASKED FOR.
 *
 * Worth the six lines. A stub that always replays the fixture's own 2 September regardless of
 * the `date=` in the request makes yesterday's cache look perfectly usable today, which is
 * precisely the bug the cache tests are here to catch — the stub would hide it.
 */
const serveFixtures: Handler = (url) => {
  if (url.includes("current_weather")) return { status: 200, body: JSON.stringify(CURRENT) };
  const asked = /date=(\d{4}-\d{2}-\d{2})/.exec(url)?.[1] ?? "2026-09-02";
  const next = new Date(Date.parse(`${asked}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const day = clone(DRY_DAY);
  // One pass, not two chained `replace` calls. Chained, the second one sees what the first
  // wrote: on 3 September `asked` IS "2026-09-03", so every row rewritten to today was then
  // rewritten again to tomorrow, the payload held nothing for today, and the cache tests
  // failed for that one day of the year. The substitution has to be simultaneous.
  const shifted = new Map([["2026-09-02", asked], ["2026-09-03", next]]);
  for (const row of rowsOf(day)) {
    row["timestamp"] = String(row["timestamp"]).replace(
      /^\d{4}-\d{2}-\d{2}/,
      (date) => shifted.get(date) ?? date,
    );
  }
  return { status: 200, body: JSON.stringify(day) };
};

const serve500: Handler = () => ({ status: 500, body: "upstream is having a day" });

test("the day asked for is the household's, not the container's", async () => {
  const db = freshDb();
  // 22:30 UTC on 1 September is already 2 September in Berlin. Asking for the UTC day here
  // would fetch yesterday's rows every evening.
  const now = new Date("2026-09-01T22:30:00Z");
  await withFetch(serveFixtures, async (urls) => {
    await getWeather(db, { ...HOME, now });
    const forecast = urls.find((u) => u.includes("/weather?"));
    assert.ok(forecast);
    assert.match(forecast, /date=2026-09-02/);
    // `date=X&last_date=X` returns roughly one row, so the range runs to the NEXT day and the
    // rows are filtered back down to today afterwards.
    assert.match(forecast, /last_date=2026-09-03/);
    assert.match(forecast, /tz=Europe%2FBerlin/);
  });
});

test("the date pair survives both German clock changes", async () => {
  // 29 March has 23 hours in Berlin and 25 October has 25, and `tomorrow` is derived by adding
  // 24 h to NOON UTC precisely so neither can push it onto the wrong calendar day. Measured
  // over all 364 day-pairs of 2026 as well; these two are the ones worth locking in a test.
  for (const [nowIso, today, tomorrow] of [
    ["2026-03-29T09:00:00Z", "2026-03-29", "2026-03-30"],
    ["2026-10-25T09:00:00Z", "2026-10-25", "2026-10-26"],
  ] as const) {
    const db = freshDb();
    await withFetch(serveFixtures, async (urls) => {
      await getWeather(db, { ...HOME, now: new Date(nowIso) });
      const forecast = urls.find((u) => u.includes("/weather?"));
      assert.ok(forecast);
      assert.match(forecast, new RegExp(`date=${today}`));
      assert.match(forecast, new RegExp(`last_date=${tomorrow}`));
    });
  }
});

test("a cache hit inside the TTL touches the network not at all", async () => {
  const db = freshDb();
  const now = new Date();
  await withFetch(serveFixtures, async (urls) => {
    await getWeather(db, { ...HOME, now });
    assert.equal(urls.length, 2, "one observation, one forecast");
    await getWeather(db, { ...HOME, now });
    assert.equal(urls.length, 2, "the second open is answered from SQLite");
  });
});

test("a forecast cached yesterday is refetched today, TTL or no TTL", async () => {
  const db = freshDb();
  // Fetched at 23:30, asked again at 00:20 — 50 minutes later, so inside the 60-minute TTL,
  // but a different Berlin day and therefore a payload about the wrong day.
  await withFetch(serveFixtures, async (urls) => {
    await getWeather(db, { ...HOME, now: new Date("2026-09-01T23:30:00+02:00") });
    assert.equal(urls.length, 2);

    await getWeather(db, { ...HOME, now: new Date("2026-09-02T00:20:00+02:00") });
    const forecasts = urls.filter((u) => u.includes("/weather?"));
    assert.equal(forecasts.length, 2, "the day rolled over, so the forecast is asked again");
    assert.match(forecasts[1]!, /date=2026-09-02/, "and asked about the new day");
  });
});

test("an upstream 500 with a warm cache serves the last reading, labelled", async () => {
  const db = freshDb();
  const now = new Date();

  const fresh = await withFetch(serveFixtures, () => getWeather(db, { ...HOME, now }));
  assert.equal(fresh.stale, false);
  assert.equal(fresh.temperature_now, 15.3);
  assert.ok(fresh.fetched_at);

  const after = await withFetch(serve500, () => getWeather(db, { ...HOME, now, force: true }));
  assert.equal(after.stale, true, "the family must be told the reading is old");
  assert.equal(after.temperature_now, 15.3, "and still be given it");
  assert.equal(after.fetched_at, fresh.fetched_at, "stamped when it was actually retrieved");
  assert.match(after.reason ?? "", /HTTP 500/);
  assert.ok(after.attribution, "the DWD credit travels with the data, stale or not");

  // The failure was recorded, and it did not overwrite the payload.
  const row = db
    .prepare("SELECT last_error, body FROM weather_cache WHERE kind = 'current'")
    .get() as { last_error: string | null; body: string };
  assert.match(row.last_error ?? "", /HTTP 500/);
  assert.match(row.body, /"temperature":15.3/);
});

test("an upstream 500 with a cold cache returns nulls and a reason, and invents nothing", async () => {
  const db = freshDb();
  const now = new Date("2026-09-02T08:30:00+02:00");

  const w = await withFetch(serve500, () => getWeather(db, { ...HOME, now }));

  assert.equal(w.source, "brightsky");
  assert.equal(w.stale, false, "there is no old reading either — this is not one");
  assert.equal(w.fetched_at, null);
  assert.equal(w.temperature_now, null);
  assert.equal(w.condition_now, null);
  assert.equal(w.icon_now, null);
  assert.equal(w.temperature_min, null);
  assert.equal(w.temperature_max, null);
  assert.equal(w.rain_outlook, "unknown", "not 'dry' — we know nothing");
  assert.equal(w.dry_until, null);
  assert.equal(w.wet_from, null);
  assert.equal(w.headline, null, "the UI shows nothing rather than a cheerful default");
  assert.equal(w.attribution, null);
  assert.match(w.reason ?? "", /HTTP 500/);

  // Daylight is arithmetic, not a fetch, so it survives the outage and is still filled.
  assert.ok(w.daylight);

  // Nothing was written: there is no payload to write and an error row alone would be a
  // cache entry that can never be served.
  const rows = db.prepare("SELECT count(*) n FROM weather_cache").get() as { n: number };
  assert.equal(rows.n, 0);
});

test("a cached forecast from an earlier day is not served as today's", async () => {
  const db = freshDb();
  const now = new Date();
  await withFetch(serveFixtures, () => getWeather(db, { ...HOME, now }));

  // The same cached payload, read a week later while the upstream is still down.
  const later = new Date(Date.now() + 7 * 86_400_000);
  const w = await withFetch(serve500, () => getWeather(db, { ...HOME, now: later, force: true }));

  assert.equal(w.stale, true);
  assert.equal(w.rain_outlook, "unknown");
  assert.equal(w.temperature_min, null);
  assert.equal(w.temperature_max, null);
  assert.match(w.reason ?? "", /covers no hours of today/);
});
