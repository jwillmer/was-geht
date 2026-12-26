import { endOnClock } from "../../core/time.ts";
import { clean, titleNorm } from "./municipal-events.ts";

/**
 * Venue calendars: the programme a place we already publish runs on its own website.
 *
 * WHY THIS IS NOT A SIXTH MUNICIPAL FAMILY. Beuren the municipality is already harvested
 * (`hw_typo3`, 10 events) and NONE of them is a museum event: the Freilichtmuseum runs its own
 * programme on its own site and the town calendar does not carry it. That will be true of
 * every venue of this kind — the Wildparks, the Besucherbergwerke, the Schaubetriebe — so the
 * class is worth its own shape rather than a fake municipality row.
 *
 * The shape differs from a municipal calendar in exactly two ways, and both are improvements:
 *
 *   The event is attached to an outing BY IDENTITY. The config row names outing 3984; nothing
 *   is matched. That is what makes it safe where the destination.one experiment was 59% wrong
 *   — that failure was coordinate MATCHING, and there is no matching step here.
 *
 *   The coordinate is the venue's, not the town centroid's, because this database already
 *   holds it (harvested from OSM for the outing itself). `coord_precision = 'venue'` records
 *   which of the two a row carries.
 *
 * THE TRAP THIS PARSER EXISTS TO SURVIVE: the Beuren page prints no year. A row reads
 * `SO 29.03.` and nothing else, and 29 March is a Sunday in some years and not in others. The
 * weekday prefix the source itself publishes is the check — see `resolveYear` — and a date
 * that does not resolve to exactly one year in a three-year window is REFUSED rather than
 * guessed. Measured on the live page: 150 of 150 dated rows resolve uniquely, 132 of them
 * carry the date again in their own URL slug (`010926-…`), and all 132 agree with the weekday
 * resolution. The one refusal in the corpus is `SO 17.05` in a recurring block, which is
 * missing its trailing dot — a formatting stray, refused rather than repaired.
 */

/** One venue event. Same core shape as a municipal event, plus what the card asks for. */
export type VenueEvent = {
  externalId: string;
  title: string;
  startsAt: string;
  endsAt: string | null;
  allDay: boolean;
  summary: string | null;
  venueText: string | null;
  organizer: string | null;
  url: string | null;
  /** The source's own words. NULL means it published nothing — which is not "free". */
  price: string | null;
  /** The source's own sentence about registration, limits or cancellation. Never a boolean. */
  signup: string | null;
  /**
   * Who the source says it is for, in its own words — a `Zielgruppe:` line, or a category that
   * names an audience. NULL for a category like MITMACHEN, which says what you do rather than
   * who for, and NULL wherever the museum did not say.
   */
  audience: string | null;
};

export type VenueFamily = "beuren_listing";

const WEEKDAYS: Record<string, number> = {
  SO: 0, MO: 1, DI: 2, MI: 3, DO: 4, FR: 5, SA: 6,
};

/**
 * Which year does `SO 29.03.` mean?
 *
 * The source prints a weekday and a day-month and never a year, so the year is not read, it is
 * DEDUCED and then verified: of the three years around today, keep the ones on which that
 * date really falls on that weekday. Exactly one survivor is an answer; none or several is a
 * refusal, because a page that carries dates from both sides of today — this one does — turns
 * a guess into a stale event at the front of the deck.
 *
 * Three years rather than more: a museum publishes the season it is in, and widening the
 * window makes ambiguity likelier without making the page any more informative. A 29 February
 * that does not exist in a candidate year drops out on its own.
 *
 * Within three CONSECUTIVE years a fixed date cannot fall on the same weekday twice — the day
 * advances by one, or two across a leap day — so the refusal that actually fires is the
 * no-candidate one. The several-candidates branch is there because the window is a constant
 * somebody may widen, and a wider window is exactly where it starts firing.
 */
