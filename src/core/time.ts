/**
 * The household's clock, in one place.
 *
 * WHY THIS FILE EXISTS. Every date question in this app is asked about Europe/Berlin and
 * answered by a container whose own clock is UTC, and the gap between those two is a real bug
 * that has already shipped once: `toISOString().slice(0, 10)` names YESTERDAY between 22:00
 * and midnight Berlin time, which put every `heute` label a day behind for the two hours of
 * the evening when somebody is most likely to be looking for something to do. It showed on
 * screen as `in -1 Tagen`.
 *
 * The rule was then written down three times — in `core/events.ts`, in `push/schedule.ts`,
 * and again by the weather header, which asks the same question in the sharpest form there
 * is: "which forecast hours are today's" and "which row is the hour we are in". Three copies
 * of a time-zone rule is two too many, so they live here and the callers import them.
 *
 * `core` cannot import from `push` — `push/schedule.ts` imports `core/events.ts`, and
 * `core/bookmarks.ts` imports it back — which is why this is under `core` rather than beside
 * the scheduler that had the first copy.
 *
 * `WASGEHT_TZ` overrides the zone, which is what the tests use; the default is the only one
 * this household will ever want.
 */

export const TIME_ZONE = process.env["WASGEHT_TZ"] ?? "Europe/Berlin";

/**
 * `2026-09-12` for the household's today, which is not always UTC's.
 *
 * `en-CA` because its date format is already `YYYY-MM-DD`, which is the shape every
 * comparison in this codebase is written against.
 */
export function localDay(at: Date, timeZone: string = TIME_ZONE): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

/** One formatter per zone: the event window asks for a wall clock several times per row. */
const wallClocks = new Map<string, Intl.DateTimeFormat>();
function wallClock(timeZone: string): Intl.DateTimeFormat {
  let f = wallClocks.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    wallClocks.set(timeZone, f);
  }
  return f;
}

/**
 * `2026-09-02T00:14:00` — the wall clock, with no zone on it.
 *
 * What the live-event window is compared against, because that is the shape the harvest
 * mostly stores: a venue event's `starts_at` is `2026-09-09T14:00:00`, local and unmarked.
 * Comparing those against a UTC instant kept every one of them alive for an extra one or two
 * hours past local midnight. A zoned row is brought to the same shape first; see `effectiveEnd`.
 */
export function localNow(at: Date, timeZone: string = TIME_ZONE): string {
  const parts = wallClock(timeZone).formatToParts(at);
  const f = (t: string): string => parts.find((x) => x.type === t)?.value ?? "00";
  // `hour12: false` renders midnight as 24 in some ICU versions.
  const hh = f("hour") === "24" ? "00" : f("hour");
  return `${f("year")}-${f("month")}-${f("day")}T${hh}:${f("minute")}:${f("second")}`;
}

/** `18:00` on the household's wall clock, never the container's. */
export function hhmm(at: Date, timeZone: string = TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const f = (t: string): string => parts.find((x) => x.type === t)?.value ?? "00";
  const hour = f("hour") === "24" ? "00" : f("hour");
  return `${hour}:${f("minute")}`;
}

/**
 * Does this stored timestamp carry a zone, and therefore name an INSTANT?
 *
 * MEASURED over the 282 `family_ok = 1` rows the deck actually serves, because the shape of
 * this predicate has to match the data rather than an assumption about it:
 *
 *     Z-stamped   226   kommone_ics 210, contao_epoch 16
 *     naive        49   hw_typo3 33, beuren_listing 15, contao_microdata 5, jsonld 3
 *     +HH:MM        7   beuren_listing
 *
 * Three forms, not two. A test for a trailing `Z` alone silently mishandles the seven rows
 * that carry an explicit offset, and those are real: `2026-11-21T14:30:00+01:00` is a
 * correctly converted CET winter date. Precision varies too — both `...T12:00:00Z` and
 * `...T23:00:00.000Z` occur — so this matches the zone marker at the end and never a length.
 */
const ZONE_MARKER = /(?:Z|[+-]\d{2}:?\d{2})$/;

export const hasZone = (stamp: string): boolean => ZONE_MARKER.test(stamp);

