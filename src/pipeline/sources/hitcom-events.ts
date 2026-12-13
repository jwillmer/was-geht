import { clean, type MunicipalEvent, type PagedHarvest } from "./municipal-events.ts";

/**
 * hitcom "ceasy" municipal sites (Metzingen, Pfullingen): the calendar list behind the page.
 *
 * The calendar page is an empty shell holding one custom element,
 *
 *   <disgovery-list-widget endpoint="https://www.<town>.de/api/event/list/event-appointment"
 *                          document="def502…" limit="24" …>
 *
 * and a plain GET of `endpoint?document=<token>&limit=24&page=N` answers JSON:
 * `{ meta: { total }, buckets, results, results_length }`, where `results` is ONE HTML STRING of
 * cards. Verified on both towns on 2026-11-26 (pages 1 and 2 each, fixtures in
 * `src/pipeline/fixtures/hitcom-*`). The token is the site's own encrypted list definition and
 * is read off the page on every run; a stored copy would outlive the next CMS deploy.
 *
 * WHAT A CARD SAYS, and what it does not:
 *
 *   <time class="card-date" datetime="2026-11-27 17:00:00">…<span class="card-date__to">bis 23. Januar</span>
 *   <a href="https://www.pfullingen.de//Weihnachtsmarkt-2026-event-appointment7988">Weihnachtsmarkt 2026</a>
 *   <span class="button--event-appointments">3 Termine</span>
 *
 * THE CARD'S LINK DOES NOT OPEN EVERYWHERE. Metzingen prints `https://www.metzingen.de/%2F<slug>`,
 * which answers 404 with or without the `%2F`; Pfullingen prints `https://www.pfullingen.de//<slug>`.
 * The slug under the calendar page, `<calendar page>/<slug>`, answered 200 in both towns on
 * 2026-11-26 (canonical `/termin/<slug>`), so that is the link stored: built from the configured
 * calendar address, not from a town-specific rule.
 *
 * Start is local wall time. The end, where there is one, is a German day and month WITHOUT a
 * year. There is no venue, no organiser and no event type on a card: `buckets` lists the
 * organisers and event types of the whole result set, not per card, so it cannot be attributed
 * to any one Termin and is not read.
 *
 * THE SERIES TRAP DOES NOT EXIST HERE. A survey read "4 Termine" as one card standing for a
 * whole series dated at its first occurrence. The fixtures say otherwise: every occurrence is
 * its OWN card with its OWN appointment id (Pfullingen's Sing´n`Play is 7770, 7771, 7772, 7773,
 * 7774, 8048 …, each on its own date), and "4 Termine" is just a count printed on each of them.
 * So each card is one Termin and nothing is expanded.
 *
 * THE LIST STARTS IN THE PAST. Metzingen's page 1 opens on 31 July for a fetch on 26 November;
 * the list holds every appointment the town has not deleted, in date order. Page 1 is therefore
 * not "the next 24", and the crawl has to go on until the window is covered (Metzingen: 126 in
 * all, six pages). The harvest drops what is already over, as for every family.
 */

/** The family name, as `municipal-calendars.json` writes it. */
export const HITCOM_FAMILY = "hitcom_api";

/** Cards per list request: what the sites' own widget asks for. Larger values were not tried. */
export const HITCOM_PAGE_SIZE = 24;

/**
 * The most LIST pages one town may cost per run. The calendar page itself is one more.
 *
 * Metzingen, the busier of the two, had 126 appointments in all on 2026-11-26 — six pages of
 * 24, back to July. Twelve pages leaves room for a busier season and no more. Reaching it
 * before `meta.total` or the window is NOT a clean run: it counts in `pagesFailed` and is logged.
 */
export const HITCOM_MAX_PAGES = 12;

/** Thrown when a town's list cannot be read at all. The town then counts as failed. */
export class HitcomError extends Error {}

/** The list endpoint and its token, off the calendar page. Null when the widget is not there. */
export function hitcomWidget(html: string, pageUrl: string): { endpoint: string; document: string } | null {
  const tag = /<disgovery-list-widget\b[^>]*>/i.exec(html)?.[0];
  if (!tag) return null;
  const endpoint = /\bendpoint="([^"]+)"/i.exec(tag)?.[1];
  const document = /\bdocument="([^"]+)"/i.exec(tag)?.[1];
  if (!endpoint || !document) return null;
  let url: URL;
  try {
    url = new URL(endpoint, pageUrl);
  } catch {
    return null;
  }
  // The endpoint is the town's own API. One on another host is not the template we verified.
  if (url.origin !== new URL(pageUrl).origin) return null;
  return { endpoint: url.toString(), document };
}

