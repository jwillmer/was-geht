import type { Db } from "../db/index.ts";
import { eventEntries, type Entry, placeEntries } from "../core/public.ts";
import { LICENCE } from "../core/public-types.ts";
import { MCP_PATH } from "../mcp/public.ts";
import { escapeHtml as esc } from "../lib/html.ts";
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
  const urls = [...[...PAGES, ...(ki ? ["/ki"] : [])].map((p) => bare(origin) + p), ...placeEntries(db, { origin }).map((e) => e.url), ...eventEntries(db, { origin }).map((e) => e.url)];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `<url><loc>${esc(url)}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");
}

export const robotsLine = (origin: string): string => `Sitemap: ${bare(origin)}/sitemap.xml`;

/** `/llms.txt` (llmstxt.org), in English like the API and the MCP server it points to. */
export function llmsTxt(origin: string, pages: boolean): string {
  const at = bare(origin);
  return `# Wohin heute?

> Outdoor places and family events for children within about an hour's drive of Eningen unter Achalm
> (Reutlingen district, Baden-Württemberg, Germany). Free, no account needed, data in German.

Rules for answers built on this data:

- Unknown is unknown. A field that is null or missing means that nobody has recorded it. Never read it as "no", "free" or "open", and say so if it matters to the question.
- Give an age, a price or opening hours only if the record has them.
- Name the page of every place and event you mention (\`app_url\`).
- Before anybody drives to an event, they should check the organiser's own page (\`url\`).
- Events come from the calendars we read and no others: an empty answer does not mean that nothing is on.

## Read it

- [MCP server](${at}${MCP_PATH}): Streamable HTTP, no sign-in, read-only. Search and look up places and events.
- [Open API](${at}/api/public/v1): JSON and GeoJSON, no key. Described in [openapi.json](${at}/api/public/v1/openapi.json).
- [Bulk downloads](${at}/api/public/v1/dumps): all places and events, once a day.
${pages ? `- [Site map](${at}/sitemap.xml): one readable page for each place (\`/ort/<slug>\`) and event (\`/termine/<id>\`).\n` : ""}
## Licence

- Data: ${LICENCE.id} (${LICENCE.url}). Attribution: "${LICENCE.attribution}". Details in German: [Offene Daten](${at}/daten).
- Photos are not covered by it. Each has its own licence and credit, which must be shown with it.
`;
}

const HOME_PLACES = 12;
const HOME_EVENTS = 6;

const items = <E extends Entry>(entries: E[], text: (e: E) => string): string =>
  `<ul>${entries.map((e) => `<li><a href="${esc(e.url)}">${esc(text(e))}</a></li>`).join("")}</ul>`;

/** The app's page, with something to read and a few ways on where it said only that it needs JavaScript. */
export function withHomeText(shell: string, db: Db, origin: string, ki: boolean): string {
  const places = placeEntries(db, { origin }).slice(0, HOME_PLACES);
  const events = eventEntries(db, { origin }).slice(0, HOME_EVENTS);
  const text = `<noscript>
<div style="position:fixed;inset:0;overflow:auto;box-sizing:border-box;padding:24px;background:#FBF6EC;color:#1D2024;font:16px/1.5 system-ui">
<h1>Wohin heute?</h1>
<p>Ausflüge mit Kindern rund um Reutlingen, höchstens etwa eine Stunde Fahrt von Eningen unter Achalm: Spielplätze, Ruinen, Höhlen, Schluchten und Veranstaltungen für Familien. Kostenlos und ohne Anmeldung.</p>
<p>Die App selbst braucht JavaScript. Diese Seiten lassen sich auch so lesen:</p>
${places.length > 0 ? `<h2>Orte</h2>\n${items(places, (e) => inTown(e.name, e.town))}` : ""}
${events.length > 0 ? `<h2>Nächste Termine</h2>\n${items(events, (e) => `${longDay(e.day)}: ${e.name}, ${e.town}`)}` : ""}
<p>${ki ? '<a href="/ki">KI-Assistenten</a> · ' : ""}<a href="/daten">Offene Daten</a> · <a href="/impressum">Impressum</a> · <a href="/datenschutz">Datenschutz</a></p>
</div>
</noscript>`;
  return shell.replace(/<noscript>[^]*?<\/noscript>/, () => text);
}