export function resolveYear(
  day: number,
  month: number,
  weekday: string,
  today: Date,
): number | null {
  const wanted = WEEKDAYS[weekday];
  if (wanted === undefined) return null;
  const hits: number[] = [];
  for (let y = today.getFullYear() - 1; y <= today.getFullYear() + 1; y++) {
    const d = new Date(y, month - 1, day);
    if (d.getFullYear() !== y || d.getMonth() !== month - 1 || d.getDate() !== day) continue;
    if (d.getDay() === wanted) hits.push(y);
  }
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** `HH:MM–HH:MM Uhr`, `HH:MM Uhr`, or nothing at all. En dash, em dash and hyphen all occur. */
function parseTimes(raw: string | null): { start: string | null; end: string | null } {
  const m = /(\d{1,2}):(\d{2})\s*(?:[–—-]\s*(\d{1,2}):(\d{2}))?/.exec(raw ?? "");
  if (!m) return { start: null, end: null };
  const start = `${pad(Number(m[1]))}:${m[2]}:00`;
  const end = m[3] ? `${pad(Number(m[3]))}:${m[4]}:00` : null;
  return { start, end };
}

const field = (block: string, cls: string): string | null => {
  const m = new RegExp(`class='${cls}'>([^]*?)</(?:div|p)>`).exec(block);
  return m ? clean(m[1]) : null;
};

/**
 * The listing writes `Kosten: 2,00 € pro Filzei`, the detail page writes the same figure under
 * a `<strong>Kosten:</strong>` label. Dropping the label from the first keeps one field
 * meaning one thing; the price itself is untouched.
 */
const stripPriceLabel = (v: string | null): string | null =>
  v === null ? null : (v.replace(/^(?:Kosten|Preis)\s*:\s*/i, "").trim() || null);

/**
 * A category is an audience statement only when it names one.
 *
 * The museum files events under FAMILIEN-FERIEN-PROGRAMM, MITMACHEN, ERLEBEN, ERFAHREN,
 * GENIESSEN and two season markers. Only the first says WHO the event is for; the rest say
 * what you do there, and reading them as an audience would be inventing one.
 */
const audienceCategory = (category: string | null): string | null =>
  category !== null && /FAMILIEN/i.test(category) ? category : null;

const slugOf = (href: string): string => href.replace(/\/+$/, "").split("/").pop() ?? href;

/**
 * `unterzeile` IS NOT AN ORGANISER, and reading it as one was a measured bug.
 *
 * It looked like a credit line — `mit dem Team Gästeführung`, ×14 — so the first version of
 * this parser put it in `organizer`. Over the 44 harvested rows it is a credit 20 times and
 * free prose the rest: `Alle, die beim Ernten mithelfen, haben freien Eintritt.`, and a
 * 480-character paragraph beginning `Aktionstag rund um das Kulturgut Streuobst…` that runs
 * on into three sentences about Streuobstwiesen. That put a description in a field a
 * browsable Veranstalter list would have to read, and it also leaked into the family rule,
 * which scans `organizer` for child words: `Moschtfescht` was accepted on the words `die
 * ganze Familie` buried in that paragraph — precisely the prose-is-not-an-audience mistake
 * `docs/findings.md` records.
 *
 * So `organizer` is NULL on every row from this page, and that is the correct value rather
 * than a gap: the museum is the organiser, the config row names it, and `core/hosts.ts`
 * resolves it from there. The sub-line itself is kept — it is the source's own words and the
 * only prose the listing carries — but as what it is, part of the description.
 */
const subLine = (block: string): string | null => field(block, "unterzeile");

/** The category the museum files an event under, plus its sub-line, in that order. */
const listingSummary = (block: string): string | null =>
  [field(block, "oberzeile"), subLine(block)].filter((p) => p !== null && p !== "").join(" ") || null;

/**
 * The `/veranstaltungen/` page: a dated section per month, then a recurring section.
 *
 * Both are server-rendered with stable classes — `row`, `wochentag`, `datum`, `uhrzeit`,
 * `inhalt`, and inside it `oberzeile` (a category), `titel`, `unterzeile` (who runs it),
 * `kosten`, `anmeldepflichtig`. Verified over the whole live page rather than one block:
 * 150 dated rows, every one of them carrying `wochentag`+`datum`+`uhrzeit`, and 8 recurring
 * blocks.
 */
export function parseBeurenListing(html: string, baseUrl: string, today: Date): VenueEvent[] {
  const out: VenueEvent[] = [];
  const origin = new URL(baseUrl).origin;

  for (const block of html.split("<div class='row").slice(1)) {
    if (/class='zeit'/.test(block)) {
      out.push(...parseRecurringBlock(block, origin, today));
      continue;
    }

    const dm = /class='datum'>(\d{2})\.(\d{2})\.<\/div>/.exec(block);
    const wm = /class='wochentag'>([A-Z]{2})<\/div>/.exec(block);
    if (!dm || !wm) continue;

    const year = resolveYear(Number(dm[1]), Number(dm[2]), wm[1] ?? "", today);
    if (year === null) continue;
    const date = `${year}-${dm[2]}-${dm[1]}`;

    const titleMatch = /class='titel'>([^]*?)<\/p>/.exec(block);
    if (!titleMatch) continue;
    const title = clean(titleMatch[1] ?? "");
    if (!title) continue;
    const href = /<a href='([^']+)'/.exec(titleMatch[1] ?? "")?.[1] ?? null;

    const { start, end } = parseTimes(field(block, "uhrzeit"));
    out.push({
      externalId: `${date}#${href ? slugOf(href) : titleNorm(title)}`,
      title,
      startsAt: start ? `${date}T${start}` : date,
      endsAt: end ? endOnClock(start ? `${date}T${start}` : date, end) : null,
      allDay: start === null,
      // The category the museum files it under — FAMILIEN-FERIEN-PROGRAMM, MITMACHEN,
      // ERLEBEN — followed by the sub-line under the title. Both are the source's own words
      // and both are description; a detail page supplies fuller prose where it exists.
      summary: listingSummary(block),
      venueText: null,
      // Never the sub-line. See `subLine` for the measurement behind that.
      organizer: null,
      url: href ? new URL(href, origin).toString() : null,
      price: stripPriceLabel(field(block, "kosten")),
      signup: field(block, "anmeldepflichtig"),
      audience: audienceCategory(field(block, "oberzeile")),
    });
  }
  return out;
}

