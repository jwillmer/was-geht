import type { Db } from "../db/index.ts";
import { type PublicContext, publicEvent, publicPlace, publicTags, whenOf } from "../core/public.ts";
import { LICENCE, type PublicEvent, type PublicPhoto, type PublicPlace } from "../core/public-types.ts";
import { instantOf, localNow } from "../core/time.ts";
import { mentionsTown } from "../core/town.ts";
import { escapeHtml as esc, scriptJson } from "../lib/html.ts";
import { decodePath } from "./http.ts";
import { addressOf } from "./ics.ts";

/**
 * A place's and a Termin's own page, for whoever reads it without running the app: the preview of
 * a shared link, a search engine, an AI assistant.
 *
 * It is the app's page with another head and a plain block of facts where the app draws its
 * first screen, which then takes the block's place. Everything is read through `core/public.ts`,
 * so the page shows what the open data shows and nothing else. What nobody has recorded is named
 * as not known (ADR 0002): silence about a fee would be read as "free".
 */

export type EntryPage = {
  /** False: the address names nothing the open data shows. The app starts all the same. */
  found: boolean;
  /** What takes the place of the app's title, description and preview tags. */
  head: string;
  /** What stands where the app draws. */
  body: string;
};

const APP_NAME = "Wohin heute?";

const NOT_FOUND: EntryPage = { found: false, head: `<title>${APP_NAME}</title>\n<meta name="robots" content="noindex">`, body: "" };

/** The page behind `/ort/<slug or id>` or `/termine/<id>`; null for every other address. */
export function entryPage(db: Db, path: string, ctx: PublicContext): EntryPage | null {
  const place = /^\/ort\/([^/]+)\/?$/.exec(path);
  if (place?.[1]) {
    const found = publicPlace(db, decodePath(place[1]), ctx);
    return found === null ? NOT_FOUND : placePage(db, found, ctx);
  }
  const event = /^\/termine\/(\d{1,15})\/?$/.exec(path);
  if (event?.[1]) {
    const found = publicEvent(db, Number(event[1]), ctx);
    return found === null ? NOT_FOUND : eventPage(db, found, ctx);
  }
  return null;
}

/** The tags a page of its own replaces. */
const OWN_TAGS = /[ \t]*<(?:meta (?:name="(?:description|robots|twitter:[^"]*)"|property="og:[^"]*")|link rel="canonical")[^>]*>\n?/g;

/** The app's page with `page` written into it. */
export const withPage = (shell: string, page: EntryPage): string =>
  shell
    .replace(OWN_TAGS, "")
    .replace(/<title>[^<]*<\/title>/, () => page.head)
    .replace(/(<main\b[^>]*\bid="view"[^>]*>)(<\/main>)/, (_all, open: string, close: string) => open + page.body + close);

// ---------------------------------------------------------------- wording

const WEEKDAYS = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];
const MONTHS = [
  "Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember",
];

/** `Sonntag, 10. Januar 2027` */
export function longDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()}. ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function whenText(e: PublicEvent): string {
  const { start, end, lastDay } = whenOf(e);
  const day = longDay(start.slice(0, 10));
  if (start.length === 10) return end === null ? day : `${day} bis ${longDay(end)}`;
  const from = `${day}, ${start.slice(11)}`;
  if (lastDay !== null) return `${from} Uhr, bis ${longDay(lastDay)}`;
  if (end === null) return `${from} Uhr`;
  return end.slice(0, 10) === start.slice(0, 10)
    ? `${from} bis ${end.slice(11)} Uhr`
    : `${from} Uhr bis ${longDay(end.slice(0, 10))}, ${end.slice(11)} Uhr`;
}

const euro = (cents: number): string => (cents === 0 ? "kostenlos" : `${(cents / 100).toFixed(2).replace(".", ",")} €`);
const yesNo = (v: number | null): string | null => (v === null ? null : v === 0 ? "nein" : "ja");

