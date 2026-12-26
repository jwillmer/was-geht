/**
 * How data becomes German on screen.
 *
 * The rule this file exists to enforce (ADR 0002): a NULL is never dressed up. Every
 * formatter here either returns a value a source or the family actually asserted, or it
 * returns null and lets the caller render an honest gap — a dashed "offene Frage", not a
 * greyed-out row and never a plausible guess.
 */

import { hoursText } from "./hours.js";

/** Eningen unter Achalm. Every drive time and every daylight figure is measured from here. */
export const HOME = { lat: 48.4831, lon: 9.2522, name: "Eningen unter Achalm" };

// ── the household ─────────────────────────────────────────────────────────────────

/**
 * The roster the server holds, once it has answered.
 *
 * Filled by `learnPeople` exactly the way tag labels are: this file does no fetching, and
 * every caller of `household()` stays synchronous. `state.people()` is what calls it.
 */
let roster = null;

/** Shapes one server Person into what the screens read. */
function member(p) {
  const adult = p.role === "adult";
  const age = adult ? null : (p.age ?? null);
  return {
    id: p.id,
    name: p.name,
    initial: p.initial || (String(p.name || "").trim()[0] || "?").toUpperCase(),
    adult,
    age,
    guest: Boolean(p.guest),
    bornYear: p.bornYear ?? null,
    likes: p.likes || [],
    note: p.note || null,
    meta: [
      adult ? "erwachsen" : (age === null ? "Alter offen" : `${age} ${age === 1 ? "Jahr" : "Jahre"}`),
      p.guest ? "Gast" : null,
    ].filter(Boolean).join(" · "),
  };
}

export function learnPeople(people) {
  // An empty list is an answer — a new household has nobody on it yet — and is kept as one.
  if (!Array.isArray(people)) { roster = null; return; }
  // Household first, guests after: "Wer ist dabei?" reads as the family plus whoever else
  // is along, which is the order the question is asked in.
  roster = [...people].sort((a, b) => Number(Boolean(a.guest)) - Number(Boolean(b.guest))).map(member);
}

/**
 * Who is in the household.
 *
 * The server owns this list. Before it has ever answered — a phone opening the app offline
 * for the first time — there is nobody, not a built-in family: a stand-in roster would be
 * somebody else's children, shown to a household that has never had them.
 */
export function household() {
  return roster || [];
}

export const youngestAge = (people) => {
  // A kid whose age nobody has filled in is not a zero-year-old: leave them out of the
  // minimum rather than letting an unknown decide how far the family can walk.
  const ages = people.filter((p) => !p.adult && typeof p.age === "number").map((p) => p.age);
  return ages.length ? Math.min(...ages) : null;
};

// ── payoff tags ───────────────────────────────────────────────────────────────────

export const PAYOFF_LABELS = {
  klettern: "Klettern", wasser: "Wasser", tiere: "Tiere", hoehle: "Höhle",
  aussicht: "Aussicht", rutschen: "Rutschen", feuer: "Feuer", buddeln: "Buddeln",
  verstecken: "Verstecken", spielen: "Spielen", technik: "Technik",
};

/** Filled in from /api/meta so the server stays the source of truth for labels. */
const labelOverrides = new Map();
export function learnTagLabels(metaTags = []) {
  for (const t of metaTags) if (t.key && t.label) labelOverrides.set(t.key, t.label);
}
export const payoffLabel = (key) => labelOverrides.get(key) || PAYOFF_LABELS[key] || key;

/** The wishes on the setup screen, and the payoff tags each one stands for. */
export const WISHES = [
  { id: "entdecken", label: "Entdecken", tags: [] },
  { id: "auspowern", label: "Auspowern", tags: ["klettern", "rutschen", "buddeln", "spielen"] },
  { id: "wasser", label: "Wasser", tags: ["wasser"] },
  { id: "hoehle", label: "Höhle & Dach", tags: ["hoehle"] },
  { id: "tiere", label: "Tiere", tags: ["tiere"] },
  { id: "verstecken", label: "Verstecken", tags: ["verstecken", "feuer"] },
  // Its own chip rather than a tenant of an existing one. "Auspowern" is the obvious host and
  // is wrong: standing next to a locomotive is not running about. The honest neighbour would
  // have been "Höhle & Dach", which is really "somewhere dry" — but a Traktor-Erlebnispark is
  // not dry and a Modelleisenbahn is not a cave, so folding it in there would have made that
  // chip mean two things. Appended rather than inserted so the six chips the family already
  // knows keep their positions.
  { id: "technik", label: "Technik", tags: ["technik"] },
];

// ── numbers and phrases ───────────────────────────────────────────────────────────

export const de = (n, digits = 1) =>
  n === null || n === undefined ? null : n.toFixed(digits).replace(".", ",").replace(/,0$/, "");

export const driveMinutes = (o) => (o.drive_minutes === null || o.drive_minutes === undefined ? null : o.drive_minutes);

export const ringLabel = (o) => (o.proximity_ring ? `bis ${o.proximity_ring} Min Fahrt` : null);

/**
 * Where the place is, using only fields that are actually filled.
 *
 * Municipality is being backfilled by a geocoding job, so a card must read correctly with
 * it absent — hence the ring as the last resort rather than an empty slot.
 */
export function placeLine(o) {
  return o.municipality || o.district || ringLabel(o) || null;
}

/**
 * Endorsement as a phrase, never as a number to be weighed.
 *
 * Zero is the interesting case, not the broken one: it is what a density-found spot with no
 * web presence looks like, and the card says so plainly.
 */
export function evidence(o) {
  const e = Number(o.endorsement) || 0;
  if (o.gem_candidate || e < 1) return { text: "Noch kaum beschrieben", tone: "warn" };
  if (e >= 8) return { text: "Gut beschrieben", tone: "calm" };
  if (e >= 5) return { text: "Etwas beschrieben", tone: "calm" };
  return { text: "Kaum beschrieben", tone: "warn" };
}

/**
 * The one-line description, or an honest statement that there is none.
 *
 * Four fifths of the corpus has no summary. The replacement line describes the state of our
 * knowledge, not the place — it must never read as if it were a description.
 */
export function summaryLine(o) {
  const text = (o.summary || "").trim();
  if (text) return { text, real: true };
  return { text: "Noch keine Beschreibung erfasst.", real: false };
}

/**
 * Whether the family has been, without counting.
 *
 * It used to read "3× da". The count was the wrong fact to put on a row: what decides
 * whether a place belongs in a stack built around novelty is that it is already known, and
 * three visits versus one changes nothing about that. The rating stays, because it is the
 * household's own verdict and the only number on the row anybody weighs.
 */
export const visitsLine = (o) => {
  if (!(Number(o.visits) || 0)) return "nie da";
  return o.avg_rating ? `schon besucht · ${de(Number(o.avg_rating))}/5` : "schon besucht";
};

/**
 * Waved away for now — the left swipe on the deck, not a permanent exclusion.
 *
 * The server sends `snoozed_until` as a timestamp or null, and only ever a *future* one:
 * the SQL that produces it already drops snoozes that have run out. So the presence of the
 * field is the whole answer and the front end must not second-guess it by re-comparing
 * against the phone's clock, which is a different clock.
 */
export const isSnoozed = (o) => Boolean(o?.snoozed_until);

export function rowMeta(o) {
  return [
    isSnoozed(o) ? "weggelegt" : null,
    costOf(o).label,
    visitsLine(o),
    placeLine(o),
    o.payoff?.length ? o.payoff.map(payoffLabel).join(" · ") : "eher zum Anschauen",
  ].filter(Boolean).join(" · ");
}

// ── what it costs ─────────────────────────────────────────────────────────────────