export function hitcomListUrl(endpoint: string, document: string, page: number): string {
  const url = new URL(endpoint);
  url.searchParams.set("document", document);
  url.searchParams.set("limit", String(HITCOM_PAGE_SIZE));
  url.searchParams.set("page", String(page));
  return url.toString();
}

/**
 * One list answer: the total the API claims, and the cards on this page.
 *
 * Throws `HitcomError` on anything that is not the shape verified — an HTML error page, JSON
 * without a numeric `meta.total`, `results` not a string. "Nothing parsed" from a body the
 * parser did not understand would read as a quiet calendar, which is the lie the per-town
 * outcome exists to prevent.
 */
export function parseHitcomList(
  body: string,
  pageUrl: string,
  calendarUrl: string,
): { total: number; cards: number; events: MunicipalEvent[] } {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new HitcomError(`not JSON: ${pageUrl}`);
  }
  const d = data as { meta?: { total?: unknown }; results?: unknown } | null;
  const total = d?.meta?.total;
  if (typeof total !== "number" || !Number.isFinite(total) || typeof d?.results !== "string") {
    throw new HitcomError(`unexpected list shape: ${pageUrl}`);
  }
  // Cards counted as served, parseable or not, because that is what `meta.total` counts.
  const cards = d.results.split(/<article\b/i).length - 1;
  return { total, cards, events: parseHitcomCards(d.results, calendarUrl) };
}

const MONTHS: Record<string, number> = {
  januar: 1, februar: 2, "märz": 3, april: 4, mai: 5, juni: 6,
  juli: 7, august: 8, september: 9, oktober: 10, november: 11, dezember: 12,
};

/**
 * `bis 23. Januar` on a card starting `2026-10-30` -> `2027-01-23T23:59:59`, or null.
 *
 * The card prints no year, so the end is the first such day on or after the start. A label
 * that does not read as a day and a month gives no end rather than a guessed one.
 */
