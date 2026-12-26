import type { Db } from "../db/index.ts";
import { MAX_PUBLIC_LIMIT, eventEntries, publicPlaces, type PublicContext } from "../core/public.ts";
import type { PublicPlace } from "../core/public-types.ts";
import { LICENCE } from "../core/public-types.ts";
import { normalizeName } from "../lib/geo.ts";
import { escapeHtml as esc, scriptJson } from "../lib/html.ts";
import { inTown, longDay } from "./pages.ts";

/**
 * `/ausfluege`, `/ausfluege/<kind>` and `/ausfluege/termine`: plain pages for the questions people
 * put to a search engine or an assistant ("Höhlen bei Reutlingen"), which no page of a single place
 * answers. Everything comes from `core/public.ts`.
 *
 * A place is on a list for what it IS (the kind of its main place, or its name), never for a word
 * in its description or a tag from something nearby: a page called "Höhlen" must hold caves.
 */

type Topic = {
  slug: string;
  title: string;
  /** What has to be said before anybody drives there. */
  note?: string;
  has: (p: PublicPlace, kinds: ReadonlySet<string>) => boolean;
};

const kind = (kinds: string[], names: string[] = []): Topic["has"] => {
  return (p, own) => !p.memorial && (kinds.some((k) => own.has(k)) || names.some((n) => normalizeName(p.name).includes(n)));
};

const CHECK_HOURS = "Öffnungszeiten und Eintritt bitte vor der Fahrt prüfen.";

const TOPICS: readonly Topic[] = [
  { slug: "hoehlen", title: "Höhlen", note: "Vor der Fahrt prüfen: Zugang, Saison und Sicherheit. Manche Höhlen sind ungesichert, im Winter geschlossen oder nach Regen überflutet.", has: kind(["cave"]) },
  { slug: "burgen-und-ruinen", title: "Burgen und Ruinen", note: "Von manchen ist nur noch wenig zu sehen.", has: kind(["castle", "ruin"]) },
  { slug: "schloesser", title: "Schlösser", note: CHECK_HOURS, has: kind(["palace"]) },
  { slug: "wasserfaelle", title: "Wasserfälle", has: kind(["waterfall"]) },
  { slug: "seen", title: "Seen", note: "Ob Baden erlaubt ist, wissen wir nicht.", has: kind(["lake"]) },
  { slug: "spielplaetze", title: "Spielplätze", has: kind(["playground"], ["spielplatz"]) },
  { slug: "schwimmbaeder", title: "Schwimmbäder", note: CHECK_HOURS, has: kind(["water_park", "swimming"], ["freibad", "hallenbad"]) },
  { slug: "tiere", title: "Tiere, Zoos und Wildgehege", note: CHECK_HOURS, has: kind(["zoo", "wildlife"], ["wildgehege", "streichelzoo"]) },
  { slug: "tuerme", title: "Türme", note: "Ob ein Turm offen ist, bitte vor der Fahrt prüfen.", has: kind(["obs_tower", "hist_tower"]) },
  { slug: "museen", title: "Museen", note: CHECK_HOURS, has: kind(["museum"]) },
  { slug: "minigolf", title: "Minigolf", note: CHECK_HOURS, has: kind(["minigolf"]) },
  { slug: "kletterparks", title: "Kletterparks", note: CHECK_HOURS, has: kind(["climb_park"]) },
  { slug: "bei-regen", title: "Ausflüge bei Regen", note: `Hier stehen nur Orte, die als drinnen erfasst sind. Bei den meisten Orten hat das niemand erfasst. ${CHECK_HOURS}`, has: (p) => !p.memorial && p.facts.indoor === 1 },
  { slug: "orte-des-gedenkens", title: "Orte des Gedenkens", note: "Keine Ausflüge mit kleinen Kindern. Sie stehen hier, damit nicht vergessen wird, was geschehen ist.", has: (p) => p.memorial },
];

const BASE = "/ausfluege";
const EVENTS = `${BASE}/termine`;