/** "6 €", "4,50 €". */
const euro = (cents) => (cents === null || cents === undefined ? null
  : `${cents % 100 === 0 ? cents / 100 : de(cents / 100, 2)} €`);

/**
 * Admission, as far as anybody has written it down.
 *
 * "Kostenlos" is said only where it is recorded (ADR 0002). For a PLACE the server decides which
 * case it is (`admission`, src/core/admission.ts) and this only words it:
 *
 *   free             "kostenlos"
 *   price            "Eintritt", with the amount where one is recorded
 *   open_ground      nothing: a wood has no till, and nobody recorded that it has none
 *   usually_charged  "Eintritt möglich": nothing recorded, and this kind of place often charges
 *   unknown          nothing
 *
 * An EVENT is read off the announcement's own price line, and says so when there is none.
 *
 * Returns `{ tier, label, title, cents }`. `tier` is 0 for free, 1 to 3 for the coin steps, and
 * null when the amount is not known. `cents` is what a budget is compared with, null when nothing
 * can be said; open ground counts as 0 there and is still not labelled. An empty `label` is no label.
 */
const TIERS = ["kostenlos", "€", "€€", "€€€"];

/**
 * An announcement that says free and nothing else. "Freier Eintritt für alle, die beim Ernten
 * mithelfen" is free for somebody else, and the list of such conditions is never complete.
 */
const SAYS_FREE = /^(?:(?:der )?eintritt:? (?:ist )?)?(?:kostenlos|kostenfrei|frei|gratis|umsonst)[.!]?$|^freier eintritt[.!]?$|^kein eintritt[.!]?$/i;

/** A price line without an amount is shown as it is while it fits the coin. */
const PRICE_WORDS_MAX = 24;

const tierOf = (cents) => {
  const eur = cents / 100;
  if (eur <= 0) return 0;
  return eur <= 6 ? 1 : eur <= 15 ? 2 : 3;
};

export function costOf(item) {
  return item?.kind === "event" ? eventCost(item) : placeCost(item);
}

function eventCost(item) {
  const text = String(item.price || "").trim();
  if (!text) {
    return { tier: null, cents: null, label: "Preis nicht angegeben", title: "Die Ankündigung nennt keinen Preis." };
  }
  const cents = parseEuroCents(text) ?? (SAYS_FREE.test(text) ? 0 : null);
  if (cents === null) {
    return { tier: null, cents, label: text.length <= PRICE_WORDS_MAX ? text : "Preis: siehe Ankündigung", title: text };
  }
  const tier = tierOf(cents);
  return { tier, label: TIERS[tier], cents, title: text };
}

function placeCost(item) {
  const nothing = { tier: null, cents: null, label: "", title: "" };
  switch (item?.admission) {
    case "free": return { tier: 0, cents: 0, label: "kostenlos", title: "kostenlos" };
    case "price": {
      const cents = item.cost_adult_cents ?? (parseEuroCents(String(item.cost_note || "")) || null);
      return cents === null
        ? { ...nothing, label: "Eintritt", title: "Kostet Eintritt. Den Betrag kennen wir nicht." }
        : { tier: tierOf(cents), cents, label: `Eintritt ${euro(cents)}`, title: item.cost_note || `Eintritt ${euro(cents)}` };
    }
    case "open_ground": return { ...nothing, cents: 0 };
    case "usually_charged": return { ...nothing, label: "Eintritt möglich", title: "Den Preis kennen wir nicht. Solche Orte kosten oft etwas." };
    // Also a card stored on this phone before the server sent the field.
    default: return nothing;
  }
}

