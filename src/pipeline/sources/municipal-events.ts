import { normalizeName } from "../../lib/geo.ts";
import { endOnClock, nextDay, NIGHT_ENDS, previousDay } from "../../core/time.ts";

/**
 * Municipal event calendars: seven families, sixty-six towns, one shape out.
 *
 * A census of every municipality holding an outing within the hour (218 of them, artefact in
 * the session log) found that the reachable ones are not 218 bespoke websites — they are a
 * handful of shared platforms. That is the whole reason this file is small:
 *
 *   hw_typo3          54 towns   one vendor's TYPO3 template, server-rendered
 *   kommone_ics        7 towns   the dvv-bw portal platform, a real iCalendar feed
 *   jsonld             3 towns   schema.org/Event in a <script type="application/ld+json">
 *   contao_microdata   1 town    Contao's calendar with itemprop="startDate"  (Eningen)
 *   contao_epoch       1 town    Contao's other module, epoch pair in the href (Walddorfhäslach)
 *   tec_ics            1 town    WordPress "The Events Calendar" iCal export (Tübingen, via
 *                                Kulturnetz Tübingen e.V.; added 2026-11-26)
 *   hitcom_api         2 towns   hitcom "ceasy" JSON list behind the page (Metzingen, Pfullingen;
 *                                added 2026-11-26, read by `hitcom-events.ts`)
 *
 * EVERY ONE OF THESE WAS VERIFIED AGAINST REAL MARKUP before it was written, most on several
 * municipalities at once. An unverified family is not here, because a parser guessed from one
 * page's shape is a wrong-place bug waiting for a template change. `docs/findings.md` carries
 * the census numbers and the trap that produced them.
 *
 * WHAT THIS FILE REFUSES TO DO. It does not geocode a venue string, and it does not attach an
 * event to an outing. Both were measured on the destination.one event pool and both failed:
 * matching by coordinate at 150 m was 59% wrong, because a municipality files an event at its
 * own default point and 100 m of a dense old town spans four unrelated landmarks. The venue
 * text a municipality wrote is evidence and is carried through verbatim; a coordinate derived
 * from it would be invention.
 */

/** One event, however it was parsed. `endsAt` is null when the source states no end. */
export type MunicipalEvent = {
  externalId: string;
  title: string;
  startsAt: string;
  endsAt: string | null;
  allDay: boolean;
  summary: string | null;
  venueText: string | null;
  organizer: string | null;
  url: string | null;
  /**
   * The venue's own coordinate, when the calendar published one — NOT a geocode.
   *
   * Only `hw_typo3` supplies this, and only for 148 of its 529 records: the template prints
   * an OpenStreetMap link beside the address whose `mlat`/`mlon` are the point the town's own
   * CMS holds for that Termin. Absent everywhere else, and absent is the honest answer that
   * leaves the event on its municipality centroid.
   */
  lat?: number | null;
  lon?: number | null;
  /**
   * The categories the calendar files the event under, verbatim. Only the ICS families carry
   * them (`CATEGORIES`), and they are NOT an audience: see `parseIcs`.
   */
  categories?: string[];
  /** The calendar's own status field says it does not take place. Absent when it says nothing. */
  cancelled?: boolean;
};

export type Family =
  | "contao_microdata"
  | "contao_epoch"
  | "hw_typo3"
  | "kommone_ics"
  | "tec_ics"
  | "jsonld"
  /** hitcom "ceasy" sites: a JSON list behind the page, read by `hitcom-events.ts`. */
  | "hitcom_api";

/**
 * The named entities these CMSes actually emit, counted over the 66 cached calendar pages.
 *
 * This table is not decoration. `&ndash;` occurs 431 times in that corpus and is the very
 * separator `contaoLabelEnd` reads an end time out of, so folding it into a space silently
 * turns `07:00–13:00` into an event with no stated end. The umlaut entities are rarer (66
 * occurrences) but worse where they land: `Kr&ouml;nungsfest` without them reads
 * `Kr nungsfest`, which is a wrong fact on a card rather than a missing one.
 */
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "–", mdash: "—", hellip: "…", middot: "·", euro: "€", deg: "°",
  laquo: "«", raquo: "»", bdquo: "„", ldquo: "“", rdquo: "”",
  sbquo: "‚", lsquo: "‘", rsquo: "’",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß",
};

/** A code point, or null where the reference is out of range and cannot be trusted. */
function codePoint(n: number): string | null {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : null;
}

/**
 * Entities are resolved in ONE pass, deliberately.
 *
 * Decoding `&amp;` first and named references second would turn the literal text `&amp;ndash;`
 * into a dash, which is a different string from the one the municipality published.
 */
const decodeEntities = (s: string): string =>
  s.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-zA-Z]{2,8});/gi, (whole, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) return codePoint(parseInt(ref.slice(2), 16)) ?? whole;
    if (ref.startsWith("#")) return codePoint(Number(ref.slice(1))) ?? whole;
    return ENTITIES[ref] ?? " ";
  });