type Filled = Array<Topic & { places: PublicPlace[] }>;

/** Reading every place takes a fifth of a second, and a crawler asks for all these pages in a row. */
const KEEP_MS = 5 * 60_000;
const kept = new WeakMap<Db, { origin: string; until: number; topics: Filled }>();

function filled(db: Db, origin: string): Filled {
  const last = kept.get(db);
  if (last !== undefined && last.origin === origin && Date.now() < last.until) return last.topics;
  const topics = read(db, { origin });
  kept.set(db, { origin, until: Date.now() + KEEP_MS, topics });
  return topics;
}

/** The places of every topic that has any, nearest first as `publicPlaces` orders them. */
function read(db: Db, ctx: PublicContext): Filled {
  const places: PublicPlace[] = [];
  for (let total = 1; places.length < total;) {
    const page = publicPlaces(db, { memorials: true, limit: MAX_PUBLIC_LIMIT, offset: places.length }, ctx);
    if (page.items.length === 0) break;
    places.push(...page.items);
    total = page.total;
  }
  const kinds = new Map<number, Set<string>>();
  for (const r of db
    .prepare("SELECT op.outing_id AS id, p.kind FROM outing_poi op JOIN poi p ON p.id = op.poi_id WHERE op.role = 'anchor'")
    .all() as Array<{ id: number; kind: string }>) {
    kinds.set(r.id, (kinds.get(r.id) ?? new Set()).add(r.kind));
  }
  const none = new Set<string>();
  return TOPICS.map((t) => ({ ...t, places: places.filter((p) => t.has(p, kinds.get(p.id) ?? none)) })).filter((t) => t.places.length > 0);
}

/** The addresses for the site map. */
export function overviewPaths(db: Db, origin: string): string[] {
  return [BASE, EVENTS, ...filled(db, origin).map((t) => `${BASE}/${t.slug}`)];
}

type Item = { name: string; url: string; more: string };

type Doc = { path: string; title: string; description: string; intro: string[]; body: string; items: Item[] };

const list = (items: Item[]): string =>
  `<ul>${items.map((i) => `<li><a href="${esc(i.url)}">${esc(i.name)}</a>${i.more === "" ? "" : `<br>${esc(i.more)}`}</li>`).join("\n")}</ul>`;