/** A fact as a line, or null for one nobody has recorded, which is then named among the open ones. */
type Fact = { label: string; value: string | null; unknown?: string };

/** `free` and `price` are records about this place; the other three say that there is none. */
function admissionFact(p: PublicPlace): Fact {
  const { adult_cents, child_cents, note } = p.cost;
  const extra = note === null || /^(kostenlos|frei)$/i.test(note.trim()) ? "" : ` (${note.trim()})`;
  if (p.admission === "free") return { label: "Eintritt", value: `kostenlos${extra}` };
  if (p.admission === "price") {
    const amounts = [
      ...(adult_cents === null ? [] : [`Erwachsene ${euro(adult_cents)}`]),
      ...(child_cents === null ? [] : [`Kinder ${euro(child_cents)}`]),
    ].join(", ");
    return { label: "Eintritt", value: amounts ? amounts + extra : (note?.trim() || "kostet etwas, der Betrag ist nicht bekannt") };
  }
  return {
    label: "Eintritt",
    value: null,
    ...(p.admission === "usually_charged" ? { unknown: "Eintritt (an solchen Orten kostet er oft etwas)" } : {}),
  };
}

function placeFacts(db: Db, p: PublicPlace): Fact[] {
  const f = p.facts;
  const labels = new Map(publicTags(db).map((t) => [t.key, t.label]));
  const months = f.season_mask === null ? [] : MONTHS.filter((_, i) => f.season_mask! & (1 << i));
  const recorded = (label: string, value: string | null): Fact[] => (value === null ? [] : [{ label, value }]);
  return [
    ...recorded("Was es dort gibt", p.memorial ? null : p.tags.map((t) => labels.get(t) ?? t).join(", ") || null),
    admissionFact(p),
    { label: "Öffnungszeiten", value: f.opening_hours === null ? null : `${f.opening_hours} (Schreibweise von OpenStreetMap)` },
    ...recorded("Saison", months.length > 0 && months.length < 12 ? months.join(", ") : null),
    { label: "Geeignetes Alter", value: ageText(f.age_min, f.age_max) },
    { label: "Mit dem Kinderwagen", value: yesNo(f.stroller_ok) },
    { label: "Toiletten", value: yesNo(f.toilets) },
    { label: "Drinnen oder draußen", value: f.indoor === null ? null : f.indoor === 1 ? "drinnen" : "draußen" },
    ...recorded("Wickeltisch", yesNo(f.changing_table)),
    ...recorded("Etwas zu essen vor Ort", yesNo(f.food_onsite)),
    ...recorded("Picknick möglich", yesNo(f.picnic_ok)),
    ...recorded("Grillen erlaubt", yesNo(f.bbq_ok)),
    ...recorded("Schatten", yesNo(f.shade)),
    ...recorded("Parkplatz", p.parking.distance_m === null ? null : `${p.parking.distance_m} m entfernt`),
    ...recorded("Fußweg", p.walk_km ? `${String(p.walk_km).replace(".", ",")} km` : null),
    ...recorded("Aufstieg", p.ascent_m ? `${p.ascent_m} m` : null),
    ...recorded("Lage", `${p.lat}, ${p.lon}`),
  ];
}

function ageText(min: number | null, max: number | null): string | null {
  if (min === null && max === null) return null;
  if (max === null) return `ab ${min} Jahren`;
  return min === null ? `bis ${max} Jahre` : `${min} bis ${max} Jahre`;
}

/** At most `max` characters, cut between words. */
function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
}

const FROM = "mit dem Auto von Eningen unter Achalm";

// ---------------------------------------------------------------- parts of a page

