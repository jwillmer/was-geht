import { normalizeName } from "../lib/geo.ts";

/**
 * What we can honestly say about admission to a place: one rule for the card, the detail sheet,
 * the "Nur kostenlos" filter, the open data and the MCP tools.
 *
 *   free             recorded as free: 0, a note that says so, or `fee=no` on its OSM element
 *   price            recorded that it costs something, with or without the amount
 *   open_ground      nothing recorded, and it is a kind of place nobody can put a till in front
 *                    of: playground, trail, reserve, waterfall, barbecue place, ruin
 *   usually_charged  nothing recorded, and this kind of place often has a till: baths, museums,
 *                    zoos, show caves, minigolf, climbing parks
 *   unknown          nothing recorded and we cannot tell which of the two it is
 *
 * Only `free` and `price` say something about THIS place. The other three say what kind of place
 * it is, and none of them may be worded as "kostenlos" (ADR 0002). "Nur kostenlos" shows `free`
 * and `open_ground`.
 *
 * WHEN IN DOUBT, `unknown`. A forest playground missing from that filter costs a family nothing; a
 * show cave in it costs them forty minutes and a till. So `open_ground` needs positive evidence
 * AND no sign of the opposite, while `usually_charged` needs one sign.
 */
export const ADMISSIONS = ["free", "price", "open_ground", "usually_charged", "unknown"] as const;
export type Admission = (typeof ADMISSIONS)[number];

/** What the rule reads. The corpus holds one anchor per place; the rule does not rely on it. */
export type AdmissionInput = {
  name: string;
  summary: string | null;
  cost_adult_cents: number | null;
  cost_child_cents: number | null;
  cost_note: string | null;
  /** The JSON `ADMISSION_EVIDENCE_SQL` builds. */
  admission_evidence: string | null;
};

/** A place this close to one with a till is as good as inside it: goats in an open-air museum. */
const BESIDE_M = 150;

/** Kinds (`pipeline/taxonomy.ts`) that usually have a till. */
const TILL_KINDS = [
  "water_park", "minigolf", "climb_park", "museum", "theme_park", "trampoline", "toboggan", "zoo",
  "aquarium", "planetarium",
] as const;
const tillKinds: ReadonlySet<string> = new Set(TILL_KINDS);

/** Kinds that are open ground unless something about the place says otherwise. */
const OPEN_KINDS: ReadonlySet<string> = new Set([
  "playground", "nature_res", "waterfall", "lake", "bbq", "picnic", "firepit", "shelter", "kneipp",
  "viewpoint", "spring", "peak", "rock", "stone", "ruin", "archaeology",
]);

/** An inn or a walkers' hut inside a castle means that somebody runs the place. */
const INN_KINDS = ["restaurant", "hut"] as const;
const BESIDE_KINDS = [...TILL_KINDS, ...INN_KINDS].map((k) => `'${k}'`).join(", ");

/**
 * The evidence for `outing o` as one JSON object: its anchors with their tags; the kinds beside it
 * that tell of a till or of somebody running the place; and the neighbours whose OSM element says
 * `fee`. A place anchored on Wikidata has its own OSM element among those, under the same name. The
 * fee of a toilet or a tap is about the toilet or the tap.
 */
export const ADMISSION_EVIDENCE_SQL = `(SELECT json_object(
    'anchors', json_group_array(json_object('kind', p.kind, 'tags', p.tags))
                 FILTER (WHERE op.role = 'anchor'),
    'beside',  json_group_array(p.kind) FILTER (WHERE op.role <> 'anchor' AND p.kind IN (${BESIDE_KINDS})),
    'fees',    json_group_array(json_object('name', p.name, 'fee', p.tags ->> '$.fee'))
                 FILTER (WHERE op.role <> 'anchor' AND p.tags ->> '$.fee' IS NOT NULL
                           AND p.kind NOT IN ('toilets', 'water_point', 'parking')))
   FROM outing_poi op JOIN poi p ON p.id = op.poi_id
  WHERE op.outing_id = o.id
    AND (op.role = 'anchor'
      OR (op.distance_m <= ${BESIDE_M} AND (p.kind IN (${BESIDE_KINDS}) OR p.tags ->> '$.fee' IS NOT NULL))))`;