const stripTags = (s: string): string => s.replace(/<[^>]+>/g, " ");

/**
 * Strip, decode ONCE, strip again.
 *
 * The second strip is not belt-and-braces. Untermarchtal's JSON-LD carries its description
 * double-encoded — `&lt;p&gt;Habt Vertrauen…&lt;/p&gt;` — so decoding correctly turns escaped
 * markup back into real tags that the first pass never saw. Decoding a second time instead
 * would be wrong for the opposite reason: it would read the literal text `&amp;lt;` as a tag
 * the municipality never wrote.
 *
 * Exported because `venue-events.ts` reads the same kind of hand-written German CMS markup and
 * must decode it identically; two copies of this table would drift.
 */
export const clean = (s: string | null | undefined): string | null => {
  const v = stripTags(decodeEntities(stripTags(s ?? "")))
    // A literal two-character `\n`, which both JSON-LD towns' encoder leaves at the end of
    // every description. The same double-escaping RFC 5545 forces `parseIcs` to undo; here it
    // is the platform's own doing rather than the spec's, and the alternative is a card that
    // reads `… Terminreservierung beim Blutspendetermin \n`.
    .replace(/\\[rn]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return v || null;
};

/**
 * The shortest thing that can be a title.
 *
 * Same argument as `MIN_TEXT_CHARS` in `destination-one.ts`: a one-character title is not a
 * terse event, it is a broken record, and the family cannot tell which from a card.
 */
const usableTitle = (s: string | null): s is string =>
  s !== null && s.length >= 3 && /\p{L}{2}/u.test(s);

// ─────────────────────────────────────────────────────────── Contao, microdata (Eningen)

/**
 * Contao's calendar module, which publishes schema.org microdata inline.
 *
 * `<time datetime="2026-09-02T07:00:00+02:00" itemprop="startDate">02.09.2026, 07:00–13:00</time>`
 *
 * The `datetime` attribute carries the START only; the visible label carries the range. Four
 * label shapes appear across Eningen's 134 records and only 47 state an end at all:
 *
 *   `02.09.2026, 07:00–13:00`   start and end time, same day
 *   `08.09.2026, 18:00`         start time, no end        ← 72 of them
 *   `09.09.2026`                all day, single day
 *   `05.09.2026–07.09.2026`     all day, multi-day
 *
 * The end is therefore read from the LABEL when it is there and left NULL when it is not.
 * Inventing "probably two hours" would be exactly the fabrication ADR 0002 forbids, and the
 * read path already knows how to show an event whose end nobody stated.
 *
 * Contao PRE-EXPANDS recurrence into one block per occurrence — 134 blocks for 106 distinct
 * events, the Wochenmarkt appearing sixteen times — so there is no RRULE to expand here. That
 * is a real difference from destination.one, whose `timeIntervals` carries `freq`/`repeatUntil`
 * and needs expanding; read what the source in front of you actually does.
 */
export function parseContaoMicrodata(html: string, baseUrl: string): MunicipalEvent[] {
  const out: MunicipalEvent[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<div class="event[^"]*">([\s\S]*?)(?=<div class="event[^"]*">|<\/div>\s*<\/div>\s*<\/div>|$)/gi)) {
    const block = m[1] ?? "";
    const href = /<h[34][^>]*>\s*<a href="([^"]+)"/i.exec(block)?.[1] ?? null;
    const title = clean(/<h[34][^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1]);
    const t = /<time datetime="([^"]+)"[^>]*>([\s\S]*?)<\/time>/i.exec(block);
    if (!usableTitle(title) || !t) continue;

    const startsAt = t[1] ?? "";
    const label = clean(t[2]) ?? "";
    const allDay = !startsAt.includes("T");
    const endsAt = contaoLabelEnd(startsAt, label);

    const externalId = href ? href.replace(/^.*\/([^/]+)\.html.*$/, "$1") : `${title}@${startsAt}`;
    const key = `${externalId}@${startsAt}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      externalId: key,
      title,
      startsAt,
      endsAt,
      allDay,
      summary: clean(/itemprop="description"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1]),
      venueText: stripOrtPrefix(clean(/<p class="location">([\s\S]*?)<\/p>/i.exec(block)?.[1])),
      organizer: null,
      url: href ? absolute(href, baseUrl) : null,
    });
  }
  return out;
}

/** `Ort: Waldfreibad Eningen` -> `Waldfreibad Eningen`. */
const stripOrtPrefix = (s: string | null): string | null =>
  s ? s.replace(/^Ort:\s*/i, "").trim() || null : null;

/**
 * The end instant a Contao label states, or null.
 *
 * Only two of the four shapes carry one. `07:00–13:00` gives an end time on the start's own
 * date, or on the night after it when the clock runs past midnight (`18:00–01:00`); `05.09.2026–07.09.2026` gives an end date. Everything else returns null rather than a
 * default.
 */
export function contaoLabelEnd(startsAt: string, label: string): string | null {
  const timeRange = /(\d{2}):(\d{2})\s*[–-]\s*(\d{2}):(\d{2})/.exec(label);
  if (timeRange && startsAt.includes("T")) {
    return endOnClock(startsAt, `${timeRange[3]}:${timeRange[4]}:00`);
  }
  const dateRange = /(\d{1,2})\.(\d{1,2})\.(\d{4})\s*[–-]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(label);
  if (dateRange) {
    const [, , , , d, mo, y] = dateRange;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  return null;
}

// ───────────────────────────────────────────────── Contao, epoch pair (Walddorfhäslach)

/**
 * Contao's other calendar module, which states both instants in the link itself.
 *
 * `href="…/event/kraemermarkt-1749.html?day=20260910&times=1788991200,1789077599"`
 *
 * `times` is a start,end pair of UNIX SECONDS — the most unambiguous thing any of these five
 * sources offers, since there is no timezone or label to interpret. The title comes from the
 * `title` attribute, which this template writes as `Krämermarkt in der Hauptstraße (Donnerstag,
 * 10.09.2026)`; the parenthesised date is stripped because it is a rendering of `times`, not
 * an independent fact.
 */

/**
 * The template's own `(Weekday, DD.MM.YYYY[, HH:MM[–HH:MM]])` suffix.
 *
 * A timed event puts the clock AFTER the date — `(Freitag, 11.09.2026, 15:00)` — so a pattern
 * anchoring the date to the closing bracket misses every one of them: 89 of Walddorfhäslach's
 * 152 titles kept a parenthesised date on the card. The weekday is required rather than
 * assumed, so a title that genuinely ends in a bracketed date keeps it.
 */
const TEMPLATE_DATE_SUFFIX =
  /\s*\((?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag),\s*\d{1,2}\.\d{1,2}\.\d{4}[^)]*\)\s*$/;
export function parseContaoEpoch(html: string, baseUrl: string): MunicipalEvent[] {
  const out: MunicipalEvent[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(
    /<a[^>]+href="([^"]*\/(?:event|veranstaltung)\/([^"?]+)\.html\?[^"]*times=(\d{9,11}),(\d{9,11})[^"]*)"[^>]*title="([^"]*)"/gi,
  )) {
    const [, href, slug, startS, endS, rawTitle] = m;
    const startSec = Number(startS);
    const endSec = Number(endS);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
    const title = clean((rawTitle ?? "").replace(TEMPLATE_DATE_SUFFIX, ""));
    if (!usableTitle(title)) continue;

    const startsAt = new Date(startSec * 1000).toISOString();
    // This template encodes an all-day event as 00:00:00 to 23:59:59 local.
    const allDay = endSec - startSec >= 86_399;
    const key = `${slug}@${startSec}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      externalId: key,
      title,
      startsAt,
      endsAt: new Date(endSec * 1000).toISOString(),
      allDay,
      summary: null,
      venueText: null,
      organizer: null,
      url: absolute(href ?? "", baseUrl),
    });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────── hw_ TYPO3 (54 towns)

