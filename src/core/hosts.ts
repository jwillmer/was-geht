import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { slugify } from "../lib/geo.ts";

/**
 * Veranstalter: who put a Termin on, as an entity you can browse.
 *
 * WHY THIS IS NOT `event.organizer`, which is the obvious answer and the wrong one — and the
 * argument is narrower than "that column is junk", because it is not.
 *
 * Measured per source. `kommone_ics` (1 692 rows), `contao_epoch` and `contao_microdata`
 * never write it at all. `beuren_listing` used to write a whole teaser paragraph into it —
 * `mit dem Team Gästeführung` ×14, and a 480-character block about Streuobst — and that was
 * a parser bug, now fixed in `sources/venue-events.ts`; the column is 0 of 44 there, which
 * is the correct value. What remains is `hw_typo3` (446 rows) and `jsonld` (21), where the
 * field really does hold names: `Schwäbischer Albverein`, `Kunstverein Markgröningen e.V.`,
 * `HGV Beuren`.
 *
 * IT IS STILL NOT AN ENTITY, and that is what decides this. 365 distinct strings over 467
 * rows. Over the population that actually reaches the calendar it is thinner still: 31 of
 * the 77 Termine in a four-week window carry one, across 30 distinct strings — one Termin
 * each. And roughly a third of those 30 are not organisations at all but an event's own
 * working group, named once and never again: `Basarteam Kinderkleiderbasar`,
 * `Kinderflohmarktteam`, `Elterninitiative`, `Wuki-Team`, `VIA`. Nothing separates those
 * from `Musikverein Unlingen e. V.` that does not also lose `Kolpingsfamilie Zwiefalten`,
 * `CVJM Unterhausen` and `Liederkranz Unterlenningen`, which are real Vereine carrying no
 * Verein word. Add the unnormalised duplicates on top — `Schwäbischer Albverein` beside
 * `Schwäbischer Albverein - Ortsgruppe Owen`, `Gemeinde` beside `Gemeindeverwaltung` — and a
 * browsable list built on this column would be several hundred names, almost all of them
 * showing `zurzeit nichts`, some of them the same body twice and some of them not bodies at
 * all. A rule that cannot tell two cases apart must decline both.
 *
 * The ONE thing the column is trusted for is `claimedBy`, below: a stated organiser that
 * exactly equals the name of a venue somebody already curated. There the registry does the
 * identifying and the string is only checked against it.
 *
 * SO THE IDENTITY COMES FROM THE SOURCE, NOT FROM A FIELD INSIDE IT. Both harvests already
 * know exactly whose calendar they fetched, because a config row names it:
 *
 *   gemeinde   `sources/municipal-calendars.json` — one row per town, and the town's own
 *              feed IS the Gemeinde. `event.municipality` is populated on every row and
 *              matches that registry exactly (63 of 63, measured), so the join is a lookup
 *              rather than a guess.
 *   museum     `sources/venue-calendars.json` — curated rows that NAME the venue. This is
 *              where `Freilichtmuseum Beuren` comes from, and the harvest already attaches
 *              its events by identity rather than by coordinate.
 *
 * WHAT IS DELIBERATELY NOT DERIVED. `verein` and `hof` exist in `HOST_KINDS` — the type
 * carries them and the interface colours them — and produce **no rows**. The only candidate
 * source is `event.organizer`, and the measurement above is why it is not one yet. What
 * would change that is a registry: a curated list naming the Vereine and Höfe that publish
 * in this region, the way `venue-calendars.json` names the museums, at which point
 * `claimedBy` already resolves a stated name to it. That is a research job with a real
 * source at the end of it, not a normalisation heuristic over 365 strings. Until then a kind
 * with no verified source lists nothing; that is ADR 0002 applied to an entity rather than
 * to a fact.
 *
 * WHY THERE IS NO `host` TABLE AND NO `event.host_id`. The identity is computable from three
 * columns this database already stores — `source_kind`, `municipality`, `outing_id` — plus
 * the two registries the harvest reads anyway. A denormalised column would have to be
 * backfilled, kept in step by two harvest stages, and could drift from the config that is
 * actually the source of truth; a derived answer cannot. So this module is a resolver and no
 * migration was needed.
 *
 * WHY THE NAME IS THE BARE MUNICIPALITY. The mock writes `Gemeinde Sonnenbühl` and `Stadt
 * Reutlingen`. Nothing in this database says which of those a town is — the distinction is a
 * legal one and no source we hold asserts it — so the name is `Sonnenbühl`, and the kind
 * label says "Gemeinde & Stadt" for both. Deriving `Stadt` from a hostname would be exactly
 * the invention ADR 0002 forbids.
 */