type Anchor = { kind: string | null; tags: Record<string, unknown> };
type Fee = { name: string | null; fee: string };
type Evidence = { anchors: Anchor[]; beside: string[]; fees: Fee[] };

function parseEvidence(raw: string | null): Evidence {
  if (raw === null) return { anchors: [], beside: [], fees: [] };
  const { anchors, beside, fees } = JSON.parse(raw) as {
    anchors: Array<{ kind: string | null; tags: string }>;
    beside: string[];
    fees: Fee[];
  };
  return {
    anchors: anchors.map((a) => {
      try {
        return { kind: a.kind, tags: JSON.parse(a.tags) as Record<string, unknown> };
      } catch {
        // Unreadable tags are no evidence; the kind still is.
        return { kind: a.kind, tags: {} };
      }
    }),
    beside,
    fees,
  };
}

/** A name without the town we add to tell namesakes apart: `Freibad (Tübingen)`. */
const bareName = (name: string): string => normalizeName(name.replace(/\s*\([^)]*\)\s*$/, ""));

/** `5 €`, `4.50 EUR/person`, `€ 70`: the amounts somebody wrote down. */
const AMOUNTS = /(\d+(?:[.,]\d{1,2})?)(?:[.,]-)?\s*(?:€|eur\b|euro\b)|(?:€|eur\b|euro\b)\s*(\d+(?:[.,]\d{1,2})?)/gi;
/**
 * The whole note says free and nothing else. "Kostenlos für Kinder", "mit AlbCard kostenlos" and
 * "donnerstags Eintritt frei" are free for somebody else or on some other day, and no list of such
 * conditions is ever complete.
 */
const SAYS_FREE = /^(?:(?:der )?eintritt (?:ist )?)?(?:kostenlos|kostenfrei|frei|gratis|umsonst|0)$|^freier eintritt$|^kein eintritt$/;
const SAYS_PAID = /kostenpflichtig|gebührenpflichtig|eintrittsgebühr|\bkostet\b/i;

/** What somebody recorded about the price, or null when nothing was. */
function recorded(p: AdmissionInput, { anchors, fees }: Evidence): Admission | null {
  if (p.cost_adult_cents !== null) return p.cost_adult_cents > 0 ? "price" : "free";
  if ((p.cost_child_cents ?? 0) > 0) return "price";
  const note = p.cost_note?.trim() ?? "";
  if (note !== "") {
    const amounts = [...note.matchAll(AMOUNTS)].map((m) => Number((m[1] ?? m[2])!.replace(",", ".")));
    if (amounts.some((a) => a > 0) || SAYS_PAID.test(note)) return "price";
    // Anything else ("Spende") is neither a price nor free, and must not be read as either.
    return SAYS_FREE.test(normalizeName(note.replace(AMOUNTS, "0"))) ? "free" : "unknown";
  }
  const own = fees.filter((f) => f.name !== null && bareName(f.name) === bareName(p.name)).map((f) => f.fee);
  const said = [...anchors.map((a) => a.tags["fee"]), ...own];
  if (said.includes("yes")) return "price";
  if (said.includes("no")) return "free";
  // Children get in free, and nobody wrote what a grown-up pays.
  return p.cost_child_cents === 0 || said.some((fee) => fee !== undefined) ? "unknown" : null;
}

/** Names, normalised (`ö` is `oe`), of places that usually have a till whatever OSM calls them. */
const TILL_NAME = new RegExp(
  "[a-z]bad\\b|baeder\\b|\\btherme|therme\\b|thermen\\b|schwimmhalle|museum|\\bzoo\\b|tierpark|tiergarten|wildpark|" +
  "freizeitpark|maerchenpark|erlebnispark|rodelbahn|minigolf|kletterwald|kletterpark|klettergarten|" +
  "indoor|spielhalle|hallenspielplatz|schauhoehle|schaubergwerk|tropfsteinhoehle|baumwipfelpfad|fernsehturm|planetarium|aquarium",
);

/** Names of open ground, for a place whose kind is only "it has an interesting name". */
const OPEN_NAME =
  /pfad\b|weg\b|steig\b|spielplatz|spielplaetze|grillplatz|grillstelle|grillhuette|kneipp|gehege|aussichtspunkt|wasserfall/;