/** The "Eintritt" row on a place's own page: what is recorded, or that nothing is. */
function admissionText(admission, facts) {
  const note = String(facts.cost_note || "").trim();
  const adult = facts.cost_adult_cents ?? null;
  const child = facts.cost_child_cents ?? null;
  switch (admission) {
    case "free": return "kostenlos";
    case "price": {
      const amounts = [euro(adult), child === null ? null : `Kind ${child === 0 ? "kostenlos" : euro(child)}`]
        .filter(Boolean).join(" · ");
      // The words are worth reading only when they carry an amount of their own, and were written
      // for people: OpenStreetMap's "4.50 EUR/person;3.50 EUR/child" was not.
      const words = parseEuroCents(note) === null || (adult !== null && /EUR\//.test(note)) ? null : note;
      return [amounts, words].filter(Boolean).join("\n") || "kostet etwas, den Betrag kennen wir nicht";
    }
    case "usually_charged": return "wissen wir nicht. Solche Orte kosten oft etwas.";
    default: return note || (child === 0 ? "Kinder kostenlos, sonst wissen wir es nicht" : "wissen wir nicht");
  }
}

/**
 * What the family's own answer to "Kostet es Eintritt?" makes of a place, in the server's terms;
 * null when they said nothing about it. For the answers the server has not seen.
 */
export function answeredAdmission({ cost_adult_cents: adult, cost_note: note }) {
  if (typeof adult === "number") return adult > 0 ? "price" : "free";
  if (!note) return null;
  if (SAYS_FREE.test(note)) return "free";
  return parseEuroCents(note) > 0 || /kostet/i.test(note) ? "price" : "unknown";
}

/**
 * `"5 € / Kind 3 €"` -> 500. The first amount is the adult one, as every source writes it.
 *
 * Three German spellings, because two of them returned null and a price we failed to read is
 * indistinguishable from one the source never gave:
 *
 *   5 €      the plain form, and `5,50 €`
 *   70,- €   the standard German "no cents" form. `70,- € zzgl. Museumseintritt` is a real
 *            row: the optional decimal group cannot consume `,-`, and `\s*€` then failed
 *            against the comma, so the string matched nothing anywhere.
 *   € 70     currency first. Rarer, and free to support.
 */
function parseEuroCents(text) {
  const m = /(\d+(?:[.,]\d{1,2})?)(?:[.,]-)?\s*(?:€|eur\b|euro\b)/i.exec(text)
    ?? /(?:€|eur\b|euro\b)\s*(\d+(?:[.,]\d{1,2})?)/i.exec(text);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** The budget steps in "Was darf es kosten?" — the value is a cap in euro, or null. */
export const BUDGETS = [
  ["egal", "Egal", null],
  ["frei", "Nur kostenlos", 0],
  ["10", "bis 10 €", 10],
  ["25", "bis 25 €", 25],
];

export const budgetCap = (id) => BUDGETS.find((b) => b[0] === id)?.[2] ?? null;

/**
 * True when nothing speaks against the item costing no more than the cap: a recorded price under
 * it, recorded free, or open ground. Unknown never counts as under.
 */
export function withinBudget(item, cap) {
  if (cap === null || cap === undefined) return true;
  const c = costOf(item);
  if (c.cents === null) return false;
  return c.cents <= cap * 100;
}

export const budgetLabel = (id) => BUDGETS.find((b) => b[0] === id)?.[1] ?? "Egal";

// ── the area a place sits in ──────────────────────────────────────────────────────

/**
 * Names that are a parking instruction rather than a place. Compared lowercased, after the
 * parking words have been stripped, so "Wanderparkplatz" and "Parkplatz Süd" both end here.
 */
const NOT_A_PLACE = new Set([
  "kostenpflichtig", "besucher", "besucher fbs", "bus", "bus only", "frei",
  "nord", "süd", "sued", "ost", "west", "mitte", "oben", "unten",
  "sportplatz", "festplatz", "festhalle", "rathaus", "friedhof", "freibad", "bahnhof",
  "museum", "kirche", "ev. kirche", "kirchengemeinde", "schützenhaus", "sportheim",
  "altstadt", "stadthalle", "p+r", "p+m",
]);

/**
 * The name of the area an outing sits in — where we happen to hold one.
 *
 * OpenStreetMap has no polygon for "Eninger Weide". A whole recreation area — deer
 * enclosure, fire pits, a Wanderheim, disc golf, three playgrounds — exists in the data
 * only as the name of its car park, and 219 published outings carry a named car park like
 * that. So `parking_note` is surprisingly often the name of the place the family is
 * actually driving to: "Wildschweingehege" on its own says nothing, while "Wildschweingehege
 * · Eninger Weide" says where they will be standing.
 *
 * Most car park names are not place names though — "Wanderparkplatz", "P1", "Parkplatz
 * Süd", "kostenpflichtig" — and printing one of those as the area would be exactly the
 * confident fiction ADR 0002 forbids. So the generic scaffolding is stripped, whatever is
 * left has to survive a blocklist, and anything that merely repeats the outing's own name is
 * dropped as noise. When nothing survives, nothing is shown.
 */
export function areaName(o) {
  // The price is appended as its own "·" segment ("Baggersee Kirchentellinsfurt ·
  // kostenpflichtig"); the name, where there is one, always comes first.
  const raw = String(o.parking_note || "").split("·")[0].trim();
  if (!raw) return null;

  const name = raw
    .replace(/^(?:schul-\s*und\s+)?(?:wander|wald|bus|ausweich|firmen|besucher|sport|see)?park(?:platz|haus)\s+/i, "")
    .replace(/\s+(?:wander|wald|bus)?park(?:platz|haus)$/i, "")
    .replace(/^(?:tiefgarage|parkhaus|parking\s+garage|garage)\s+/i, "")
    .replace(/\s+(?:tiefgarage|parkhaus|garage)$/i, "")
    // A bay code can lead or trail a real name: "P3 Fröbelstraße", "Wanderparkplatz Rulaman P66".
    .replace(/^p\s*\+?\s*[a-z]?\d{0,3}\s+(?=\S)/i, "")
    .replace(/\s+p\s*\d+$/i, "")
    .trim();

  if (name.length < 4) return null;
  if (NOT_A_PLACE.has(name.toLowerCase())) return null;
  // German proper nouns are capitalised, so a lower-case start is a leftover fragment:
  // "Parkplatz am Freibad" leaves "am Freibad", "Parkplatz ehem. Gasthof Mammel" a qualifier.
  if (/^\p{Ll}/u.test(name)) return null;
  if (/\b(?:und|u\.|bzw\.?)$/i.test(name)) return null;
  if (/park(?:platz|haus)|garage|park[- ]?and[- ]?ride/i.test(name)) return null;
  if (/^[a-z]?\d+$/i.test(name)) return null;
  if (/(?:stra(?:ß|ss)e|str\.|gasse|weg|allee)$/i.test(name)) return null;

  // "Burg Derneck" under an outing called "Burg Derneck" is not extra information. An outing
  // we cannot compare against is not a licence to print the car park's name: no name, no
  // area. `namesTheOuting` answers false there because its OTHER caller wants the feature
  // kept, so the guard stays here where it belongs.
  if (!String(o.name || "").trim()) return null;
  if (namesTheOuting(o, name)) return null;
  return name;
}

/** Lower-case, punctuation to single spaces, and a space at each end so a token can anchor. */
const wordSpace = (s) =>
  ` ${String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/**
 * Is this the outing's own name said again?
 *
 * Containment either way, because the two spellings differ in both directions and neither is
 * wrong: an outing can carry a qualifier its POI does not (`Burg Reichenstein (Württemberg)`
 * over a POI called `Burg Reichenstein`), and a POI can be the longer of the two
 * (`Parkplatz Burg Derneck`). Shared by the parking line and the nearby list so the two
 * cannot drift on what counts as a repetition.
 *
 * WHOLE WORDS, not substrings. Plain `includes` was right for the one parking string this
 * started as and wrong the moment every member POI was asked: `Bärenhöhle` contains "Höhle"
 * and `Seeburger Weg` contains "See", so a genuinely different nearby feature with a short
 * name would have been deleted from the list as a repetition. Padding both sides with a
 * space makes the test a word-sequence one, which still catches every case it is for.
 */
function namesTheOuting(o, name) {
  const outing = wordSpace(o.name);
  const lower = wordSpace(name);
  if (outing.trim() === "" || lower.trim() === "") return false;
  return outing.includes(lower) || lower.includes(outing);
}

// ── nearby features ───────────────────────────────────────────────────────────────

/**
 * Feature kinds as German nouns, singular and plural.
 *
 * `kind` is an internal taxonomy slug in English and must never reach the screen: "picnic
 * 302 m · playground 315 m" is debug output, not something a family reads on a Saturday
 * morning. The keys mirror src/pipeline/taxonomy.ts and the companion list in
 * src/pipeline/stages/nearby.ts; an unmapped one falls back to a neutral German phrase, so
 * adding a row to the taxonomy can never make this app start speaking English.
 */
const FEATURE_LABELS = {
  playground: ["Spielplatz", "Spielplätze"],
  playground_near: ["Spielplatz", "Spielplätze"],
  toilets: ["Toilette", "Toiletten"],
  bbq: ["Grillstelle", "Grillstellen"],
  firepit: ["Feuerstelle", "Feuerstellen"],
  picnic: ["Picknickplatz", "Picknickplätze"],
  bench: ["Bank", "Bänke"],
  shelter: ["Schutzhütte", "Schutzhütten"],
  // Not the same thing as a Schutzhütte: this one has a kitchen. "Wanderheim" is what the
  // Albverein calls them and what the sign at the door says.
  hut: ["Wanderheim", "Wanderheime"],
  water_point: ["Trinkwasser", "Trinkwasserstellen"],
  viewpoint: ["Aussichtspunkt", "Aussichtspunkte"],
  obs_tower: ["Aussichtsturm", "Aussichtstürme"],
  hist_tower: ["Alter Turm", "Alte Türme"],
  peak: ["Gipfel", "Gipfel"],
  spring: ["Quelle", "Quellen"],
  parking: ["Parkplatz", "Parkplätze"],
  // The companion query behind `restaurant` also catches cafés, Biergärten and Imbisse, so
  // the German has to cover all four — "Einkehr" is the word this family actually uses.
  restaurant: ["Einkehr", "Einkehrmöglichkeiten"],
  cafe: ["Café", "Cafés"],
  zoo: ["Tierpark", "Tierparks"],
  wildlife: ["Gehege", "Gehege"],
  cave: ["Höhle", "Höhlen"],
  adit: ["Stollen", "Stollen"],
  mine: ["Bergwerk", "Bergwerke"],
  water_park: ["Wasserspielplatz", "Wasserspielplätze"],
  swimming: ["Badestelle", "Badestellen"],
  waterfall: ["Wasserfall", "Wasserfälle"],
  lake: ["See", "Seen"],
  rock: ["Fels", "Felsen"],
  stone: ["Stein", "Steine"],
  nature_res: ["Naturschutzgebiet", "Naturschutzgebiete"],
  botanic: ["Botanischer Garten", "Botanische Gärten"],
  castle: ["Burg", "Burgen"],
  ruin: ["Ruine", "Ruinen"],
  palace: ["Schloss", "Schlösser"],
  monastery: ["Kloster", "Klöster"],
  archaeology: ["Fundstelle", "Fundstellen"],
  museum: ["Museum", "Museen"],
  minigolf: ["Minigolf", "Minigolfanlagen"],
  theme_park: ["Freizeitpark", "Freizeitparks"],
  toboggan: ["Sommerrodelbahn", "Sommerrodelbahnen"],
  climb_park: ["Kletterpark", "Kletterparks"],
  named_feature: ["Benannter Punkt", "Benannte Punkte"],
};

export const featureLabel = (kind, count = 1) => {
  const pair = FEATURE_LABELS[kind];
  if (!pair) return count === 1 ? "Weiterer Punkt" : "Weitere Punkte";
  return count === 1 ? pair[0] : pair[1];
};

/**
 * Kinds whose individual NAME is not the information, however many of them carry one.
 *
 * The list used to be "named keeps its row, unnamed gets counted", and in a town centre that
 * is a restaurant directory: `Altes Schloss (Stuttgart)` has 98 attached Einkehren, every
 * one of them named, and produced 119 rows of which the detail view then printed the
 * nearest 10 and said nothing about the rest. Nobody deciding where to take a one-, a three-
 * and a six-year-old reads ninety restaurant names off a phone; "98 Einkehrmöglichkeiten ·
 * ab 7 m" is the same fact and it is one line.
 *
 * So the split is by KIND rather than by whether a name happens to exist. `Café Dürnitz` and
 * `Bank` are both furniture of the place you are already going to, and the count plus the
 * nearest distance is what a parent acts on. Everything NOT listed here keeps its name,
 * because for a Höhle, a Ruine, a Museum or a `Rotwildgehege` the name is the reason to walk
 * over there at all — that is the old behaviour, and it is still the default.
 *
 * The one exception is below: a group of exactly one keeps its member's name, so a lone
 * `Waldspielplatz Zwergenland` or the single `Berggasthof Roßberg` is not flattened into its
 * category word for nothing. Collapsing one thing costs a name and buys no room.
 */
const COUNTED_KINDS = new Set([
  "restaurant", "cafe",
  "bench", "parking",
  "toilets", "water_point",
  "playground", "playground_near",
  "shelter", "picnic", "bbq", "firepit",
]);

/**
 * What this section is FOR, and therefore what may never be the thing the cap cuts.
 *
 * The design brief names them: "toilets 80 m, Einkehr 300 m, playground at the car park,
 * fire pit 150 m — individually trivial, collectively decisive for a family with a
 * three-year-old". All but `hut` are collapsed to one row above, so guaranteeing every one
 * of them costs little and buys the difference between a useful section and a directory.
 */
const DECISIVE_KINDS = new Set([
  "toilets", "water_point",
  "playground", "playground_near",
  "shelter", "picnic", "bbq", "firepit",
  "restaurant", "cafe", "hut",
]);

/** Real, and the first thing to give up when the list is full. Nobody chooses a place for its benches. */
const FURNITURE_KINDS = new Set(["bench", "parking"]);

/**
 * How many rows of PLACES "In der Nähe" may show. The section renders at most one more.
 *
 * Eight, for the phone this is read on: at 360 px the chips wrap to three or four lines, so
 * the section is one glance rather than a scroll, and the thumb reaches the next section.
 * Measured over the 1 073 published cards, the collapse alone already leaves 1 015 of them
 * at or under eight rows, so the cap is the exception rather than the rule — it exists for
 * the 58 town-centre cards where no amount of collapsing is enough.
 *
 * The ninth chip, on the 46 cards that get one, is the "N weitere Punkte" tail. It is
 * deliberately outside the count: it is not a place, it is the statement that the list was
 * cut, and dropping it to keep a round number is exactly the silent truncation this whole
 * change exists to remove. Corpus maximum after the change: 9 chips.
 */
export const NEARBY_ROWS = 8;

/**
 * "In der Nähe", collapsed into something a person would say out loud.
 *
 * Three passes, in this order:
 *
 * 1. COLLAPSE. Unnamed features are counted rather than repeated — four picnic tables are
 *    one fact about a place, not four rows — and so are the named ones of a `COUNTED_KINDS`
 *    kind. Everything else keeps its own row under its own name.
 * 2. CAP, by importance. `DECISIVE_KINDS` first, then everything that is a destination in
 *    its own right, then benches and car parks; nearest first inside each of those three.
 *    Whatever does not fit becomes ONE trailing row that says how many were left and how far
 *    the nearest of them is — the count is never silently dropped, because "there are ninety
 *    more things around here" is itself a fact about the place.
 * 3. SORT for reading. Nearest first, anything without a distance last — a metre count is
 *    the only thing on this list that decides whether you walk over. Deliberately NOT the
 *    same order as the cap: what survives is decided by what a family needs, what it reads
 *    like is decided by how far away it is.
 */
export function nearbyFeatures(o, limit = NEARBY_ROWS) {
  const named = new Map();
  const grouped = new Map();

  for (const f of o.features || []) {
    if (f.role === "anchor") continue;
    const distance = f.distance_m === null || f.distance_m === undefined ? null : f.distance_m;
    const name = String(f.name || "").trim();

    // A member POI carrying the outing's own name is not a NEARBY thing, it is this thing:
    // 194 of the 1150 published cards printed "In der Nähe: <their own name>", because
    // `role <> 'anchor'` is not the same question as "is this somewhere else". Dropped
    // outright rather than counted as its kind — "In der Nähe: Burg · 302 m" on a card
    // called Burg Hohenurach is the same sentence again with the name taken out.
    if (name && namesTheOuting(o, name)) continue;

    if (name && !COUNTED_KINDS.has(f.kind)) {
      const seen = named.get(name);
      if (!seen) named.set(name, { label: name, distance, count: 1, kind: f.kind });
      else if (distance !== null && (seen.distance === null || distance < seen.distance)) seen.distance = distance;
      continue;
    }

    // DELIBERATELY NOT DEDUPED BY NAME, and this is the third time it has looked like a bug.
    // Two attached POIs sharing a name inside one bucket are sometimes one place mapped
    // twice (a Gartenwirtschaft as `way/833942376` AND `way/833943378`, 1 m apart; the
    // Leuzebrunnen as five nodes, 5 m) and sometimes genuinely different places with the
    // same name (two Starbucks 293 m apart under `Altes Schloss`, four businesses in the
    // "Nette Toilette" scheme spread over 304 m). Measured over the published corpus: 56
    // such groups, 33 one object, 23 distinct places. Deduping would fix 33 and break 23.
    //
    // The only thing that separates them is the pair's own coordinates, and this function is
    // never given them - `getOuting` selects `kind`, `name`, `distance_m`, `role` and drops
    // `lat`/`lon`. Proximity in `distance_m` is a ring coincidence, not evidence: it scores
    // 37 of 39 here and would merge two places on opposite sides of the anchor. ADR 0002 -
    // a rule that cannot tell two cases apart must decline both - so the count stays the
    // number of attached POIs, which is at least a true statement about the table. If this
    // is to be fixed, it belongs where the coordinates are, in `src/core/outings.ts`.
    const bucket = grouped.get(f.kind) || { kind: f.kind, distance: null, count: 0, sole: null };
    bucket.count += 1;
    // The name of the only member, and null again the moment there is a second one.
    bucket.sole = bucket.count === 1 ? (name || null) : null;
    if (distance !== null && (bucket.distance === null || distance < bucket.distance)) bucket.distance = distance;
    grouped.set(f.kind, bucket);
  }

  const rows = [
    ...named.values(),
    ...[...grouped.values()].map((g) => ({
      label: g.count > 1
        ? `${g.count} ${featureLabel(g.kind, g.count)}`
        : (g.sole || featureLabel(g.kind, 1)),
      distance: g.distance,
      count: g.count,
      kind: g.kind,
    })),
  ];

  const byDistance = (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity);
  rows.sort(byDistance);
  if (rows.length <= limit) return rows;

  const importance = (row) =>
    (DECISIVE_KINDS.has(row.kind) ? 0 : FURNITURE_KINDS.has(row.kind) ? 2 : 1);
  // Stable, so `byDistance` still decides the order within each band.
  const ranked = [...rows].sort((a, b) => importance(a) - importance(b));
  const kept = new Set(ranked.slice(0, limit));
  const dropped = ranked.slice(limit);

  // One row over the cap is not worth replacing with a row that says "one more thing":
  // "48 Bänke · ab 50 m" tells the family more than "48 weitere Punkte · ab 50 m" does.
  if (dropped.length === 1) return rows;

  const count = dropped.reduce((n, r) => n + r.count, 0);
  const distance = dropped.reduce(
    (m, r) => (r.distance === null ? m : m === null ? r.distance : Math.min(m, r.distance)),
    null,
  );
  return [
    ...rows.filter((r) => kept.has(r)),
    // Last, whatever its distance: it is the tail of the list rather than a place in it.
    { label: `${count} weitere Punkte`, distance, count, kind: null, rest: true },
  ];
}

/** "141 m" for one, "ab 302 m" for a group, whose number is its nearest member. */
export const featureDistance = (row) =>
  (row.distance === null ? null : `${row.count > 1 ? "ab " : ""}${row.distance} m`);

// ── images ────────────────────────────────────────────────────────────────────────

const TIER_KIND = {
  family: "Unser Foto",
  wikimedia: "Foto · Wikimedia",
  destination_one: "Foto · Tourismus-Open-Data",
  mapillary: "Straßenbild",
  flickr: "Foto · Flickr",
  press: "Pressefoto",
  web: "Foto · Netzfund",
  generated: "KI-Bild",
};

/**
 * A family's upload, once the owner let it through (src/core/submissions.ts): named after the
 * person who took it, because that is the name they agreed to have shown.
 */
const tierKind = (i) =>
  (i.tier === "community" ? (i.author ? `Foto von ${i.author}` : "Foto") : TIER_KIND[i.tier]);

/**
 * The one tier that is not a photograph of anything.
 *
 * Every other tier came off a camera pointed at the real place; a `generated` picture came out
 * of a model and depicts nothing that exists. The EU AI Act asks for that to be visible, and
 * this house has its own reason to want it: a card that sends the family somewhere is only
 * useful if the family can tell which parts of it were found and which were filled in.
 *
 * It is said in the credit line rather than stamped onto the picture, so the stored bytes stay
 * exactly what the source returned and the statement lives in the one place the family already
 * looks to find out where a photograph came from.
 *
 * Note the deliberate omission: the gradient field that stands in when there is no picture at
 * all is NOT counted here. It is drawn from the outing's own name by a dozen lines of CSS, no
 * model is involved, and it already says "Kein Foto" on its face. Calling it KI would be the
 * same species of confident wrongness the label exists to prevent.
 */
export const isGenerated = (tier) => tier === "generated";

/**
 * The credit line under a picture: who made it, under which licence, and where it lives.
 *
 * It used to be absent on every photograph. The app was read by one household on its own
 * network, and the family did not want small grey type over the pictures they were looking at.
 * That reason is gone: the app is going public, and CC BY and CC BY-SA allow showing a picture
 * only with an attribution "reasonable to the medium": the author, the licence with a link to
 * its deed, and the source with a link to the file's own page. Mapillary's terms (§11) also ask
 * for its name and a link to the image, which the source part gives. So every photograph
 * carries the line now, small, at the edge of the picture.
 *
 * Returns `{ parts: [{ text, href? }], free }`. The caller joins the parts with " · " and drops
 * the `href`s where it must not navigate away (the paired wall tablet). `free` says whether the
 * credit is complete enough to publish the picture with: false for an `unverified` row, and
 * false for a "free" row whose licence or author was never recorded, because a credit that
 * cannot name both is not the attribution the licence asks for. Nothing gates on it yet; it is
 * what a pre-launch check or purge should read.
 *
 * NOTHING HERE CHANGES WHAT WE MAY DO WITH A PICTURE. An `unverified` row gets an honest line,
 * "Foto: host · nicht frei lizenziert", never anything that looks like a licence, and
 * An unverified picture is shown to nobody; `photos:purge-unverified` removes the rows.
 *
 * A `generated` image is not a photograph of anywhere, and the family has to be able to see
 * that at a glance: its line says so and nothing else.
 */
export function photoCredit(i) {
  if (isGenerated(i.tier)) return { parts: [{ text: "KI-generiert · kein echtes Foto" }], free: true };

  const source = photoSource(i);
  if (i.rights === "unverified") {
    // The publisher's own Bildnachweis ("© Sven Falk") is kept: a press grant is conditional on
    // printing it, and it is their statement, not ours. It still claims no licence.
    return {
      parts: [
        i.attribution ? { text: i.attribution } : null,
        { text: `Foto: ${source?.text ?? "Quelle unbekannt"}` },
        { text: "nicht frei lizenziert" },
      ].filter(Boolean),
      free: false,
    };
  }
  if (i.tier === "family") {
    return { parts: [{ text: i.author ? `© ${i.author}` : "Eigenes Foto" }], free: true };
  }

  // `attribution` stands in for a missing author, except where it only names the archive:
  // "© Wikimedia Commons" would credit the shelf rather than the photographer.
  const who = i.author || (i.attribution && i.attribution !== source?.text ? i.attribution : null);
  const deed = licenceDeed(i.licence);
  // No "©" before a public-domain work: nobody holds a copyright to put it in front of.
  const pd = deed?.includes("/publicdomain/");
  const parts = [
    who ? { text: pd ? who : `© ${who}` } : null,
    i.licence ? (deed ? { text: i.licence, href: deed } : { text: i.licence }) : { text: "Lizenz unbekannt" },
    source,
  ].filter(Boolean);
  return { parts, free: Boolean(who && i.licence) };
}

/**
 * A licence string as the pipeline stores it, to the Creative Commons page that states it.
 * Anything not recognised exactly gets no link: a deed for the wrong version is a wrong claim.
 */
export function licenceDeed(licence) {
  if (!licence) return null;
  const l = licence.trim();
  const cc = /^CC[ -]?(BY(?:-SA)?)[ -](\d\.\d)(?:[ -]([a-z]{2}))?$/i.exec(l);
  // 4.0 has no national ports: "CC BY 4.0 de" would link a deed that does not exist.
  if (cc && !(cc[3] && Number(cc[2]) >= 4)) {
    const [, kind, version, port] = cc;
    return `https://creativecommons.org/licenses/${kind.toLowerCase()}/${version}/${port ? `${port.toLowerCase()}/` : ""}`;
  }
  if (/^CC0(?: 1\.0)?$/i.test(l)) return "https://creativecommons.org/publicdomain/zero/1.0/";
  if (/^(?:Public domain|PD|gemeinfrei)$/i.test(l)) return "https://creativecommons.org/publicdomain/mark/1.0/";
  return null;
}