export type HostKindId = "gemeinde" | "verein" | "museum" | "hof";

export type HostKind = {
  id: HostKindId;
  /** Singular, for a row: `Museum & Schauort`. */
  label: string;
  /** For a heading over a whole kind: `Museen und Schauorte`. */
  plural: string;
  /** A CSS custom property already defined in `public/app.css`. */
  colour: string;
};

/**
 * The four kinds a Veranstalter can be.
 *
 * All four are here even though two derive nothing, because the interface has to render a
 * kind it does not yet have rows for the day the first Verein calendar lands, and because a
 * type that omits them would make adding one a schema change rather than a config change.
 */
export const HOST_KINDS: readonly HostKind[] = [
  { id: "gemeinde", label: "Gemeinde & Stadt", plural: "Gemeinden und Städte", colour: "var(--water)" },
  { id: "verein", label: "Verein", plural: "Vereine", colour: "var(--moss)" },
  { id: "museum", label: "Museum & Schauort", plural: "Museen und Schauorte", colour: "var(--cave)" },
  { id: "hof", label: "Hof & Laden", plural: "Höfe und Läden", colour: "var(--ochre)" },
];

export const hostKind = (id: HostKindId): HostKind | undefined =>
  HOST_KINDS.find((k) => k.id === id);

/** `Museum & Schauort`. The word that goes on the mono line beside an organiser's name. */
export const hostKindLabel = (id: HostKindId): string => hostKind(id)?.label ?? "Veranstalter";

/** One organiser, without the count — everything that is true of it whatever the window is. */
export type Host = {
  /** `gemeinde:eningen-unter-achalm`, `museum:3984`. Stable, and safe in a URL. */
  id: string;
  name: string;
  kind: HostKindId;
  /**
   * The A–Z section it belongs in — one uppercase letter, umlauts folded.
   *
   * Computed here rather than on the phone so that `Öpfingen` cannot end up in a section of
   * its own between Z and nothing, which is what `name.charAt(0).toUpperCase()` gives.
   */
  letter: string;
  /** What the list sorts on: the same folded form, so order and section agree. */
  sort_key: string;
};

const here = dirname(fileURLToPath(import.meta.url));
const MUNICIPAL_CONFIG = join(here, "../pipeline/sources/municipal-calendars.json");
const VENUE_CONFIG = join(here, "../pipeline/sources/venue-calendars.json");

type MunicipalConfig = { municipality: string; family: string; url: string };
type VenueConfig = { outingId: number; venue: string; family: string; url: string };

type Registry = {
  hosts: Host[];
  byId: Map<string, Host>;
  /** `source_kind` values a municipal calendar produces, taken from the registry itself. */
  municipalKinds: string[];
  /** `source_kind` values a venue calendar produces, taken from the registry itself. */
  venueKinds: string[];
  /** Municipality -> host id, for folding a count query's rows. */
  byMunicipality: Map<string, string>;
  /** Outing id -> host id, likewise. */
  byOuting: Map<number, string>;
  /** Host id -> the outing its config row names. Museums only. */
  outingOf: Map<string, number>;
  /**
   * A venue's own name, exactly as the registry writes it, -> that venue's host id.
   *
   * For the rows where a MUNICIPAL feed states the venue as the organiser. See `claimedBy`.
   */
  byVenueName: Map<string, string>;
  /**
   * Host id -> the origin of the calendar URL its config row names.
   *
   * This is the strongest statement of "this web site belongs to this organiser" the project
   * has, and it costs nothing: the site PUBLISHED the calendar the events were harvested
   * from, so the link is causal rather than matched. Every attempt to derive an organiser's
   * web site from `event.organizer` instead was measured and declined — one in twelve of the
   * town-supplied links resolved to a different body altogether.
   */
  siteOf: Map<string, string>;
};