/**
 * A recurring block: one title, one time, and either a list of dates or a prose rule.
 *
 * `jeweils ab 11:00 Uhr: SO 29.03. | SO 19.04. | …` enumerates its own occurrences and each
 * one becomes a row. `erster Dienstag im Monat` and `14-tägig Samstag` do not: they are real
 * recurring events with no date this parser could read, so they yield NOTHING rather than a
 * computed date the museum never published. Six of the eight blocks are of that kind, and a
 * recurrence rule turned into occurrences would also put the same feeding-the-animals card at
 * the front of the deck every single day.
 */
function parseRecurringBlock(block: string, origin: string, today: Date): VenueEvent[] {
  const zeit = /class='zeit'>([^]*?)<\/div>/.exec(block)?.[1] ?? "";
  const titleMatch = /class='titel'>([^]*?)<\/p>/.exec(block);
  const title = titleMatch ? clean(titleMatch[1] ?? "") : null;
  if (!title) return [];
  const href = titleMatch ? (/<a href='([^']+)'/.exec(titleMatch[1] ?? "")?.[1] ?? null) : null;

  const header = clean(/<strong>([^]*?)<\/strong>/.exec(zeit)?.[1] ?? "");
  const { start, end } = parseTimes(header);

  const out: VenueEvent[] = [];
  const notes: string[] = [];
  for (const line of zeit.split(/<br\s*\/?>/i)) {
    // The trailing dot is required. `SO 17.05` — the one stray on the live page — is refused
    // rather than repaired: a source that formats a date inconsistently is a source whose
    // dates we have not understood, and the cost of the refusal is one occurrence.
    const dates = [...line.matchAll(/\b([A-Z]{2})\s+(\d{2})\.(\d{2})\.(?!\d)/g)];
    const rest = clean(line.replace(/<strong>[^]*?<\/strong>/g, "").replace(/\b[A-Z]{2}\s+\d{1,2}\.\d{1,2}\.?/g, " ").replace(/\|/g, " "));
    if (dates.length === 0) {
      if (rest) notes.push(rest);
      continue;
    }
    for (const d of dates) {
      const year = resolveYear(Number(d[2]), Number(d[3]), d[1] ?? "", today);
      if (year === null) continue;
      const date = `${year}-${d[3]}-${d[2]}`;
      out.push({
        externalId: `${date}#${href ? slugOf(href) : titleNorm(title)}`,
        title,
        startsAt: start ? `${date}T${start}` : date,
        endsAt: end ? endOnClock(start ? `${date}T${start}` : date, end) : null,
        allDay: start === null,
        // Whatever the source wrote beside this date — a speaker's name, usually — after
        // the block's own sub-line, which describes the series as a whole.
        summary: [subLine(block), rest].filter((p) => p !== null && p !== "").join(" ") || null,
        venueText: null,
        // The museum is the organiser and the config names it; the sub-line is prose.
        organizer: null,
        url: href ? new URL(href, origin).toString() : null,
        price: null,
        signup: null,
        audience: audienceCategory(field(block, "oberzeile")),
      });
    }
  }
  // A line carrying no date at all is about the whole series — "Treffpunkt Parkplatz P1,
  // Freilichtmuseum Beuren" — so it belongs to every row it was published above.
  if (notes.length > 0) {
    for (const ev of out) ev.venueText = notes.join(" · ");
  }
  return out;
}