/**
 * One vendor's TYPO3 municipal template — by far the largest family in the region.
 *
 * Verified on Lenningen, Schönaich, Neckartailfingen and Gäufelden, each robots-checked
 * separately. The list is SERVER-RENDERED, which cost an hour to establish because the first
 * date on the page belongs to the search form's datepicker placeholder: reading the markup
 * around that one makes the page look empty and the family look like a dead end.
 *
 * The dates are German rather than ISO, so this is not a machine-readable feed — but every
 * field sits in a stable semantic class and each record carries its own id, which is a real
 * contract:
 *
 *   <div class="hw_fe__record hwveranstaltung__record" id="hwveranstaltung__record__3455">
 *     <h3 class="hw_record__title">…      hw_record__date   "18.09.2026 bis 19.09.2026"
 *     hw_record__time  hw_record__organizer  hw_record__simpleLocation
 *
 * TWO TRAPS, both of which returned an empty parse that looked like an upstream change:
 * the value cell opens with a visually-hidden `<span class="sr-only">Datum</span>`, so the
 * inner `hw_record__value__text` has to be taken rather than the cell; and a pattern built
 * from a JS STRING needs `[^]`, because `'[\s\S]'` collapses to the character class `[sS]`
 * before RegExp ever sees it.
 *
 * The template paginates at ten, so one page is a floor rather than a town's whole calendar;
 * `collectPages` follows the template's own "Seite weiter" link for this family only.
 */