/**
 * The instant a stored timestamp refers to, or null if it cannot be read.
 *
 * THE BRANCH THIS FILE EXISTS FOR. A harvested timestamp is one of two different kinds of
 * thing and they cannot be told apart by looking at the calendar fields:
 *
 *   - Zoned (`2026-09-26T22:00:00.000Z`, `2026-11-21T14:30:00+01:00`) names a real instant.
 *     It must be CONVERTED to Berlin to be displayed. That Z example is 00:00 on the 27th.
 *   - Naive (`2026-09-09T14:00:00`) is already a Berlin wall clock, written down without a
 *     zone. It must be used AS-IS. Re-reading it as UTC would move it two hours.
 *
 * Getting the branch wrong in either direction produces the same class of dud, and reading
 * the characters out of the raw string — `slice(0, 10)` for the day, `slice(11, 16)` for the
 * clock — is the way to get it wrong for every zoned row at once. Measured on the live corpus:
 * that slicing shows 226 of 282 rows at the wrong time and 10 of them on the wrong DAY, every
 * one of those an all-day event stored at Berlin midnight and advertised a day early.
 */
export function instantOf(stamp: string, timeZone: string = TIME_ZONE): Date | null {
  const raw = stamp.trim();
  if (raw === "") return null;

  if (hasZone(raw)) {
    const zoned = new Date(raw);
    return Number.isNaN(zoned.getTime()) ? null : zoned;
  }

  // Naive: pad to a full date-time, read the fields as if UTC, then slide by the offset that
  // Berlin actually had at that moment. Two passes, for the same reason `localTime` uses two —
  // the offset depends on the instant we are still working out.
  const padded =
    raw.length === 10 ? `${raw}T00:00:00` : raw.length === 16 ? `${raw}:00` : raw;
  const asUtc = Date.parse(`${padded}Z`);
  if (Number.isNaN(asUtc)) return null;
  let instant = new Date(asUtc - zoneOffsetMs(new Date(asUtc), timeZone));
  instant = new Date(asUtc - zoneOffsetMs(instant, timeZone));
  return instant;
}

/**
 * The Berlin calendar day a stored timestamp falls on — "what day is this event on, for a
 * human standing in Eningen". Null when the stamp cannot be read.
 *
 * This is the replacement for `iso.slice(0, 10)`.
 */
export function dayOfStamp(stamp: string, timeZone: string = TIME_ZONE): string | null {
  const instant = instantOf(stamp, timeZone);
  return instant === null ? null : localDay(instant, timeZone);
}

/**
 * The Berlin wall clock to print, `15:00`. Null when the stamp cannot be read.
 *
 * This is the replacement for `iso.slice(11, 16)`.
 */
export function clockOfStamp(stamp: string, timeZone: string = TIME_ZONE): string | null {
  const instant = instantOf(stamp, timeZone);
  return instant === null ? null : hhmm(instant, timeZone);
}

/**
 * The offset of a time zone at a given instant, in milliseconds.
 *
 * Node has no API for "18:00 on this date in Europe/Berlin as a UTC instant", so it is
 * computed by formatting the instant in the zone and measuring how far the result moved.
 * `Intl` is the only thing in the platform that knows when Germany changes its clocks, and
 * getting this wrong would silently move every reminder by an hour for half the year.
 */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);

  const field = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");

  // `hour` formats midnight as 24 with hour12:false in some ICU versions.
  const asIfUtc = Date.UTC(
    field("year"),
    field("month") - 1,
    field("day"),
    field("hour") % 24,
    field("minute"),
    field("second"),
  );
  return asIfUtc - at.getTime();
}

/**
 * The instant at which it is `hour`:00 on `day` in the household's time zone.
 *
 * Two passes: the first guesses using UTC, the second corrects with the offset that actually
 * applies at the guessed instant. One pass is wrong for a few hours a year around a clock
 * change; the second removes that, and neither hour the scheduler uses is near 02:00 anyway.
 *
 * MEASURED over all 8 760 hours of 2026: 8 759 round-trip to exactly the wall-clock hour they
 * were asked for. The one that does not is `02:00 on 2026-03-29`, an hour that DOES NOT EXIST
 * in Berlin — the clocks go 01:59 CET -> 03:00 CEST — and it resolves to 03:00 CEST, which is
 * the standard and correct reading of a skipped local time. On the autumn side `02:00 on
 * 2026-10-25` happens twice and this resolves it to the second, CET occurrence,
 * deterministically. Both are the right kind of answer rather than an accident, and neither
 * 08:00 nor 18:00 — the only hours the scheduler asks for — is anywhere near them.
 */