function render(origin: string, d: Doc): string {
  const url = origin + d.path;
  const ld = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: d.title,
    url,
    numberOfItems: d.items.length,
    itemListElement: d.items.map((i, n) => ({ "@type": "ListItem", position: n + 1, name: i.name, url: i.url })),
  };
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FBF6EC">
<meta name="color-scheme" content="light">
<title>${esc(d.title)} | Wohin heute?</title>
<meta name="description" content="${esc(d.description)}">
<link rel="canonical" href="${esc(url)}">
<link rel="alternate" type="text/plain" href="/llms.txt" title="Für KI-Assistenten">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Wohin heute?">
<meta property="og:locale" content="de_DE">
<meta property="og:title" content="${esc(d.title)}">
<meta property="og:description" content="${esc(d.description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(origin)}/icons/share.png">
<link rel="icon" href="/icons/icon-192.png">
<style>
body{margin:0;background:#FBF6EC;color:#1D2024;font:1rem/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 22px 48px}
h1{font-size:1.9rem;line-height:1.1;margin:.6em 0 .4em}
h2{font-size:1.15rem;margin:1.6em 0 .4em}
ul{padding:0;margin:0;list-style:none}
li{padding:12px 0;border-top:1px solid #E3DBCB;overflow-wrap:anywhere}
li a{font-weight:600}
a{color:#A8330F}
nav a{display:inline-block;padding:10px 14px 10px 0}
footer{margin-top:28px;font-size:.9rem}
</style>
<script type="application/ld+json">${scriptJson(ld)}</script>
</head>
<body>
<main>
<nav><a href="/">← Zur App</a>${d.path === BASE ? "" : `<a href="${BASE}">Alle Ausflüge nach Art</a>`}</nav>
<h1>${esc(d.title)}</h1>
${d.intro.map((p) => `<p>${esc(p)}</p>`).join("\n")}
${d.body}
<footer>
<p>${esc(LICENCE.attribution)}. Die Daten sind offen, mehr unter <a href="/daten">Offene Daten</a>.</p>
<nav><a href="/impressum">Impressum</a><a href="/datenschutz">Datenschutz</a></nav>
</footer>
</main>
</body>
</html>
`;
}

const AROUND = "rund um Reutlingen";
const REACH = "höchstens etwa eine Stunde Fahrt von Eningen unter Achalm (Schwäbische Alb)";

function shorten(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 200).replace(/\s+\S*$/, "")}…`;
}

const placeItem = (p: PublicPlace): Item => ({
  name: inTown(p.name, p.municipality),
  url: p.app_url,
  more: [
    p.drive_minutes_from_eningen === null ? "" : `${p.drive_minutes_from_eningen} Minuten mit dem Auto von Eningen.`,
    p.summary === null ? "" : shorten(p.summary),
  ].filter((s) => s !== "").join(" "),
});

/** The page behind one of the addresses above; null for every other address. */
export function overviewPage(db: Db, path: string, appOrigin: string): string | null {
  const at = path.replace(/\/+$/, "");
  if (at !== BASE && !at.startsWith(`${BASE}/`)) return null;
  const origin = appOrigin.replace(/\/+$/, "");
  const ctx = { origin };

  if (at === EVENTS) {
    const events = eventEntries(db, ctx);
    const items = events.map((e): Item => ({ name: inTown(e.name, e.town), url: e.url, more: "" }));
    const days = [...new Set(events.map((e) => e.day))];
    const title = `Termine für Familien ${AROUND}`;
    return render(origin, {
      path: at, title, items,
      description: `Veranstaltungen für Familien mit Kindern in den nächsten 60 Tagen, ${REACH}.`,
      intro: [
        `Veranstaltungen für Familien in den nächsten 60 Tagen, ${REACH}.`,
        "Hier steht nur, was in den Kalendern steht, die wir lesen. Bitte vor der Fahrt auf der Seite des Veranstalters nachsehen.",
        ...(events.length === 0 ? ["Zurzeit haben wir keinen Termin gefunden. Es kann trotzdem etwas geben."] : []),
      ],
      body: days.map((day) => `<h2>${esc(longDay(day))}</h2>\n${list(items.filter((_, i) => events[i]!.day === day))}`).join("\n"),
    });
  }

  const topics = filled(db, origin);
  if (at === BASE) {
    const items = [
      ...topics.map((t): Item => ({ name: t.title, url: `${origin}${BASE}/${t.slug}`, more: t.places.length === 1 ? "1 Ort" : `${t.places.length} Orte` })),
      { name: "Termine für Familien", url: origin + EVENTS, more: "die nächsten 60 Tage" },
    ];
    return render(origin, {
      path: at, title: `Ausflüge mit Kindern ${AROUND}`, items,
      description: `Höhlen, Burgen, Wasserfälle, Spielplätze, Schwimmbäder und Museen für Familien, ${REACH}.`,
      intro: [`Orte und Termine für Familien, ${REACH}. Kostenlos nachschlagen, ohne Anmeldung.`],
      body: list(items),
    });
  }
  const topic = topics.find((t) => at === `${BASE}/${t.slug}`);
  if (topic === undefined) return null;
  const items = topic.places.map(placeItem);
  const count = items.length === 1 ? "1 Ort" : `${items.length} Orte`;
  return render(origin, {
    path: at, title: `${topic.title} ${AROUND}`, items,
    description: `${topic.title}: ${count}, ${REACH}, mit Fahrzeit und kurzer Beschreibung.`,
    intro: [`${count}, ${REACH}. Die nächsten stehen zuerst.`, ...(topic.note ? [topic.note] : []), "Was auf der Seite eines Ortes fehlt, wissen wir nicht."],
    body: list(items),
  });
}