const HW_RECORD = /<div class="[^"]*hwveranstaltung__record[^"]*"[^>]*id="hwveranstaltung__record__(\d+)"[^>]*>/gi;

function hwField(block: string, name: string): string | null {
  const cell = new RegExp(`<div class="[^"]*hw_record__${name}[^"]*"[^>]*>([^]*?)</div>`, "i").exec(block);
  if (!cell) return null;
  const value = /<span class="[^"]*hw_record__value__text[^"]*"[^>]*>([^]*?)<\/span>/i.exec(cell[1] ?? "");
  return clean(value ? value[1] : cell[1]);
}

/** `18.09.2026` -> `2026-09-18`, or null. Never a guess. */
export function germanDate(s: string | null): string | null {
  const m = /^\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s*$/.exec(s ?? "");
  if (!m) return null;
  const [, d, mo, y] = m;
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * The link to one hw_ record's own page, identified by the id the record already carries.
 *
 * The template writes it as `/pfad/zum/kalender/506/kindertriathlon`, and 506 is the same
 * number as the block's `hwveranstaltung__record__506` — which is what makes this safe to
 * pick out of a block that also holds an organiser's website, an Apple Maps link and an
 * OpenStreetMap link. Matching the id rather than "the first href that looks like a page"
 * is the difference between the Termin and the Verein that runs it.
 */
function hwDetail(block: string, id: string, baseUrl: string): string | null {
  if (!id) return null;
  const href = new RegExp(`href="(/[^"]*/${id}/[^"]*)"`).exec(block)?.[1];
  return href ? absolute(href, baseUrl) : null;
}

/**
 * The point the town's own CMS holds for this Termin, off the record's OpenStreetMap link.
 *
 * Published evidence, not a geocode and not a guess — which is why it outranks the
 * municipality centroid without asking anybody. The sanity check that it is anywhere near the
 * town it claims belongs to the writer, which is the only side that knows the centroid.
 */
function hwPoint(block: string): { lat: number; lon: number } | null {
  const m = /openstreetmap\.org\/\?mlat=(-?\d+(?:\.\d+)?)&(?:amp;)?mlon=(-?\d+(?:\.\d+)?)/i.exec(block);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

/**
 * The street address out of the record's Apple Maps link.
 *
 * The template writes `?q={title},{street}{number},{postcode}{town}` with the spaces squeezed
 * out of the last two — `Kindertriathlon,Tomerdinger Straße17,89160Dornstadt`. All 213 links
 * across the 54 cached listings have exactly three fields, so the address is read from the
 * END: the last field must open with a postcode, and the one before it is the street. Reading
 * from the front would break on the 40-odd titles that contain a comma of their own.
 *
 * 201 of the 213 carry a postcode and 177 a house number. The 24 that name a street without a
 * number (`Rathausplatz`, `Auwiesen`) are returned as they are and declined later by
 * `venueAddress`, which is the one place that decides what is addressable.
 */
export function hwMapsAddress(block: string): string | null {
  const raw = /maps\.apple\.com\/\?q=([^"']+)/i.exec(block)?.[1];
  if (!raw) return null;
  let q: string;
  try {
    q = decodeURIComponent(decodeEntities(raw).replace(/\+/g, " "));
  } catch {
    return null;
  }
  const fields = q.split(",").map((f) => f.trim());
  if (fields.length < 3) return null;
  const tail = fields[fields.length - 1] ?? "";
  const street = fields[fields.length - 2] ?? "";
  const town = /^(\d{5})\s*(.*)$/.exec(tail);
  if (!town || !street) return null;
  // `Tomerdinger Straße17` -> `Tomerdinger Straße 17`, and `89160Dornstadt` -> `89160
  // Dornstadt`. Split at the last letter-then-digit boundary so `Alte Poststr.` is untouched.
  const spaced = street.replace(/([^\d\s])(\d)/g, "$1 $2");
  const place = `${town[1]}${town[2] ? ` ${town[2]}` : ""}`.trim();
  return `${spaced}, ${place}`;
}

/** Fold the address into the venue line without saying the street twice. */
function withAddress(venue: string | null, address: string | null): string | null {
  if (!address) return venue;
  if (!venue) return address;
  const seen = venue.toLowerCase().replace(/\s+/g, " ");
  const street = (address.split(",")[0] ?? "").toLowerCase().replace(/\s+/g, " ");
  return street && seen.includes(street) ? venue : `${venue}, ${address}`;
}

export function parseHwTypo3(html: string, baseUrl: string): MunicipalEvent[] {
  const out: MunicipalEvent[] = [];
  const starts = [...html.matchAll(HW_RECORD)];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i]?.index ?? 0;
    const to = starts[i + 1]?.index ?? html.length;
    const block = html.slice(from, to);
    const id = starts[i]?.[1] ?? "";

    const title = clean(/<h3 class="hw_record__title"[^>]*>([^]*?)<\/h3>/i.exec(block)?.[1]);
    const dateText = hwField(block, "date");
    if (!usableTitle(title) || !dateText) continue;

    const [startPart, endPart] = dateText.split(/\s*bis\s*/i);
    const startDate = germanDate(startPart ?? null);
    if (!startDate) continue;
    const endDate = endPart ? germanDate(endPart) : null;

    // `hw_record__time` is either "Ganztägig", "19:00 Uhr", or "14:30 Uhr bis 19:30 Uhr".
    const timeText = hwField(block, "time");
    const startClock = /(\d{1,2}):(\d{2})/.exec(timeText ?? "");
    const allDay = !startClock;
    const startsAt = startClock
      ? `${startDate}T${startClock[1]?.padStart(2, "0")}:${startClock[2]}:00`
      : startDate;

    const endClock = /bis\s+(\d{1,2}):(\d{2})/i.exec(timeText ?? "");
    const endTime = endClock ? `${endClock[1]?.padStart(2, "0")}:${endClock[2]}:00` : null;
    const endsAt = endTime === null ? endDate
      : endDate === null ? endOnClock(startsAt, endTime)
      // Several evenings into the night: the last one ends after the last day named. With only
      // two days it may be one night written out, so what the source says stands.
      : endTime < NIGHT_ENDS && endTime < startsAt.slice(11) && endDate > nextDay(startDate)
        ? `${nextDay(endDate)}T${endTime}`
        : `${endDate}T${endTime}`;

    out.push({
      externalId: id,
      title,
      startsAt,
      endsAt,
      allDay,
      summary: null,
      venueText: withAddress(
        hwField(block, "simpleLocation") ?? hwField(block, "location"),
        hwMapsAddress(block),
      ),
      organizer: hwField(block, "organizer"),
      ...(hwPoint(block) ?? {}),
      // The record's own "Mehr erfahren" link, and it was sitting in the block all along.
      // Every one of these 33 upcoming events pointed at the town's calendar INDEX instead —
      // a page that has since paged on, so the Termin the card promised was not on it. All
      // 529 record blocks across the 54 cached listings carry this link, so the fallback is
      // a formality rather than a common case. Root-relative, hence unaffected by <base>.
      url: hwDetail(block, id, baseUrl) ?? baseUrl,
    });
  }
  return out;
}

/**
 * The address of the calendar's next page, read off the template's own pager, or null.
 *
 * The pager is `<nav id="hw__frontend_pagination--hwveranstaltung">`, and the next page is the
 * link titled `Seite weiter`. Two markup generations of the template are live and both were
 * fetched to check: the older writes `<a class="hw_button …" href=… title="Seite weiter">`,
 * the newer wraps the same `<a href=… title="Seite weiter">` in `<hw-button>`. On the last page
 * the newer one prints a disabled `<button>` instead, so "no link" is the template saying it
 * has no more. Only the pager is read: a `Seite weiter` anywhere else on a town's page belongs
 * to some other list, and following it would harvest that list as events.
 *
 * Only a link on the page's own origin is followed. The pager is root-relative everywhere it
 * was seen, so an absolute link to another host is not the template and is declined.
 */
export function hwNextPage(html: string, pageUrl: string): string | null {
  const nav = /<nav\b[^>]*id="hw__frontend_pagination--hwveranstaltung"[^>]*>([^]*?)<\/nav>/i.exec(html)?.[1];
  if (!nav) return null;
  for (const tag of nav.matchAll(/<a\b[^>]*>/gi)) {
    if (!/\btitle="Seite weiter"/i.test(tag[0])) continue;
    const href = /\bhref="([^"]+)"/i.exec(tag[0])?.[1];
    const next = href ? absolute(href, pageUrl) : null;
    if (!next) return null;
    return new URL(next).origin === new URL(pageUrl).origin ? next : null;
  }
  return null;
}

/**
 * The most calendar pages one town may cost per run, page 1 included.
 *
 * This is the availability budget, not a coverage target: 54 `hw_typo3` towns × 8 is at most
 * 432 page requests a night where one page each made 54. Of the three calendars sampled the
 * busiest, Dornstadt, prints ten Termine in about ten days, so it reaches the 60-day window in
 * six or seven pages; Lichtenstein prints about a month in two pages and Grafenberg has two
 * pages in all. The window stop below ends most towns well before the cap, and a town busier
 * than any of these gets eight pages and no more.
 */
export const HW_MAX_PAGES = 8;

/**
 * How much of the calendar was read: `all` of it, `partial` (the list goes on, but we stopped on
 * purpose at the horizon or the page cap), or `broken` (a page is missing in between or at the
 * end, or the pager led nowhere sensible). Only the first two say anything about what is absent.
 */
export type Coverage = "all" | "partial" | "broken";

export type PagedHarvest = {
  events: MunicipalEvent[];
  /** Pages that answered, page 1 included. */
  pagesFetched: number;
  /** Later pages that failed. Their town keeps what the earlier pages gave. */
  pagesFailed: number;
  coverage: Coverage;
};

/**
 * One town's calendar, followed past page 1 where the family paginates.
 *
 * Only `hw_typo3` is followed; every other family is parsed from the one body it already has,
 * exactly as before. For `hw_typo3` the next page is fetched while ALL of these hold:
 *
 *   - the page links a next page (`hwNextPage`) that has not been fetched already;
 *   - fewer than `maxPages` pages have been fetched;
 *   - no event on the last page starts after `horizonDay`: the list is in date order, so a
 *     page that reaches past the window means every page after it is outside it too;
 *   - the last page brought at least one event not seen on an earlier one, so a template
 *     that serves page 1 for every page number cannot spin the loop to its cap.
 *
 * `fetchPage` resolves to the body, to null when robots.txt refuses that page (the crawl stops
 * there, which is not a failure), or throws. A throw ends the crawl and is counted; what the
 * earlier pages gave stands, because one bad page is not a reason to lose a town.
 *
 * The same occurrence printed on both sides of a page boundary (the list moved between two
 * requests) is kept once, by record id and start.
 */
export async function collectPages(
  family: Family,
  firstUrl: string,
  firstBody: string,
  fetchPage: (url: string) => Promise<string | null>,
  opts: { horizonDay: string; maxPages?: number },
): Promise<PagedHarvest> {
  const first = parseFamily(family, firstBody, firstUrl);
  const result: PagedHarvest = { events: first, pagesFetched: 1, pagesFailed: 0, coverage: "all" };
  if (family !== "hw_typo3") return result;

  const maxPages = opts.maxPages ?? HW_MAX_PAGES;
  const seen = new Set(first.map((e) => `${e.externalId}@${e.startsAt}`));
  const visited = new Set([firstUrl]);
  let url = firstUrl;
  let body = firstBody;
  let page = first;

  while (true) {
    const next = hwNextPage(body, url);
    if (!next) break;
    if (result.pagesFetched >= maxPages || page.some((e) => e.startsAt.slice(0, 10) > opts.horizonDay)) {
      result.coverage = "partial";
      break;
    }
    // Every way out from here leaves pages unread that the list says exist.
    result.coverage = "broken";
    if (visited.has(next)) break;
    visited.add(next);

    let nextBody: string | null;
    try {
      nextBody = await fetchPage(next);
    } catch {
      result.pagesFailed++;
      break;
    }
    if (nextBody === null) break;
    result.pagesFetched++;

    const fresh = parseFamily(family, nextBody, next).filter((e) => {
      const key = `${e.externalId}@${e.startsAt}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (fresh.length === 0) break;
    result.events.push(...fresh);
    result.coverage = "all";
    url = next;
    body = nextBody;
    page = fresh;
  }
  return result;
}

// ────────────────────────────────────────────────────────── komm.ONE iCalendar (7 towns)

/**
 * The dvv-bw / komm.ONE portal platform's iCalendar export.
 *
 * `PRODID:-//dvv-bw.de//dvv.Portalplattform//DE`, and it is the best source of the five:
 * Esslingen's feed carries 536 VEVENTs with DTSTART, DTEND and a populated LOCATION on every
 * single one. LOCATION is a full street address — which is worth a sentence, because an
 * earlier report of this work said municipal calendars would offer no venue at all. They do;
 * it is still text, and it is still never geocoded.
 *
 * The feed is advertised in a `data-ical` ATTRIBUTE on a div that exists only once the event
 * module is on the page, so landing on a market-days sub-page finds nothing and makes the town
 * look human-only. `kommOneIcsCandidates` in the stage rebuilds the URL from the page's own
 * `zmservice` id when that happens.
 *
 * RRULE is NOT expanded, and the reason is measured rather than assumed. 37 of the 1 351
 * VEVENTs across the seven feeds carry one. 36 are `FREQ=DAILY` with an `UNTIL` — a run of
 * consecutive days, an exhibition or a Kirbe — and DTSTART..DTEND already spans that run on
 * every one of them (24 exactly, 12 ending a day before UNTIL, none short by more). Expanding
 * those would turn one exhibition into 255 identical daily rows.
 *
 * The 37th is a genuine unexpanded series: `FREQ=WEEKLY;COUNT=23;BYDAY=TH,FR` with DTEND equal
 * to DTSTART. It is stored as its first occurrence and expires after it, so the series goes
 * quiet early. That is the safe direction to be wrong in, and one specimen is not enough to
 * write a COUNT/BYDAY expander against — the same rule that kept the unverified CMS families
 * out of this file.
 *
 * Note the malformed property name while you are here: the portal emits `RRULE;FREQ=DAILY`
 * with a semicolon where RFC 5545 wants a colon, so a matcher written to the spec finds none
 * of them.
 */
/*
 * `tec_ics` is read by the same function. Kulturnetz Tübingen's feed (`?ical=1` on its list
 * view, PRODID `ECPv6.18.5`) was checked against it on 2026-11-26: 23 VEVENTs, no RRULE (the
 * plugin exports each occurrence as its own VEVENT), local times with `TZID=Europe/Berlin`, one
 * all-day run, one without LOCATION, one whose LOCATION is in Reutlingen. It is a separate
 * family only so the komm.ONE stages, which select `source_kind = 'kommone_ics'` and fetch
 * that portal's JSON, never reach these rows. The list view pages (`/page/2/`), but page 1
 * already ran to July 2027, far past the 60-day window, so no pager is followed.
 */
export function parseIcs(text: string): MunicipalEvent[] {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const out: MunicipalEvent[] = [];
  // ICS escapes `,` `;` `\` with a backslash and encodes a break as the two chars `\` `n`.
  const unesc = (v: string | null): string | null =>
    clean((v ?? "").replace(/\\([,;\\])/g, "$1").replace(/\\n/g, " "));

  for (const block of unfolded.split("BEGIN:VEVENT").slice(1)) {
    const body = block.split("END:VEVENT")[0] ?? "";
    const get = (k: string): string | null =>
      new RegExp(`^${k}[^:\\r\\n]*:(.*)$`, "im").exec(body)?.[1]?.trim() ?? null;

    const rawStart = get("DTSTART");
    if (!rawStart || !/^\d{8}/.test(rawStart)) continue;
    const title = unesc(get("SUMMARY"));
    if (!usableTitle(title)) continue;

    const startsAt = icsInstant(rawStart);
    const rawEnd = get("DTEND");
    const categories = icsCategories(body);
    out.push({
      externalId: get("UID") ?? `${title}@${rawStart}`,
      title,
      startsAt,
      endsAt: rawEnd ? icsEnd(startsAt, rawEnd) : null,
      allDay: rawStart.length === 8,
      summary: unesc(get("DESCRIPTION")),
      venueText: unesc(get("LOCATION")),
      organizer: null,
      url: get("URL"),
      ...(categories.length > 0 ? { categories } : {}),
      ...(/^CANCELLED$/i.test(get("STATUS") ?? "") ? { cancelled: true } : {}),
    });
  }
  return out;
}

/**
 * Every `CATEGORIES` value of one VEVENT, in order, each label once.
 *
 * The property may repeat and each holds a comma-separated list; a comma escaped as `\,` is
 * part of a label. Kulturnetz Tübingen writes `CATEGORIES:Family Fun,Gastronomie,Sonstiges`.
 *
 * Carried as data and deliberately NOT handed to the family rule as an audience. On the feed
 * as fetched on 2026-11-26 the four events filed under `Family Fun` were a Friendsgiving
 * dinner, a needle-craft evening (×2) and a quiz night, all at 17:30 or later at the
 * Deutsch-Amerikanisches Institut: the same inherited-label failure `kommone-categories.ts`
 * measured on `Familie & Kinder` (23% strict). `Kinder und Jugend` exists on the site but on
 * no event in that feed, so there is nothing yet to measure it against.
 */
export function icsCategories(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/^CATEGORIES[^:\r\n]*:(.*)$/gim)) {
    for (const raw of (m[1] ?? "").split(/(?<!\\),/)) {
      const label = clean(raw.replace(/\\([,;\\])/g, "$1"));
      if (label && !out.includes(label)) out.push(label);
    }
  }
  return out;
}

/**
 * A DTEND. RFC 5545 makes it EXCLUSIVE, which only shows where it is a date: a market from the
 * 4th to the 6th carries `DTEND;VALUE=DATE:20261207`. A feed that writes the last day itself for
 * a one-day Termin keeps that day.
 */
function icsEnd(startsAt: string, rawEnd: string): string {
  const end = icsInstant(rawEnd);
  if (end.length > 10) return end;
  const last = previousDay(end);
  return last < startsAt.slice(0, 10) ? startsAt.slice(0, 10) : last;
}

/** `20260910T160000Z` -> `2026-09-10T16:00:00Z`; `20260910` -> `2026-09-10`. */
export function icsInstant(raw: string): string {
  const d = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  if (raw.length === 8) return d;
  const t = `${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}`;
  return `${d}T${t}${raw.endsWith("Z") ? "Z" : ""}`;
}

// ───────────────────────────────────────────────────────── schema.org JSON-LD (3 towns)

/**
 * `<script type="application/ld+json">` carrying schema.org/Event nodes.
 *
 * A node needs BOTH a `startDate` and a `name` to be admitted. That pairing is what separates
 * a calendar from a page that merely mentions a date: the census's first gate accepted any
 * single date and scored sixteen towns on what turned out to be one event detail page.
 */
export function parseJsonLd(html: string, baseUrl: string): MunicipalEvent[] {
  const out: MunicipalEvent[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      data = JSON.parse((m[1] ?? "").trim());
    } catch {
      continue; // one malformed block is not a reason to fail a town
    }
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const n = node as Record<string, unknown>;
      if (/Event/i.test(String(n["@type"] ?? "")) && n["startDate"] && n["name"]) {
        const startsAt = String(n["startDate"]);
        const title = clean(String(n["name"]));
        if (usableTitle(title) && /^\d{4}-\d{2}-\d{2}/.test(startsAt)) {
          const key = `${title}@${startsAt}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push({
              externalId: String(n["identifier"] ?? n["url"] ?? key),
              title,
              startsAt,
              endsAt: n["endDate"] ? String(n["endDate"]) : null,
              allDay: !startsAt.includes("T"),
              summary: clean(typeof n["description"] === "string" ? n["description"] : null),
              venueText: venueOf(n["location"]),
              organizer: nameOf(n["organizer"]),
              url: typeof n["url"] === "string" ? absolute(n["url"], baseUrl) : baseUrl,
              ...(/EventCancelled$/.test(String(n["eventStatus"] ?? "")) ? { cancelled: true } : {}),
            });
          }
        }
      }
      for (const v of Object.values(n)) walk(v);
    };
    walk(data);
  }
  return out;
}

const nameOf = (v: unknown): string | null => {
  if (typeof v === "string") return clean(v);
  if (v && typeof v === "object") return clean(String((v as Record<string, unknown>)["name"] ?? ""));
  return null;
};

/** A schema.org Place, flattened to the string a card shows. Address is joined, not parsed. */
function venueOf(v: unknown): string | null {
  if (typeof v === "string") return clean(v);
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  const name = clean(String(p["name"] ?? ""));
  const addr = p["address"];
  let addrText: string | null = null;
  if (typeof addr === "string") addrText = clean(addr);
  else if (addr && typeof addr === "object") {
    const a = addr as Record<string, unknown>;
    addrText = clean(
      [a["streetAddress"], a["postalCode"], a["addressLocality"]].filter(Boolean).join(" "),
    );
  }
  return [name, addrText].filter(Boolean).join(", ") || null;
}

/**
 * A link out of a calendar page, made absolute.
 *
 * ENTITIES COME OUT FIRST. An href arrives as it was written in the markup, and Contao writes
 * `?day=20261018&amp;times=...`. `new URL` has no opinion about HTML, so the `&amp;` survived
 * into the database on 152 stored event links — a query string with a parameter literally
 * named `amp;times`.
 */
function absolute(href: string, baseUrl: string): string | null {
  try {
    return new URL(decodeEntities(href), baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * What relative links on this page actually resolve against.
 *
 * `<base href>` wins over the page's own address, and ignoring it is not a subtle bug: the
 * Walddorfhäslach calendar lives at `/unsere-gemeinde/kulturkalender-terminplan.html` and
 * writes its detail links as `unsere-gemeinde/kulturkalender-terminplan/event/x.html`,
 * intended against the site root that its `<base href="https://www.walddorfhaeslach.com/" />`
 * declares. Resolved against the page instead, every one of them doubled the first segment —
 * `/unsere-gemeinde/unsere-gemeinde/...` — and **all 152 stored links 301'd to the site's
 * front page**. A link that lands the family on a homepage instead of the Termin is exactly
 * the confidently-wrong failure this project's first rule is about, and it is invisible from
 * the harvest's own counters: the row looked complete, because it had a URL.
 *
 * Contao emits `<base>` on every page, so this is a whole-family fix, not one town's patch.
 */
export function documentBase(html: string, baseUrl: string): string {
  const href = /<base\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(html)?.[1];
  if (!href) return baseUrl;
  try {
    return new URL(decodeEntities(href), baseUrl).toString();
  } catch {
    return baseUrl;
  }
}

/**
 * Dispatch to the family a calendar was CENSUSED as. Never guessed from the page.
 *
 * The base is resolved once here rather than inside each parser, so a family that starts
 * emitting relative links cannot quietly opt out of `<base href>` (see `documentBase`). ICS is
 * not markup and has no base to read.
 */
export function parseFamily(family: Family, body: string, baseUrl: string): MunicipalEvent[] {
  if (family === "kommone_ics" || family === "tec_ics") return parseIcs(body);
  const base = documentBase(body, baseUrl);
  switch (family) {
    case "contao_microdata":
      return parseContaoMicrodata(body, base);
    case "contao_epoch":
      return parseContaoEpoch(body, base);
    // The PAGE address, not the document base. This family publishes no per-event link, so
    // `parseHwTypo3` stores its second argument AS the event url — and every one of these
    // calendars carries `<base href="https://www.town.de/">`, so handing it the base would
    // point all 33 events at a town's front page. Two different questions, one string apart.
    case "hw_typo3":
      return parseHwTypo3(body, baseUrl);
    case "jsonld":
      return parseJsonLd(body, base);
    // The calendar page holds no events, only the token for the list behind it.
    case "hitcom_api":
      throw new Error("hitcom_api is read with collectHitcom, not from one page");
  }
}

export const titleNorm = (title: string): string => normalizeName(title);