const PEN_NAME = /gehege\b/;

/** A castle of which only remains are left. `abgegangen` is how the registers put it. */
const REMAINS = /(?<!\p{L})(?:abgegangen|burgstall|(?:burg)?ruine|ringwall|wallanlage|(?:mauer|wall|graben)reste|(?:über)?reste?(?!\p{L}))/iu;
/** ... unless somebody runs the place today. */
const MANAGED = /museum|führung|besichtig|eintritt|gaststätte|restaurant|gastronomie|hotel|besucher|veranstaltung|bewohnt|jugendherberge|wanderheim|staatliche schlösser/i;

/** A bathing lake may have a till in summer; the others are just lakes. */
const BATHING = /badesee|strandbad|freibad/i;
/** What a source writes about a cave with a guide and a ticket desk, not about a hole in a rock. */
const SHOW_CAVE = /schauhöhle|tropfsteinhöhle|für besucher/i;
/** Wikidata's class for show caves. */
const SHOW_CAVE_CLASS = "Q1435994";

const ALWAYS_OPEN = /^\s*24\/7\s*$/;

/** Kinds that say nothing by themselves: here, and only here, the name decides. */
const NAME_DECIDES: ReadonlySet<string | null> = new Set([null, "named_feature", "parking"]);

/** Nobody can charge for this one, as far as its kind, its tags and our sentence about it tell. */
function openGround(a: Anchor, p: AdmissionInput, name: string, beside: string[]): boolean {
  const { kind, tags } = a;
  const summary = p.summary ?? "";
  const hours = tags["opening_hours"];
  // A ruin with an inn in it is looked after, and may well have a gate.
  const run = INN_KINDS.some((k) => beside.includes(k));
  const always = typeof hours === "string" && ALWAYS_OPEN.test(hours);
  if (tags["indoor"] === "yes" || tags["access"] === "customers" || tags["access"] === "private" || tags["tourism"] === "museum") return false;
  switch (kind) {
    // A deer pen in the woods, by its name; a camel farm or a petting zoo is no such thing.
    case "zoo":
    case "wildlife":
      return PEN_NAME.test(name);
    // Many towers take a coin at the top, so one counts only when it is never locked.
    case "obs_tower":
    case "hist_tower":
      return always;
    case "castle":
      return hours === undefined && !run && !MANAGED.test(summary) &&
        (/^(?:burg)?ruine\b/.test(name) || (REMAINS.test(summary) && !/schloss\b/.test(name)));
    case "ruin":
      return (hours === undefined || always) && !run && !MANAGED.test(summary);
    case "archaeology":
      return (hours === undefined || always) && !MANAGED.test(summary);
    case "lake":
      return !BATHING.test(summary) && !BATHING.test(name);
    default:
      return kind !== null && OPEN_KINDS.has(kind) || NAME_DECIDES.has(kind) && OPEN_NAME.test(name);
  }
}

/** A till is usual here: by its kind, or by a source describing a show cave. */
function usuallyCharged(a: Anchor, p: AdmissionInput): boolean {
  if (a.kind === "cave") return a.tags["wikidata_class"] === SHOW_CAVE_CLASS || SHOW_CAVE.test(p.summary ?? "");
  return tillKinds.has(a.kind ?? "");
}

export function admissionOf(p: AdmissionInput): Admission {
  const evidence = parseEvidence(p.admission_evidence);
  const { anchors, beside, fees } = evidence;
  const known = recorded(p, evidence);
  if (known !== null) return known;

  const name = normalizeName(p.name);
  const all: Anchor[] = anchors.length > 0 ? anchors : [{ kind: null, tags: {} }];
  const tillName = TILL_NAME.test(name);
  if (all.every((a) => openGround(a, p, name, beside))) {
    // The kind says open and the name or the neighbours say till: we cannot tell.
    return tillName || beside.some((k) => tillKinds.has(k)) || fees.some((f) => f.fee === "yes") ? "unknown" : "open_ground";
  }
  return tillName || all.some((a) => usuallyCharged(a, p)) ? "usually_charged" : "unknown";
}