let cached: Registry | null = null;

/**
 * Read the two registries once.
 *
 * Lazily, so importing this module from a test or a stage that never asks costs nothing, and
 * memoised because 64 rows of JSON do not need re-parsing per request. The parser families
 * are read out of the same files rather than written down a second time here: a new venue
 * family added to the config is then known to the read path without an edit in two places.
 */
function registry(): Registry {
  if (cached) return cached;

  const municipal = JSON.parse(readFileSync(MUNICIPAL_CONFIG, "utf8")) as MunicipalConfig[];
  const venues = JSON.parse(readFileSync(VENUE_CONFIG, "utf8")) as VenueConfig[];

  const hosts: Host[] = [];
  const byMunicipality = new Map<string, string>();
  const byOuting = new Map<number, string>();
  const outingOf = new Map<string, number>();
  const byVenueName = new Map<string, string>();
  const siteOf = new Map<string, string>();

  /** The scheme and host of a config row's calendar URL, which is that organiser's site. */
  const originOf = (url: string): string | null => {
    try { return new URL(url).origin; } catch { return null; }
  };

  for (const row of municipal) {
    const id = `gemeinde:${slugify(row.municipality)}`;
    // One feed per town in the registry today. A second row for the same town would be two
    // feeds for one Gemeinde, which is still one organiser.
    if (byMunicipality.has(row.municipality)) continue;
    byMunicipality.set(row.municipality, id);
    const origin = originOf(row.url);
    if (origin) siteOf.set(id, origin);
    hosts.push(makeHost(id, row.municipality, "gemeinde"));
  }

  for (const row of venues) {
    // Keyed on the outing rather than on the name, for the reason `harvest-venue-events`
    // gives about its own external ids: the id is what the config actually keys on, and a
    // renamed museum must not orphan its own rows — or, here, its own link.
    const id = `museum:${row.outingId}`;
    if (byOuting.has(row.outingId)) continue;
    byOuting.set(row.outingId, id);
    outingOf.set(id, row.outingId);
    byVenueName.set(row.venue.trim(), id);
    const origin = originOf(row.url);
    if (origin) siteOf.set(id, origin);
    hosts.push(makeHost(id, row.venue, "museum"));
  }

  hosts.sort((a, b) => (a.sort_key < b.sort_key ? -1 : a.sort_key > b.sort_key ? 1 : 0));

  cached = {
    hosts,
    byId: new Map(hosts.map((h) => [h.id, h])),
    municipalKinds: [...new Set(municipal.map((r) => r.family))].sort(),
    venueKinds: [...new Set(venues.map((r) => r.family))].sort(),
    byMunicipality,
    byOuting,
    outingOf,
    byVenueName,
    siteOf,
  };
  return cached;
}