/**
 * What a detail page adds, and only what it publishes.
 *
 * The listing is one request and carries title, date, time and category. The detail page
 * carries the prose and a block of labelled lines — measured over the 33 upcoming events:
 * `Treffpunkt` 8, `Kosten` 6, `Anmeldung`/`Voranmeldung` 4, `Zielgruppe` 3. Sparse, but they
 * are the only place the museum publishes a price, a registration condition or a stated
 * audience, and each of those is a field the card asks for and the family rule reads.
 *
 * Every field stays NULL where the page says nothing. Nothing here is composed.
 */
export function applyBeurenDetail(ev: VenueEvent, html: string): VenueEvent {
  const body = /class='c-text[^']*'>([^]*?)<\/div>/.exec(html)?.[1];
  if (!body) return ev;

  const labelled = (...labels: string[]): string | null => {
    for (const label of labels) {
      const m = new RegExp(`<strong>\\s*${label}\\s*:</strong>([^]*?)(?:<br|</p>)`).exec(body);
      const v = m ? clean(m[1]) : null;
      if (v) return v;
    }
    return null;
  };

  // The prose paragraphs, which are the ones with no labelled lines in them.
  const prose = [...body.matchAll(/<p>([^]*?)<\/p>/g)]
    .map((m) => m[1] ?? "")
    .filter((p) => !/<strong>[^<]*:<\/strong>/.test(p))
    .map((p) => clean(p))
    .filter((p): p is string => p !== null);

  const summary = [ev.summary, ...prose]
    .filter((p): p is string => p !== null && p !== "")
    .join(" ");

  const groupSize = labelled("Gruppengröße", "Gruppengr&ouml;&szlig;e");
  const signup = [labelled("Anmeldung", "Voranmeldung"), groupSize]
    .filter((p): p is string => p !== null)
    .join(" · ");

  return {
    ...ev,
    summary: summary || ev.summary,
    // The stated audience is the strongest thing the museum publishes about suitability, and
    // it belongs in its own field rather than buried in prose the family rule must not read.
    audience: labelled("Zielgruppe") ?? ev.audience,
    venueText: labelled("Treffpunkt", "Veranstaltungsort", "Ort") ?? ev.venueText,
    price: ev.price ?? labelled("Kosten"),
    signup: signup || ev.signup,
  };
}

export function parseVenueFamily(
  family: VenueFamily,
  body: string,
  baseUrl: string,
  today: Date,
): VenueEvent[] {
  switch (family) {
    case "beuren_listing":
      return parseBeurenListing(body, baseUrl, today);
  }
}
