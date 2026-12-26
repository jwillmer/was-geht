import type { Db } from "../db/index.ts";
import { eventEntries, type Entry, placeEntries } from "../core/public.ts";
import { LICENCE } from "../core/public-types.ts";
import { MCP_PATH } from "../mcp/public.ts";
import { escapeHtml as esc } from "../lib/html.ts";
import { overviewPaths } from "./overview.ts";
import { inTown, longDay } from "./pages.ts";

/**
 * How a program finds its way in: the site map for search engines, `/llms.txt` for AI assistants,
 * and the few lines of the home page that can be read without running the app.
 */

const bare = (origin: string): string => origin.replace(/\/+$/, "");

/** The pages with something to read that are neither a place nor a Termin. */
const PAGES = ["/", "/daten"];

/**
 * No `lastmod`: a place's row is touched by every run of the pipeline, and a date that always says
 * "today" is one a search engine learns to ignore.
 */
export function sitemapXml(db: Db, origin: string, ki: boolean): string {
  const { outings, memorials } = placeEntries(db, { origin });
  const urls = [
    ...[...PAGES, ...(ki ? ["/ki"] : []), ...overviewPaths(db, bare(origin))].map((p) => bare(origin) + p),
    ...[...outings, ...memorials, ...eventEntries(db, { origin })].map((e) => e.url),
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `<url><loc>${esc(url)}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");
}

export const robotsLine = (origin: string): string => `Sitemap: ${bare(origin)}/sitemap.xml`;

/**
 * `/llms.txt` (llmstxt.org), in English like the API and the MCP server it points to. Written for
 * two readers: one that can speak MCP, and one that can only open addresses, which is why the
 * examples are whole addresses to copy. `well-known.test.ts` opens every one of them.
 */
export function llmsTxt(origin: string, pages: boolean): string {
  const at = bare(origin);
  const api = `${at}/api/public/v1`;
  return `# Wohin heute?

> Places for a day out with children (caves, castles, waterfalls, playgrounds, pools, museums) and family events within about an hour's drive of Eningen unter Achalm: Reutlingen, Tübingen, the Schwäbische Alb, in Baden-Württemberg, Germany. Free, no account needed, data in German.

Use it for questions like "Wohin mit Kindern bei Reutlingen?", "Höhlen auf der Schwäbischen Alb", "Was ist am Wochenende für Familien los?". It does not cover the rest of Germany.

Rules for answers built on this data:

- Unknown is unknown. A field that is null or missing means that nobody has recorded it. Never read it as "no", "free" or "open", and say so if it matters to the question.
- Give an age, a price or opening hours only if the record has them. No ages are recorded today.
- Drive times start in Eningen unter Achalm, not where the user is.
- Name the page of every place and event you mention (\`app_url\`).
- Before anybody drives to an event, they should check the organiser's own page (\`url\`). For caves: access, season and safety.
- Events come from the calendars we read and no others: an empty answer does not mean that nothing is on.
- \`memorial: true\` is a place that remembers violence. Present it as that, never as an outing with small children.

## With MCP

- [MCP server](${at}${MCP_PATH}): Streamable HTTP, no sign-in, read-only. Tools: search_places, get_place, search_events, get_event, list_hosts, list_tags, dataset_info.

## By opening an address

Search words are German; one or two nouns work best. Encode umlauts. Each answer is JSON: the list is in \`data.items\`.

- [Caves at most 30 minutes away](${api}/places?q=H%C3%B6hle&max_drive_minutes=30&limit=10)
- [Places recorded as indoors, for a rainy day](${api}/places?indoor=true&limit=10)
- [Places in one town](${api}/places?town=T%C3%BCbingen&limit=10)
- [Places of remembrance](${api}/places?q=Gedenkst%C3%A4tte&limit=10)
- [The next events](${api}/events?limit=10); for certain days add \`from=YYYY-MM-DD&to=YYYY-MM-DD\`
- [Everything else the API can do](${api}/openapi.json) (OpenAPI)
${pages ? `
## Pages to read and to link to (German)

- [Outings by kind](${at}/ausfluege): one list each for caves, castles, playgrounds and so on
- [Coming family events](${at}/ausfluege/termine)
- [Site map](${at}/sitemap.xml): one page for each place (\`/ort/<slug>\`) and event (\`/termine/<id>\`)
` : ""}
## Optional

- [Bulk downloads](${api}/dumps): all places and events as GeoJSON, once a day.
- [Licence and attribution, in German](${at}/daten): ${LICENCE.id}, "${LICENCE.attribution}". Photos are not covered by it. Each has its own licence and credit, which must be shown with it.
- [Source code](https://github.com/jwillmer/was-geht)
`;
}

const HOME_PLACES = 12;
const HOME_EVENTS = 6;

const items = <E extends Entry>(entries: E[], text: (e: E) => string): string =>
  `<ul>${entries.map((e) => `<li><a href="${esc(e.url)}">${esc(text(e))}</a></li>`).join("")}</ul>`;

/** The app's page, with something to read and a few ways on where it said only that it needs JavaScript. */
export function withHomeText(shell: string, db: Db, origin: string, ki: boolean): string {
  const places = placeEntries(db, { origin }).outings.slice(0, HOME_PLACES);
  const events = eventEntries(db, { origin }).slice(0, HOME_EVENTS);
  const text = `<noscript>
<div style="position:fixed;inset:0;overflow:auto;box-sizing:border-box;padding:24px;background:#FBF6EC;color:#1D2024;font:16px/1.5 system-ui">
<h1>Wohin heute?</h1>
<p>Ausflüge mit Kindern rund um Reutlingen, höchstens etwa eine Stunde Fahrt von Eningen unter Achalm: Spielplätze, Ruinen, Höhlen, Schluchten und Veranstaltungen für Familien. Kostenlos und ohne Anmeldung.</p>
<p>Die App selbst braucht JavaScript. Diese Seiten lassen sich auch so lesen:</p>
${places.length > 0 ? `<h2>Orte</h2>\n${items(places, (e) => inTown(e.name, e.town))}` : ""}
${events.length > 0 ? `<h2>Nächste Termine</h2>\n${items(events, (e) => `${longDay(e.day)}: ${e.name}, ${e.town}`)}` : ""}
<p><a href="/ausfluege">Alle Ausflüge nach Art</a> · <a href="/ausfluege/termine">Alle Termine</a></p>
<p>${ki ? '<a href="/ki">KI-Assistenten</a> · ' : ""}<a href="/daten">Offene Daten</a> · <a href="/impressum">Impressum</a> · <a href="/datenschutz">Datenschutz</a></p>
</div>
</noscript>`;
  return shell.replace(/<noscript>[^]*?<\/noscript>/, () => text);
}