/**
 * The one place `event.organizer` is read, and the only rule under which it is trusted.
 *
 * A municipal calendar sometimes states the venue as the organiser: Beuren's own feed carries
 * two rows — `Kartoffeltag` and `Markt der Arche des Geschmacks` — whose `organizer` is the
 * exact string `Freilichtmuseum Beuren`. Those are the museum's events published through the
 * town, and filing them under the Gemeinde is wrong in a way the family would notice: they
 * would be missing from the museum's own list while sitting in Beuren's.
 *
 * SO THE RULE IS AS NARROW AS IT CAN BE: the trimmed organiser string must EQUAL, verbatim,
 * the name a curated venue row already carries. Nothing is scored, nothing is contained,
 * nothing is case-folded.
 *
 *   - No containment, because `Förderverein Freilichtmuseum Beuren` is a different legal
 *     entity from the museum and would be claimed by a `LIKE '%…%'` rule.
 *   - No case folding, because the same comparison has to run in SQL for the filter and in
 *     JavaScript for the counts, and SQLite's `lower()` is ASCII-only while JavaScript's is
 *     not — `Ä` would fold on one side and not the other, and the count beside a name would
 *     stop matching the list behind it. `trim()` means the same thing in both.
 *   - The registry does the identifying, not this function. It is not deciding what kind of
 *     organisation a string names; it is checking a stated name against a row somebody
 *     curated, which is the difference ADR 0002 draws between evidence and inference.
 *
 * Measured over all 2 534 rows: exactly two match, both correctly, and nothing else in the
 * corpus so much as contains a venue name.
 */
export const claimedBy = (organizer: string | null): string | null =>
  organizer === null ? null : (registry().byVenueName.get(organizer.trim()) ?? null);

/**
 * The organiser strings a venue registry claims, for a SQL `IN` list.
 *
 * Exported so the counting query can fold 365 distinct organiser strings down to the handful
 * that mean anything here before it groups — and so that query and `claimedBy` are asking
 * the same question of the same list.
 */
export const venueNames = (): readonly string[] => [...registry().byVenueName.keys()];

const makeHost = (id: string, name: string, kind: HostKindId): Host => ({
  id,
  name,
  kind,
  letter: sectionLetter(name),
  sort_key: sortKey(name),
});

/**
 * The key an organiser list is ordered by: the name with its umlauts written out.
 *
 * `slugify` already folds `ä→ae`, `ö→oe`, `ü→ue`, `ß→ss`, which is DIN 5007-2 — the ordering
 * a German phone book uses — so `Öpfingen` sorts among the O's rather than after Z, and the
 * order matches the section the row is filed under instead of contradicting it.
 */
export const sortKey = (name: string): string => slugify(name);

/**
 * The A–Z section heading a name belongs under.
 *
 * `Öpfingen` -> `O`, `Gönninger Seen` -> `G`, `Höhlenverein` -> `H`. The two with the umlaut
 * INSIDE the word are the ones that catch an implementation which folds the whole string and
 * then takes something other than its first character. A name that folds to nothing at all —
 * it could only be punctuation — gets `#` rather than an empty heading.
 */
export function sectionLetter(name: string): string {
  const first = sortKey(name).charAt(0);
  return first === "" ? "#" : first.toUpperCase();
}

/** Every organiser this database can name, in list order. Zero-event ones included. */
export const allHosts = (): readonly Host[] => registry().hosts;

/** One organiser by id, or null — an id from an old link is not a reason to show everything. */
export const findHost = (id: string): Host | null => registry().byId.get(id) ?? null;

/** Where that organiser publishes, as an origin — `https://www.ludwigsburg.de` — or null. */
export const hostSite = (id: string): string | null => registry().siteOf.get(id) ?? null;

/**
 * Whose calendar this row came off.
 *
 * The three columns are the evidence: `source_kind` says which parser family produced it and
 * therefore which registry names the organiser, and then the municipality or the outing says
 * which row of that registry. Returns null for anything else — a hand-entered row, or a
 * family whose config has since been removed — and null means "no organiser we can name",
 * which is a better answer than filing it under a town it merely happens to sit in.
 */
export function hostIdOf(
  sourceKind: string | null,
  municipality: string | null,
  outingId: number | null,
  organizer: string | null = null,
): string | null {
  const reg = registry();
  if (sourceKind === null) return null;
  if (reg.venueKinds.includes(sourceKind)) {
    return outingId === null ? null : (reg.byOuting.get(outingId) ?? null);
  }
  if (reg.municipalKinds.includes(sourceKind)) {
    // A stated venue name wins over the town, and only a stated venue name does — anything
    // else in `organizer` falls straight through to the Gemeinde, which is the right
    // fallback: the town's feed published it, so the town is the answer until something
    // better is verified. See `claimedBy`.
    return claimedBy(organizer)
      ?? (municipality === null ? null : (reg.byMunicipality.get(municipality) ?? null));
  }
  return null;
}