const webUrl = (url: string | null): string | null => (url !== null && /^https?:\/\//i.test(url) ? url : null);
const link = (url: string, text: string): string => `<a href="${esc(url)}">${esc(text)}</a>`;
const paragraph = (text: string | null | undefined): string => (text ? `<p>${esc(text)}</p>` : "");

function factList(facts: Fact[]): string {
  const known = facts.filter((f) => f.value !== null);
  const open = facts.filter((f) => f.value === null).map((f) => f.unknown ?? f.label);
  return [
    known.length > 0 ? `<ul>${known.map((f) => `<li>${esc(`${f.label}: ${f.value}`)}</li>`).join("")}</ul>` : "",
    open.length > 0 ? paragraph(`Nicht bekannt: ${open.join(", ")}.`) : "",
  ].join("\n");
}

/** Who made it and under which licence; not every source writes the licence into its attribution. */
function creditOf({ attribution, author, licence }: PublicPhoto): string {
  const who = attribution ?? author ?? "";
  const named = licence === null || who.toLowerCase().includes(licence.toLowerCase());
  return named ? who : [who, licence].filter((s) => s !== "").join(", ");
}

/** The first picture we store ourselves: a preview must not load from somebody else's server. */
const ownPhoto = (photos: PublicPhoto[], origin: string): PublicPhoto | null =>
  photos.find((p) => p.url.startsWith(`${origin}/media/`) && creditOf(p) !== "") ?? null;

type Head = { title: string; preview: string; description: string; url: string; origin: string; photo: { url: string; alt: string; caption: string } | null; ld: unknown };

function headOf({ title, preview, description, url, origin, photo, ld }: Head): string {
  const meta = (kind: "name" | "property", key: string, content: string) => `<meta ${kind}="${key}" content="${esc(content)}">`;
  // The credit stands in the preview's text, the one part of it every messenger shows.
  const text = photo === null ? description : `${description.replace(/[^.!?…]$/, "$&.")} ${photo.caption}`;
  return [
    `<title>${esc(title)} | ${APP_NAME}</title>`,
    meta("name", "description", description),
    `<link rel="canonical" href="${esc(url)}">`,
    meta("property", "og:type", "website"),
    meta("property", "og:site_name", APP_NAME),
    meta("property", "og:locale", "de_DE"),
    meta("property", "og:title", preview),
    meta("property", "og:description", text),
    meta("property", "og:url", url),
    ...(photo === null
      ? [
          meta("property", "og:image", `${origin}/icons/share.png`),
          meta("property", "og:image:width", "1200"),
          meta("property", "og:image:height", "630"),
          meta("property", "og:image:alt", "Wohin heute? Gezeichnete Hügel, Berge und Sonne."),
        ]
      : [meta("property", "og:image", photo.url), meta("property", "og:image:alt", photo.alt)]),
    meta("name", "twitter:card", "summary_large_image"),
    ...(ld === null ? [] : [`<script type="application/ld+json">${scriptJson(ld)}</script>`]),
  ].join("\n");
}

function figure(photo: PublicPhoto | null, alt: string, caption: string): string {
  if (photo === null) return "";
  const source = webUrl(photo.source_url);
  return `<figure style="margin:0"><img src="${esc(photo.url)}" alt="${esc(alt)}" style="max-width:100%;height:auto">`
    + `<figcaption>${esc(caption)} ${source === null ? esc(creditOf(photo)) : link(source, creditOf(photo))}</figcaption></figure>`;
}

/** `data-server` tells the block from what the app draws. */
const article = (parts: string[]): string => `<article class="pad" data-server>\n${parts.filter((p) => p !== "").join("\n")}\n</article>`;

const LICENCE_LINE = `${esc(LICENCE.attribution)}. Die Daten sind offen (<a href="${esc(LICENCE.url)}">${esc(LICENCE.id)}</a>), `
  + `mehr unter <a href="/daten">Offene Daten</a>.`;
const FOOT = `<p>${LICENCE_LINE} <a href="/ausfluege">Weitere Ausflüge mit Kindern</a></p>`;

/** The app's own origin without a trailing slash, as `core/public.ts` builds its links. */
const trimmed = (ctx: PublicContext): string => (ctx.origin ?? "").replace(/\/+$/, "");

/** `text, town`, unless the text names the town already. */
export const inTown = (text: string, town: string | null): string =>
  town === null || mentionsTown(text, town) ? text : `${text}, ${town}`;

// ---------------------------------------------------------------- the two pages

function placePage(db: Db, p: PublicPlace, ctx: PublicContext): EntryPage {
  const origin = trimmed(ctx);
  const photo = ownPhoto(p.photos, origin);
  const where = [p.municipality, p.district].filter((s) => s !== null).join(", ");
  const drive = p.drive_minutes_from_eningen === null ? "" : `${p.drive_minutes_from_eningen} Minuten ${FROM}.`;
  const memorial = p.memorial ? "Ein Ort des Gedenkens, kein Ausflug mit kleinen Kindern. Er steht hier, damit nicht vergessen wird, was geschehen ist." : "";
  const lookOnly = p.look_at_only && !p.memorial ? "Zum Anschauen: Es ist nicht bekannt, dass Kinder dort etwas machen können." : "";
  const intro = [memorial, where && `${where}.`, drive].filter((s) => s !== "").join(" ");
  const sources = p.sources.slice(0, 8).map((s) => {
    const name = [s.title, s.attribution].filter((t) => t !== null).join(", ") || s.kind;
    const url = webUrl(s.url);
    return `<li>${url === null ? esc(name) : link(url, name)}${s.licence === null ? "" : ` (${esc(s.licence)})`}</li>`;
  });

  return {
    found: true,
    head: headOf({
      title: inTown(p.name, p.municipality),
      preview: inTown(p.name, p.municipality),
      // What the place is stands first where it must not be cut off.
      description: shorten((p.memorial ? [intro, p.summary ?? ""] : [p.summary ?? "", intro]).filter((s) => s !== "").join(" ") || p.name, 220),
      url: p.app_url,
      origin,
      photo: photo && { url: photo.url, alt: `Foto von ${p.name}`, caption: `Foto: ${creditOf(photo)}` },
      ld: {
        "@context": "https://schema.org",
        "@type": p.memorial ? "LandmarksOrHistoricalBuildings" : "TouristAttraction",
        name: p.name,
        url: p.app_url,
        ...(p.summary === null ? {} : { description: p.summary }),
        geo: { "@type": "GeoCoordinates", latitude: p.lat, longitude: p.lon },
        ...(p.municipality === null ? {} : { address: { "@type": "PostalAddress", addressLocality: p.municipality, addressCountry: "DE" } }),
        ...(photo === null ? {} : { image: imageLd(photo) }),
        // Only the recorded "free". Anything else is a fee or nobody's knowledge, and left out.
        ...(p.admission === "free" ? { isAccessibleForFree: true } : {}),
      },
    }),
    body: article([
      `<h1>${esc(p.name)}</h1>`,
      paragraph(intro),
      paragraph(p.summary),
      figure(photo, `Foto von ${p.name}`, "Foto:"),
      paragraph(lookOnly),
      paragraph(p.tags.includes("hoehle") ? "Bei Höhlen vor der Fahrt prüfen: Zugang, Saison und Sicherheit." : null),
      `<h2>Was bekannt ist</h2>`,
      factList(placeFacts(db, p)),
      sources.length > 0 ? `<h2>Quellen</h2>\n<ul>${sources.join("")}</ul>` : "",
      p.memorial ? `<p>${LICENCE_LINE}</p>` : FOOT,
    ]),
  };
}

const imageLd = (photo: PublicPhoto) => ({
  "@type": "ImageObject",
  contentUrl: photo.url,
  creditText: creditOf(photo),
  ...(webUrl(photo.source_url) === null ? {} : { acquireLicensePage: photo.source_url }),
});

/** `2027-01-10T15:00` as `2027-01-10T15:00:00+01:00`; a bare date stays one. */
function zoned(local: string): string {
  const at = local.length > 10 ? instantOf(local) : null;
  if (at === null) return local.slice(0, 10);
  const minutes = Math.round((Date.parse(`${localNow(at)}Z`) - at.getTime()) / 60_000);
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${local}:00${minutes < 0 ? "-" : "+"}${two(Math.abs(minutes) / 60)}:${two(Math.abs(minutes) % 60)}`;
}

function eventPage(db: Db, e: PublicEvent, ctx: PublicContext): EntryPage {
  const origin = trimmed(ctx);
  const venue = e.outing_id === null ? null : publicPlace(db, e.outing_id, ctx);
  const photo = ownPhoto(e.photos, origin);
  // A picture of the place shows the place on some other day, and one of the organiser's may show
  // anything: neither may pass for the Termin.
  const ofVenue = photo !== null && venue !== null && venue.photos.some((v) => v.url === photo.url);
  const alt = ofVenue ? `Foto des Orts ${venue.name}` : "Symbolbild";
  const caption = ofVenue ? `Foto des Orts ${venue.name}:` : "Symbolbild:";
  const when = whenOf(e);
  const last = when.end ?? when.lastDay;
  const address = addressOf(e) ?? "";
  const announcement = webUrl(e.url);
  const exact = e.coord_precision === "venue" && e.lat !== null && e.lon !== null;

  return {
    found: true,
    head: headOf({
      title: `${e.title}, ${longDay(when.start.slice(0, 10))}`,
      preview: e.title,
      description: shorten(`${whenText(e)}. ${address}. ${e.summary ?? ""}`, 220),
      url: e.app_url,
      origin,
      photo: photo && { url: photo.url, alt, caption: `${caption} ${creditOf(photo)}` },
      ld: {
        "@context": "https://schema.org",
        "@type": "Event",
        name: e.title,
        url: e.app_url,
        startDate: zoned(when.start),
        // Only an announced end that can be meant. A search engine takes a missing one well.
        ...(last === null ? {} : { endDate: zoned(last) }),
        ...(e.summary === null ? {} : { description: e.summary }),
        location: {
          "@type": "Place",
          name: e.venue_text?.trim() || e.municipality,
          address: { "@type": "PostalAddress", addressLocality: e.municipality, addressCountry: "DE" },
          ...(exact ? { geo: { "@type": "GeoCoordinates", latitude: e.lat, longitude: e.lon } } : {}),
        },
        ...(e.organizer === null ? {} : { organizer: { "@type": "Organization", name: e.organizer } }),
      },
    }),
    body: article([
      `<h1>${esc(e.title)}</h1>`,
      paragraph(`${whenText(e)}.`),
      paragraph(e.summary),
      figure(photo, alt, caption),
      `<h2>Was bekannt ist</h2>`,
      factList([
        { label: "Wo", value: address || null },
        ...(e.drive_minutes_from_eningen === null
          ? []
          : [{ label: "Fahrzeit", value: `${e.drive_minutes_from_eningen} Minuten ${FROM}${exact ? "" : `, bis zur Ortsmitte von ${e.municipality}`}` }]),
        { label: "Veranstalter", value: e.organizer },
        { label: "Für wen", value: e.family === "accepted" ? "Die Ankündigung nennt Kinder oder ein passendes Alter" : "Für alle" },
        ...(when.start.length === 10 ? [{ label: "Uhrzeit", value: null }] : []),
        ...(when.start.length > 10 && last === null ? [{ label: "Ende", value: null }] : []),
        { label: "Preis", value: e.price },
        { label: "Anmeldung", value: e.signup },
      ]),
      `<p>Vor der Fahrt prüfen, ob der Termin stattfindet${announcement === null ? "." : `: ${link(announcement, "zur Ankündigung")}`}</p>`,
      `<p><a href="/termine/${e.id}.ics">In den Kalender</a></p>`,
      venue === null ? "" : `<p>Mehr über den Ort: ${link(venue.app_url, venue.name)}</p>`,
      FOOT,
    ]),
  };
}