export function localTime(day: string, hour: number, timeZone: string = TIME_ZONE): Date {
  const naive = Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);
  let instant = new Date(naive - zoneOffsetMs(new Date(naive), timeZone));
  instant = new Date(naive - zoneOffsetMs(instant, timeZone));
  return instant;
}

/** The calendar day after `day`. Date arithmetic at UTC midnight, so no time zone is involved. */
export const nextDay = (day: string): string => shiftDay(day, 1);

/** The calendar day before `day`. */
export const previousDay = (day: string): string => shiftDay(day, -1);

const shiftDay = (day: string, by: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);

/**
 * A stored stamp as a Berlin wall clock: `2026-09-12T18:00:00`, or a bare `2026-09-12` where the
 * source gave no time. Null when it is neither. A stamp with no zone costs no conversion.
 */
function wallStamp(stamp: string): string | null {
  const raw = stamp.trim();
  if (hasZone(raw)) {
    const at = instantOf(raw);
    return at === null ? null : localNow(at);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?/.exec(raw);
  return m ? `${m[1]}T${m[2]}${m[3] ?? ":00"}` : null;
}

/** A night may run this long past its start. Beyond it, an earlier end clock is a typo. */
const LONGEST_NIGHT_MS = 18 * 60 * 60 * 1000;

/**
 * The end a source stated as a clock only — `18:00 bis 01:00` — as a stamp in the start's shape.
 *
 * An end clock before the start clock means the next day: a Dorffest stored as ending at 01:00
 * on its own morning was over before it began. Where that would make it run nearly a whole day
 * (`14:00 bis 12:00`) nobody can say what was meant, so there is no end. `clock` is `HH:MM:SS`,
 * and a zone on the start is carried over.
 */
export function endOnClock(startsAt: string, clock: string): string | null {
  const day = startsAt.slice(0, 10);
  const startClock = startsAt.slice(11, 19).padEnd(8, ":00");
  const zone = ZONE_MARKER.exec(startsAt)?.[0] ?? "";
  if (!startsAt.includes("T") || clock >= startClock) return `${day}T${clock}${zone}`;
  const next = `${nextDay(day)}T${clock}`;
  return Date.parse(`${next}Z`) - Date.parse(`${day}T${startClock}Z`) <= LONGEST_NIGHT_MS ? `${next}${zone}` : null;
}

/**
 * When a Termin is over, as a Berlin wall clock to compare with `localNow`.
 *
 * THE ONE RULE, for TypeScript and SQL alike: `core/events.ts` registers this very function as
 * the SQL function `event_end`, so a list, a sheet, a reminder and the harvest cannot disagree.
 *
 *   - no stated end: the close of the day it starts on, which is a display rule and not a fact
 *     about the event (`ends_at` stays NULL);
 *   - a date without a clock: the close of THAT day. Compared as text the bare date sorts before
 *     every time on it, and a three-day market vanished on its last morning;
 *   - an end clock before the start clock on one day: the night after, see `endOnClock`;
 *   - an end at or before the start otherwise: no usable end, so the start day.
 */
export function effectiveEnd(startsAt: string, endsAt: string | null): string {
  const start = wallStamp(startsAt) ?? startsAt.slice(0, 10);
  const closeOfStart = `${start.slice(0, 10)}T23:59:59`;
  const end = endsAt === null ? null : wallStamp(endsAt);
  if (end === null) return closeOfStart;
  if (end.length === 10) return end < start.slice(0, 10) ? closeOfStart : `${end}T23:59:59`;
  if (end > start) return end;
  if (end === start || end.slice(0, 10) !== start.slice(0, 10)) return closeOfStart;
  return endOnClock(start, end.slice(11)) ?? closeOfStart;
}

/**
 * Where a night stops belonging to the day before it.
 *
 * A Dorffest from 18:00 to 01:00 is Saturday's: it is not something to do on Sunday, and it does
 * not "run until Sunday". Nothing a family drives to is over by six in the morning.
 */
export const NIGHT_ENDS = "06:00:00";

/** The day an end belongs to for a reader: the evening's own day when it is over before `NIGHT_ENDS`. */
export function endDayOf(startsAt: string, endsAt: string): string | null {
  const day = dayOfStamp(endsAt);
  const at = wallStamp(endsAt);
  if (day === null || at === null || at.length === 10) return day;
  return at.slice(11) < NIGHT_ENDS && day > (dayOfStamp(startsAt) ?? day) ? previousDay(day) : day;
}