/**
 * The SQL that selects one organiser's events, as a fragment for the events query.
 *
 * A fragment rather than a list of ids so the filter runs INSIDE the query: the calendar
 * asks for a page of rows, and a `LIMIT` applied before the organiser was checked would come
 * back short — the same argument `FULL_SQL` makes in `core/events.ts`, and the same one the
 * sold-out test guards.
 *
 * `e` is the alias the events query uses. Null for an id this build cannot resolve; the
 * caller turns that into "no rows", never into "all rows".
 */
export function hostWhere(id: string): { sql: string; params: Array<string | number> } | null {
  const host = findHost(id);
  if (!host) return null;
  const reg = registry();

  const outingId = reg.outingOf.get(id);
  if (outingId !== undefined) {
    // Two ways in, and the second is the one that is easy to leave out. A venue's programme
    // comes off its own calendar, AND the town sometimes republishes a few of its events
    // stating the venue as the organiser. Both are the museum's.
    return {
      sql: `((e.source_kind IN (${marks(reg.venueKinds)}) AND e.outing_id = ?)
              OR (e.source_kind IN (${marks(reg.municipalKinds)}) AND trim(e.organizer) = ?))`,
      params: [...reg.venueKinds, outingId, ...reg.municipalKinds, host.name],
    };
  }

  // The same exclusion from the other side: a row the town published but the museum signed
  // belongs to the museum and must not also be counted here. Written as a whole clause that
  // disappears when there are no venues at all, because `NOT IN (NULL)` is NULL rather than
  // true and would quietly empty every Gemeinde in the list.
  const claimed = venueNames();
  const notClaimed = claimed.length === 0
    ? ""
    : ` AND (e.organizer IS NULL OR trim(e.organizer) NOT IN (${marks(claimed)}))`;

  return {
    // Scoped by source kind as well as by name, so the museum's own events do not get filed
    // under the town they stand in: they are Beuren's postcode, not Beuren's programme.
    sql: `(e.source_kind IN (${marks(reg.municipalKinds)}) AND e.municipality = ?${notClaimed})`,
    params: [...reg.municipalKinds, host.name, ...claimed],
  };
}

/** `?, ?, ?`, and `NULL` for an empty registry — `IN ()` is a syntax error, not an empty set. */
const marks = (values: readonly string[]): string =>
  values.length === 0 ? "NULL" : values.map(() => "?").join(", ");

/**
 * The `CASE` a counting query groups organisers by.
 *
 * `event.organizer` holds 365 distinct strings and grouping on it raw would make 365 groups
 * out of a query that wants a handful. This keeps only the strings a venue registry claims
 * verbatim and nulls the rest, so the grouping stays small and `hostIdOf` still sees the one
 * value that can change its answer. `e` is the alias the events query uses.
 */
export function claimedOrganizerSql(): { sql: string; params: string[] } {
  const claimed = venueNames();
  if (claimed.length === 0) return { sql: "NULL", params: [] };
  return {
    sql: `CASE WHEN trim(e.organizer) IN (${marks(claimed)}) THEN trim(e.organizer) END`,
    params: [...claimed],
  };
}

/**
 * `1 Termin`, `7 Termine`, `zurzeit nichts`.
 *
 * Zero is a real answer and says so in words rather than as a `0`: an organiser with nothing
 * on in the next four weeks is still an organiser, still listed, and the line should read as
 * a statement about the calendar rather than as a missing number.
 */
export function countLabel(n: number): string {
  if (n <= 0) return "zurzeit nichts";
  return n === 1 ? "1 Termin" : `${n} Termine`;
}