export function hitcomEndDate(startDay: string, label: string | null): string | null {
  const m = /^bis\s+(\d{1,2})\.\s*([A-Za-zäÄ]+)\s*$/.exec(label ?? "");
  if (!m) return null;
  const day = Number(m[1]);
  const month = MONTHS[(m[2] ?? "").toLowerCase()];
  if (!month || day < 1 || day > 31) return null;
  const startYear = Number(startDay.slice(0, 4));
  const mmdd = `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const year = mmdd >= startDay.slice(5, 10) ? startYear : startYear + 1;
  // The END of that day: `effectiveEnd` compares it as text with now, and a bare date sorts
  // before any time on the same day, so the Termin vanished on its last day.
  return `${year}-${mmdd}T23:59:59`;
}

/**
 * The event's page for a card's href: its last path segment (a leading `%2F` decoded) under the
 * calendar page. Only a web link on the calendar's own site is rebuilt; another http(s) link is
 * kept as printed, and anything else (`javascript:`, `data:`) gives no link.
 */
export function hitcomEventUrl(href: string, calendarUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(href, calendarUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const calendar = new URL(calendarUrl);
  if (parsed.origin !== calendar.origin) return parsed.toString();
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    path = parsed.pathname;
  }
  const slug = path.split("/").filter(Boolean).at(-1);
  if (!slug || !/-event-appointment\d+$/.test(slug)) return parsed.toString();
  return new URL(`${calendar.pathname.replace(/\/+$/, "")}/${encodeURIComponent(slug)}`, calendar.origin).toString();
}

export function parseHitcomCards(html: string, calendarUrl: string): MunicipalEvent[] {
  const out: MunicipalEvent[] = [];
  const seen = new Set<string>();
  for (const part of html.split(/<article\b/i).slice(1)) {
    const card = part.split(/<\/article>/i)[0] ?? "";
    const href = /<h3\b[^>]*>\s*<a\b[^>]*\bhref="([^"]+)"/i.exec(card)?.[1];
    // The appointment id is the record's identity: one per occurrence, stable across runs.
    const id = /event-appointment(\d+)(?:[/?#]|$)/.exec(href ?? "")?.[1];
    const title = clean(/<h3\b[^>]*>([^]*?)<\/h3>/i.exec(card)?.[1]);
    // A card with an empty `datetime` (Pfullingen's running `Horizonte`, labelled "Heute") is
    // skipped: the only day it could get is the fetch day, which is a guess.
    const when = /<time\b[^>]*\bdatetime="(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):\d{2}"/i.exec(card);
    if (!id || !href || !when || !title || title.length < 3 || !/\p{L}{2}/u.test(title)) continue;
    if (seen.has(id)) continue;
    seen.add(id);

    const [, day, hh, mm] = when;
    // Midnight is how the CMS writes a Termin with no time (an exhibition, the Black Weeks).
    const allDay = hh === "00" && mm === "00";
    const startsAt = allDay ? `${day}` : `${day}T${hh}:${mm}:00`;
    const endLabel = clean(/<span class="card-date__to"[^>]*>([^]*?)<\/span>/i.exec(card)?.[1]);

    // Only a web link is stored; a `javascript:` or `data:` href keeps the card, not the link.
    const url = hitcomEventUrl(clean(href) ?? href, calendarUrl);
    out.push({
      externalId: id,
      title,
      startsAt,
      endsAt: hitcomEndDate(day ?? "", endLabel),
      allDay,
      summary: null,
      venueText: null,
      organizer: null,
      url,
    });
  }
  return out;
}

/**
 * One town's whole list: the token off the calendar page, then `page=1…n`.
 *
 * The next page is fetched while ALL of these hold:
 *
 *   - fewer cards than `meta.total` have been seen;
 *   - fewer than `maxPages` list pages have been fetched;
 *   - no card on the last page starts after `horizonDay` (the list is in date order);
 *   - the last page brought at least one appointment id not seen before.
 *
 * A missing widget, or a first list page that fails or does not parse, throws `HitcomError`
 * (the town FAILED, it did not go quiet). A later page that fails ends the crawl and is counted
 * in `pagesFailed`; the town keeps what the earlier pages gave, as for `hw_typo3`. `fetchPage`
 * resolving to null means robots.txt refused that address: on page 1 that is a failure to
 * read the town, later it just ends the crawl.
 *
 * `pagesFetched` counts the calendar page and every list page that answered.
 */
export async function collectHitcom(
  calendarUrl: string,
  calendarBody: string,
  fetchPage: (url: string) => Promise<string | null>,
  opts: { horizonDay: string; maxPages?: number },
): Promise<PagedHarvest> {
  const widget = hitcomWidget(calendarBody, calendarUrl);
  if (!widget) throw new HitcomError(`no list widget on ${calendarUrl}`);
  const maxPages = opts.maxPages ?? HITCOM_MAX_PAGES;
  const result: PagedHarvest = { events: [], pagesFetched: 1, pagesFailed: 0 };
  const seen = new Set<string>();
  let cards = 0;
  let total = 0;
  let finished = false;

  for (let n = 1; n <= maxPages; n++) {
    const url = hitcomListUrl(widget.endpoint, widget.document, n);
    let page: ReturnType<typeof parseHitcomList>;
    try {
      const body = await fetchPage(url);
      if (body === null) {
        if (n === 1) throw new HitcomError(`robots.txt refuses ${url}`);
        finished = true;
        break;
      }
      result.pagesFetched++;
      page = parseHitcomList(body, url, calendarUrl);
    } catch (err) {
      if (n === 1) throw err instanceof HitcomError ? err : new HitcomError((err as Error).message);
      result.pagesFailed++;
      break;
    }

    const fresh = page.events.filter((e) => !seen.has(e.externalId));
    for (const e of fresh) seen.add(e.externalId);
    result.events.push(...fresh);
    cards += page.cards;
    total = page.total;

    if (fresh.length === 0) { finished = true; break; }
    if (cards >= page.total) { finished = true; break; }
    if (page.events.some((e) => e.startsAt.slice(0, 10) > opts.horizonDay)) { finished = true; break; }
  }
  // The loop ran out of pages with the list still going: a silent cap would look like a quiet
  // calendar. Counted where the attention notice reads it, and logged with what was missed.
  if (!finished && result.pagesFailed === 0 && cards > 0) {
    result.pagesFailed++;
    const last = result.events.map((e) => e.startsAt.slice(0, 10)).sort().at(-1) ?? "none";
    console.warn(
      `hitcom: ${calendarUrl} stopped at the ${maxPages}-page cap with ${cards}/${total} cards seen, ` +
        `last date ${last}`,
    );
  }
  return result;
}