/**
 * Where a picture lives, named for a reader: the archive's name, linked to the file's own page.
 *
 * A Commons row may store `Special:FilePath/…`, which answers with the raw image; the licence
 * asks for the page that states author and licence, so it is rewritten to `File:…`. An
 * `unverified` row is named by its host and never linked: half of them are Google Maps place
 * URLs, which `docs/findings.md` found pointing at the wrong place.
 */
function photoSource(i) {
  const src = i.source_url || null;
  let host = null;
  try {
    host = src ? new URL(src).hostname.replace(/^www\./, "") : null;
  } catch {
    host = null;
  }
  if (i.rights === "unverified") {
    if (!host) return null;
    return { text: /(^|\.)google\.[a-z.]+$/.test(host) ? "Google Maps" : host };
  }
  const href = src ? commonsFilePage(src.replace(/^http:\/\//, "https://")) : null;
  let text = host;
  if (i.tier === "wikimedia" || host === "commons.wikimedia.org") text = "Wikimedia Commons";
  else if (host?.endsWith("panoramax.xyz") || host?.endsWith("panoramax.fr")) text = "Panoramax";
  else if (i.tier === "mapillary" || host?.endsWith("mapillary.com")) text = "Mapillary";
  else if (i.tier === "destination_one") text = "Tourismus-Open-Data";
  if (!text) return null;
  return href ? { text, href } : { text };
}

const commonsFilePage = (url) => {
  const m = /^https:\/\/commons\.wikimedia\.org\/wiki\/Special:FilePath\/([^?#]+)/.exec(url);
  if (!m) return url;
  try {
    return `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(decodeURIComponent(m[1]).replace(/ /g, "_"))}`;
  } catch {
    return url; // a bare "%" in a file name: keep the stored link rather than fail the card
  }
};

/** The parts as one plain line, for a surface that shows text only. */
export const creditText = (c) => c.parts.map((p) => p.text).join(" · ");

/**
 * The widths `photos:store` renders. Duplicated from the stage on purpose.
 *
 * The client cannot import TypeScript, and a request for a width nobody rendered is a 404 —
 * so these two numbers have to agree with `WIDTHS` in `pipeline/stages/photos-store.ts`. If
 * you change them there, change them here.
 */
export const MEDIA_WIDTHS = [480, 1080];

/**
 * Where to fetch a picture from, at the size the surface will actually show it.
 *
 * Our own rendition when there is one: a list row was downloading a 900 KB original to paint
 * it 96 px wide, and every one of those requests went to somebody else's server. `local_path`
 * is the stem `photos:store` wrote; the file is immutable, so the phone caches it for a year.
 *
 * The remote URL stays as the fallback, because the store runs behind the harvest and a
 * picture found this morning has not been fetched yet. For Commons that fallback still asks
 * for a rendering rather than the original.
 */
export function thumb(url, width = 900, local = null) {
  if (local) {
    const w = MEDIA_WIDTHS.find((m) => m >= width) ?? MEDIA_WIDTHS[MEDIA_WIDTHS.length - 1];
    return `/media/${local}-${w}.webp`;
  }
  if (!url) return null;
  let out = url.replace(/^http:\/\//, "https://");
  if (out.includes("Special:FilePath") && !out.includes("width=")) {
    out += `${out.includes("?") ? "&" : "?"}width=${width}`;
  }
  return out;
}

/**
 * The pictures for an outing, in ladder order, always with at least one entry.
 *
 * The generated card is the LAST RESORT, not a trailing slide. It is labelled "Kein Foto"
 * rather than dressed as terrain: we hold no elevation data, so claiming the graphic depicts
 * the ground would be exactly the kind of confident fiction ADR 0002 forbids.
 *
 * It is appended only when there is no photograph at all. Appending it unconditionally gave
 * every one of the 744 published cards that HAS a picture a second, blank one — the hero
 * showed two dots and "tippen für nächstes Bild", and the next picture was the empty field.
 * A gallery whose second page is nothing invites the tap that shows nothing.
 */
/**
 * Whose picture a Termin is showing, said out loud.
 *
 * An event can borrow the venue's photograph or its organiser's when nobody published one for
 * the Termin itself (see `EVENT_IMAGE_LADDER` server-side). Both are honest pictures of a real
 * thing and neither is a picture of the afternoon the family is deciding about — so the label
 * changes with the subject rather than the picture being passed off as the event's. `event`
 * and an absent subject both fall through to the normal tier wording; only a borrowed picture
 * announces itself.
 */
const SUBJECT_KIND = {
  outing: "Foto vom Ort",
  // The organiser stand-in is a Commons picture of their town (`photos-hosts`), not their own.
  host: "Foto aus der Gegend",
};

/**
 * `width` is what the CALLER will paint it at, not what the source happens to be. A row thumb
 * asks for 480 and a hero for 1080, and the whole point of the store is that those are two
 * different files rather than one file scaled twice.
 */
export function pictures(o, width = 1080) {
  const list = (o.images?.length ? o.images : (o.image ? [{
    // The flat shape: an outing card from the deck hands over its one leading picture. The
    // credit line reads licence, author, attribution, source_url and rights from it.
    tier: o.image_tier, url: o.image, attribution: o.image_attribution,
    licence: o.image_licence, author: o.image_author,
    source_url: o.image_source_url, rights: o.image_rights, subject: o.image_subject,
    local_path: o.image_local,
  }] : []))
    .filter((i) => i.url)
    .map((i) => ({
      url: thumb(i.url, width, i.local_path),
      // WHERE TO GO WHEN OUR OWN RENDITION IS NOT THERE.
      //
      // `local_path` says the store wrote a file; it does not say the file is on THIS machine.
      // A fresh container is exactly that case and it is not an edge one: the seed ships every
      // populated `local_path` and the image deliberately does not ship `data/media`, so until
      // the first `pipeline push` there are ~5 500 stems and no files, and every card on every
      // phone would fall back to the generated field. A wrong `WASGEHT_MEDIA` does the same.
      //
      // The remote URL is right there in the payload, which is what three comments in this
      // file and in app.ts already promise happens. Now it does.
      fallback: i.local_path ? thumb(i.url, width, null) : null,
      // Per entry, not per card. A Termin's gallery can open on its own photograph and continue
      // into the venue's, so one shared `o.image_subject` would have labelled the museum's
      // Schaefertage picture as a picture of this Wednesday's Bastelnachmittag.
      kind: SUBJECT_KIND[i.subject] || tierKind(i) || "Foto",
      borrowed: Boolean(SUBJECT_KIND[i.subject]),
      generated: isGenerated(i.tier),
      rights: i.rights ?? "free",
      // `notice` is the statement written OVER the picture, about the picture itself: only a
      // generated image has one. `credit` is the attribution line under a photograph.
      notice: isGenerated(i.tier) ? creditText(photoCredit(i)) : null,
      credit: isGenerated(i.tier) ? null : photoCredit(i),
    }));
  if (list.length === 0) {
    list.push({
      url: null,
      fallback: null,
      kind: "Kein Foto",
      borrowed: false,
      generated: false,
      rights: "free",
      notice: "Noch kein Foto",
      credit: null,
    });
  }
  return list;
}

const hash = (str) => {
  let n = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    n ^= str.charCodeAt(i);
    n = Math.imul(n, 16777619);
  }
  return Math.abs(n);
};

// Steel blue for `technik`, 16° off `wasser` — the same distance the file already accepts
// between klettern/aussicht (40/46) and verstecken/tiere (108/112). `spielen` has never had
// an entry and falls to the 96 default; it is left that way rather than guessed at here.
const PAYOFF_HUE = {
  wasser: 196, hoehle: 258, tiere: 112, verstecken: 108,
  klettern: 40, aussicht: 46, buddeln: 36, rutschen: 14, feuer: 18,
  technik: 212,
};

/**
 * The generated card: contour-ish bands over a two-stop wash, seeded from the slug so a
 * place always looks the same, and hued by its primary payoff so a cave never looks like a
 * lake. Decoration derived from data we hold — not a depiction of ground we have not
 * measured, and never a grey box.
 */
export function generatedField(o) {
  const seed = hash(o.slug || o.name || String(o.id ?? ""));
  const hue = PAYOFF_HUE[o.payoff?.[0]] ?? 96;
  const cx = 32 + (seed % 34);
  const cy = 40 + ((seed >> 5) % 30);
  const r1 = 8 + ((seed >> 9) % 7);
  const r2 = 13 + ((seed >> 13) % 9);
  const rot = ((seed >> 17) % 21) - 10;
  const sat = 20 + ((seed >> 21) % 12);
  const lum = 26 + ((seed >> 24) % 12);
  return [
    `transform:rotate(${rot}deg)`,
    "background:" + [
      `repeating-radial-gradient(ellipse 120% 78% at ${cx}% ${cy}%, rgba(255,255,255,0) 0 ${r1}px, rgba(255,255,255,.30) ${r1}px ${r1 + 1.4}px)`,
      `repeating-radial-gradient(ellipse 90% 130% at ${100 - cx}% ${100 - cy}%, rgba(0,0,0,0) 0 ${r2}px, rgba(0,0,0,.11) ${r2}px ${r2 + 1.2}px)`,
      `radial-gradient(ellipse 130% 90% at ${cx}% ${cy}%, hsl(${hue} ${sat - 4}% ${lum + 30}%) 0%, hsl(${hue} ${sat - 8}% ${lum + 17}%) 46%, hsl(${hue + 12} ${sat - 12}% ${lum + 2}%) 100%)`,
    ].join(","),
  ].join(";");
}

// ── facts: what is known, and what is therefore open ──────────────────────────────

const jaNein = (v) => (v === null || v === undefined ? null : (Number(v) ? "Ja" : "Nein"));

const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];

function seasonText(mask) {
  if (typeof mask === "string" && mask.trim()) return mask.trim();
  if (typeof mask !== "number" || !mask) return null;
  const on = MONTHS.filter((_, i) => mask & (1 << i));
  return on.length && on.length < 12 ? on.join(" · ") : null;
}

/**
 * Every fact the app can hold, in the order it matters to this family.
 *
 * `stroller_ok` and `carrier_needed` lead because with a baby or toddler they are the
 * difference between the whole family going and half of it going.
 */
export const FACTS = [
  { field: "stroller_ok", label: "Kinderwagen", ask: "Kommt man mit dem Kinderwagen hin?", key: true, why: "Wichtig mit Baby oder Kleinkind", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "carrier_needed", label: "Trage nötig", ask: "Braucht man eine Trage?", key: true, options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "toilets", label: "Toiletten", ask: "Gibt es Toiletten?", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "changing_table", label: "Wickeltisch", ask: "Gibt es einen Wickeltisch?", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "duration_minutes", label: "Dauer", ask: "Wie lange bleibt man?", options: [["1 Std", 60], ["2 Std", 120], ["3 Std", 180], ["4 Std+", 240]], render: (v) => (v ? (v < 60 ? `${v} Min` : `${de(v / 60)} Std`) : null) },
  { field: "age_min", label: "Ab Alter", ask: "Ab welchem Alter lohnt es?", options: [["ab 1", 1], ["ab 3", 3], ["ab 6", 6]], render: (v) => (v ? `ab ${v} Jahren` : null) },
  { field: "age_max", label: "Bis Alter", ask: "Wird es für Größere langweilig?", options: [["bis 6", 6], ["bis 10", 10]], render: (v) => (v ? `bis ${v} Jahre` : null) },
  { field: "shade", label: "Schatten", ask: "Gibt es Schatten?", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "picnic_ok", label: "Picknick", ask: "Kann man picknicken?", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "food_onsite", label: "Einkehr", ask: "Gibt es vor Ort etwas zu essen?", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "bbq_ok", label: "Grillen", ask: "Darf man grillen?", options: [["Ja", 1], ["Nein", 0]], render: jaNein },
  { field: "cost_note", label: "Eintritt", ask: "Kostet es Eintritt?", options: [["Kostenlos", "kostenlos"], ["Eintritt", "kostet Eintritt"]], render: (v) => (v ? String(v) : null) },
];

/** Sources whose page states opening hours. An encyclopedia has none, destination.one's link is raw data. */
const HOURS_PAGES = new Set(["albverein-turm"]);

/**
 * Splits an outing into the facts that are known and the questions that are therefore open.
 *
 * Computed geometry (walk, ascent, parking) sits alongside asserted facts in the same grid
 * because the family does not care which pipeline stage produced a number — but it is never
 * *asked*, because no answer from a car park could improve it.
 */
export function factRows(detail, skipped = []) {
  const layers = detail.field_layers || {};
  const known = [];
  const push = (field, label, value, href = null) => {
    if (value === null || value === undefined || value === "") return;
    known.push({ field, label, value, href, byUs: layers[field] === "human" });
  };

  const km = de(detail.drive_km);
  push("drive_minutes", "Fahrzeit ab Eningen", detail.drive_minutes === null || detail.drive_minutes === undefined
    ? null
    : `${detail.drive_minutes} Min${km ? ` · ${km} km` : ""}`);
  push("walk_km", "Weg", de(detail.walk_km) ? `${de(detail.walk_km)} km` : null);
  push("ascent_m", "Aufstieg", detail.ascent_m ? `${detail.ascent_m} m` : null);
  push("parking_distance_m", "Parkplatz",
    detail.parking_distance_m !== null && detail.parking_distance_m !== undefined
      ? `${detail.parking_distance_m} m${detail.parking_note ? ` · ${detail.parking_note}` : ""}`
      : (detail.parking_note || null));

  const f = detail.facts || {};
  for (const def of FACTS) if (def.field !== "cost_note") push(def.field, def.label, def.render(f[def.field]));
  // Always there: that nobody knows the price is worth knowing before the drive.
  push(f.cost_note && layers.cost_note === "human" ? "cost_note" : "cost_adult_cents", "Eintritt", admissionText(detail.admission, f));
  if (f.opening_hours) {
    // What somebody of the family wrote is words already.
    const said = hoursText(f.opening_hours) ?? (layers.opening_hours === "human" ? f.opening_hours : null);
    const page = said ? null : (detail.sources || []).find((s) => s.url && HOURS_PAGES.has(s.source_kind));
    push("opening_hours", "Öffnungszeiten", said ?? "Auf der Webseite nachsehen", page?.url);
  }
  push("season_mask", "Saison", seasonText(f.season_mask));
  push("weather", "Wetter", f.weather || null);

  const knownFields = new Set(known.map((k) => k.field));
  if (f.cost_note || detail.admission === "free" || detail.admission === "price") knownFields.add("cost_note");
  const open = FACTS.filter((def) => !knownFields.has(def.field) && !skipped.includes(def.field));

  return { known, open };
}

/** Above the open questions: why we ask, not how little we know. */
export const OPEN_INTRO = "Wart ihr schon hier? Dann wisst ihr mehr als wir.";

// ── warnings, straight from the flags ─────────────────────────────────────────────

export function warning(o) {
  if (o.memorial) {
    return {
      cls: "look", kicker: "Ort des Gedenkens",
      text: "Kein Ausflug mit kleinen Kindern. Er steht hier, damit nicht vergessen wird, was geschehen ist.",
    };
  }
  if (o.look_at_only) {
    return {
      cls: "look", kicker: "Nur zum Schauen",
      text: "Für Kinder ist hier nichts zu tun. Steht deshalb nicht bei den Vorschlägen, eher etwas für einen Abend zu zweit.",
    };
  }
  if (o.gem_candidate) {
    return {
      cls: "gem", kicker: "Noch ohne Beschreibung",
      text: "Diesen Ort kennen wir nur von der Landkarte. Beschrieben hat ihn noch niemand. Schaut euch vorher die Fotos bei Google Maps an.",
    };
  }
  if (o.seasonal || o.weather_dependent) {
    return {
      cls: "season", kicker: o.seasonal ? "Saison" : "Wetterabhängig",
      text: o.seasonal
        ? "Außerhalb der Saison geht es hier womöglich nicht. Schaut vor der Fahrt nach."
        : "Hängt vom Wetter ab. Schaut bei Regen vor der Fahrt nach.",
    };
  }
  return null;
}

// ── dates ─────────────────────────────────────────────────────────────────────────

/**
 * Today as `YYYY-MM-DD`, in the phone's own timezone.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC day, and Berlin is ahead of it: between
 * 00:00 and 02:00 local (01:00 in winter) it still says yesterday. Everything that compares a
 * stored day against "today" has to agree, or a bookmark whose day has just passed is kept an
 * extra day while `dayDiff` already calls it "in -1 Tagen", and a notification dismissed last
 * night does not come back in the morning. The same reason `src/core/time.ts` exists server-side.
 */
export function todayKey(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const DATE_FMT = new Intl.DateTimeFormat("de-DE", { day: "numeric", month: "long", year: "numeric" });

export function humanDate(iso) {
  if (!iso) return null;
  const d = new Date(iso.length <= 10 ? `${iso}T12:00:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : DATE_FMT.format(d);
}

// ── events: the only thing in this app with a deadline ────────────────────────────

const DAY_HEADING = new Intl.DateTimeFormat("de-DE", { weekday: "long", day: "numeric", month: "long" });

/** "Samstag, 5. September" — the heading over one day in the calendar. */
export const dayHeading = (iso) => (iso ? DAY_HEADING.format(new Date(`${iso}T12:00:00`)) : null);

/** Whole days from today to `iso`, on local midnights so a timezone cannot shift a day. */
export function dayDiff(iso, now = new Date()) {
  if (!iso) return null;
  const then = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(then.getTime())) return null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  return Math.round((then - today) / 86400000);
}

export const relDay = (n) => (n === 0 ? "heute" : n === 1 ? "morgen" : n === null ? null : `in ${n} Tagen`);

/**
 * The clock either end of an event, and nothing more.
 *
 * `time_label` is the server's — it is already null for an all-day row and for a run that
 * began before today, because a start time from three weeks ago is not when you turn up. The
 * end is only shown when the source stated one ON THIS DAY: 47 of 134 rows state an end at
 * all, and an event that runs to Sunday has no "bis" that belongs beside today's date.
 */
export function eventTimes(ev) {
  const from = ev.time_label || null;
  // Both labels come off the card, where one tested rule converts them: `ends_at` carries a
  // zone as often as `starts_at` does, and reading the two by different rules is how a row
  // came to say `17:00 bis 16:00`. A card without the field shows no end rather than a
  // plausible wrong one.
  const to = ev.end_day && ev.end_day === ev.next_occurrence ? (ev.end_time_label || null) : null;
  return { from, to: to && to !== from ? to : null };
}

/** "läuft noch bis Sonntag" — only for a run whose stated end is on a later day. */
export function eventRunsUntil(ev) {
  const end = ev.end_day || "";
  if (!end || !ev.next_occurrence || end <= ev.next_occurrence) return null;
  return `läuft bis ${dayHeading(end)}`;
}

/** Where and how far. Never a venue coordinate — see the note in src/core/events.ts. */
export const eventPlace = (ev) => [
  ev.venue_text || ev.municipality,
  ev.drive_minutes === null || ev.drive_minutes === undefined ? null : `${ev.drive_minutes} Min`,
].filter(Boolean).join(" · ");

export const stars = (rating) => {
  const n = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
  return "●●●●●".slice(0, n) + "○○○○○".slice(0, 5 - n);
};

/** "vor 3 Stunden" — used to date the cached corpus rather than just calling it stale. */
export function ago(timestamp) {
  if (!timestamp) return null;
  const mins = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  if (mins < 2) return "gerade eben";
  if (mins < 90) return `vor ${mins} Min`;
  const hours = Math.round(mins / 60);
  if (hours < 36) return `vor ${hours} Std`;
  return `vor ${Math.round(hours / 24)} Tagen`;
}

export const weeksSince = (iso) => {
  if (!iso) return null;
  const d = new Date(iso.length <= 10 ? `${iso}T12:00:00` : iso);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor((Date.now() - d.getTime()) / (7 * 86400000));
};

/**
 * What a Termin that will not happen as printed has to say first: `{ title, text }`, or null
 * while it is on. "Fällt aus" outranks the rest, because it is the one that needs no phone call.
 */
export function eventOff(ev) {
  if (ev?.cancelled) return { title: "Fällt aus", text: "So steht es beim Veranstalter." };
  if (ev?.withdrawn) {
    return { title: "Steht nicht mehr im Kalender des Veranstalters", text: "Warum, wissen wir nicht. Fragt vor der Fahrt dort nach." };
  }
  if (ev?.postponed) {
    return { title: "Verschoben", text: "Ob der Tag hier schon der neue ist, wissen wir nicht. Schaut in die Ankündigung." };
  }
  return null;
}

/**
 * When the reminder for a Termin goes out (18:00 the evening before, src/push/schedule.ts), or
 * null when that moment has passed.
 */
export function reminderWhen(ev, now = new Date()) {
  const d = dayDiff(ev.next_occurrence, now);
  if (d > 1) return "am Vortag um 18 Uhr";
  return d === 1 && now.getHours() < 18 ? "heute um 18 Uhr" : null;
}

/** What a bell promises on a phone that `rings` or not; null when it only puts the Termin on the list. */
export function reminderPhrase(ev, rings, now = new Date()) {
  if (dayDiff(ev.next_occurrence, now) === 0) return "läuft heute";
  const when = rings ? reminderWhen(ev, now) : null;
  return when && `Erinnerung ${when}`;
}

/** Navigation targets the car park where we have one, and says so when we do not. */
export function navTarget(o) {
  const hasParking = o.parking_lat !== null && o.parking_lat !== undefined
    && o.parking_lon !== null && o.parking_lon !== undefined;
  const lat = hasParking ? o.parking_lat : o.lat;
  const lon = hasParking ? o.parking_lon : o.lon;
  return {
    url: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`,
    short: hasParking ? "Navi zum Parkplatz" : "Navi zum Ort",
    note: hasParking ? null : "einen Parkplatz kennen wir nicht",
  };
}

/**
 * A search for the place on Google Maps, so the family can look at photographs and reviews
 * there instead of this app copying them. Copying Google's photographs is not allowed; a link
 * is, and it needs no API key.
 *
 * A SEARCH BY NAME, NEVER A STORED PLACE LINK. The place URLs `photos:maps` recorded in
 * `image.source_url` were spot-checked and two of three pointed at a street and at a shop,
 * not at the outing. A search claims nothing: Google shows what it thinks matches and the
 * family sees the map before trusting it. The municipality is added because bare names like
 * "Grillplatz" or "Burgstall" exist in every second town; it is left out when the name
 * already carries it, as in "Freibad (Tübingen)".
 */
export function mapsSearch(o) {
  const name = String(o.name ?? "").trim();
  const town = String(o.municipality ?? "").trim();
  const query = town && !name.toLowerCase().includes(town.toLowerCase()) ? `${name}, ${town}` : name;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/**
 * Mapillary's street-level pictures around the place, opened in Mapillary itself. A link, not an
 * embedded viewer: an embed would contact Meta's servers on every page view, and before this app
 * is public that would need a consent step. Coordinates rather than a name, because Mapillary
 * has no place search — it shows whatever pictures exist around the point, or an empty map.
 */
export function mapillaryAt(o) {
  // `Number(null)` is 0, which is a real coordinate in the Gulf of Guinea, not "unknown".
  if (o.lat === null || o.lat === undefined || o.lon === null || o.lon === undefined) return null;
  const lat = Number(o.lat);
  const lon = Number(o.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return `https://www.mapillary.com/app/?lat=${lat.toFixed(6)}&lng=${lon.toFixed(6)}&z=17`;
}

export const DISCARD_REASONS = [
  ["not_an_outing", "Kein Ausflugsziel"],
  ["dull_for_kids", "Nichts für unsere Kinder"],
  ["no_public_access", "Kein Zutritt"],
  ["gone", "Gibt es nicht mehr"],
  ["too_far", "Zu weit"],
  ["unverifiable", "Nicht zu finden"],
  ["junk_source", "Falscher Eintrag"],
];

/** After "Zurückholen": a place sorted out for everybody stays away, whatever a household takes back. */
export const backLine = (name, res) => (res?.stillHidden
  ? `Zurückgeholt. „${name}“ bleibt aber weg: Der Ort wurde inzwischen für alle aussortiert.`
  : `„${name}“ ist wieder dabei.`);
