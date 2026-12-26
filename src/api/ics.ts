import { whenOf } from "../core/public.ts";
import type { PublicEvent } from "../core/public-types.ts";
import { instantOf, localTime, nextDay, previousDay } from "../core/time.ts";

/**
 * One Termin as a calendar file (RFC 5545), for "in den Kalender" on a phone.
 *
 * Says what the announcement says: a Termin without a time is an all-day entry, and one without a
 * usable end has none. The reminder comes the evening before, when there is still time to check
 * whether it takes place.
 */

/** The hour of the reminder on the day before, on the clock in Berlin. */
const REMIND_AT_HOUR = 18;

const text = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/[;,]/g, "\\$&").replace(/\r\n|\r|\n/g, "\\n")
    // Any other control character is not allowed in a value and says nothing.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");

/** A line of at most 75 bytes, continued on lines that start with a space; never inside a character. */
function fold(line: string): string {
  const out: string[] = [];
  let bytes = 0;
  let part = "";
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) {
      out.push(part);
      part = " ";
      bytes = 1;
    }
    part += char;
    bytes += size;
  }
  return [...out, part].join("\r\n");
}

const utc = (at: Date): string => `${at.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
const date = (day: string): string => day.replaceAll("-", "");

/** The venue in the announcement's words, with the town where the words leave it out. Null without a venue or a town. */
export function addressOf(e: PublicEvent): string | null {
  const venue = e.venue_text?.replace(/\s+/g, " ").trim() ?? "";
  const town = e.municipality.trim();
  const named = venue.toLocaleLowerCase("de").includes(town.toLocaleLowerCase("de"));
  return [venue, named ? "" : town].filter((s) => s !== "").join(", ") || null;
}

export function eventIcs(e: PublicEvent, now: Date): string {
  const when = whenOf(e);
  const day = when.start.slice(0, 10);
  const timed = when.start.length > 10;
  const start = timed ? instantOf(when.start) : null;
  const end = timed && when.end !== null ? instantOf(when.end) : null;

  const reminder = localTime(previousDay(day), REMIND_AT_HOUR);
  const ahead = start === null ? 6 * 60 : Math.round((start.getTime() - reminder.getTime()) / 60_000);
  const address = addressOf(e);
  const host = URL.canParse(e.app_url) ? new URL(e.app_url).host : "wohin-heute";

  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Wohin heute//Termine//DE",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    // The same Termin fetched again replaces the entry instead of adding a second one.
    `UID:termin-${e.id}@${host}`,
    `DTSTAMP:${utc(now)}`,
    ...(start === null
      // The end of an all-day entry is the first day it is over.
      ? [`DTSTART;VALUE=DATE:${date(day)}`, `DTEND;VALUE=DATE:${date(nextDay(when.end ?? day))}`]
      : [`DTSTART:${utc(start)}`, ...(end === null ? [] : [`DTEND:${utc(end)}`])]),
    `SUMMARY:${text(e.title)}`,
    ...(address === null ? [] : [`LOCATION:${text(address)}`]),
    `DESCRIPTION:${text([
      ...(when.lastDay === null ? [] : [`Läuft laut Ankündigung bis ${when.lastDay.split("-").reverse().map(Number).join(".")}.`]),
      `Vor der Fahrt prüfen: ${e.app_url}`,
    ].join("\n"))}`,
    `URL:${e.app_url}`,
    ...(reminder > now
      ? ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${text(`Morgen: ${e.title}`)}`, `TRIGGER:-PT${ahead}M`, "END:VALARM"]
      : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ].map((line) => `${fold(line)}\r\n`).join("");
}
