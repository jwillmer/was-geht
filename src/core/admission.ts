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

/**
 * The evidence for `outing o` as one JSON object: its anchors with their tags, and what stands
 * beside it, of the kinds with a till and of restaurants.
 */
export const ADMISSION_EVIDENCE_SQL = `(SELECT json_object(
    'anchors', json_group_array(json_object('kind', p.kind, 'tags', p.tags))
                 FILTER (WHERE op.role = 'anchor'),
    'beside',  json_group_array(p.kind) FILTER (WHERE op.role <> 'anchor'))
   FROM outing_poi op JOIN poi p ON p.id = op.poi_id
  WHERE op.outing_id = o.id
    AND (op.role = 'anchor'
      OR (op.distance_m <= ${BESIDE_M} AND p.kind IN (${[...TILL_KINDS, "restaurant"].map((k) => `'${k}'`).join(", ")}))))`;

type Anchor = { kind: string | null; tags: Record<string, unknown> };

function parseEvidence(raw: string | null): { anchors: Anchor[]; beside: string[] } {
  if (raw === null) return { anchors: [], beside: [] };
  const { anchors, beside } = JSON.parse(raw) as {
    anchors: Array<{ kind: string | null; tags: string }>;
    beside: string[];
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
  };
}

/** `5 €`, `4.50 EUR/person`, `€ 70`: an amount somebody wrote down. */
const AMOUNT = /(\d+(?:[.,]\d{1,2})?)(?:[.,]-)?\s*(?:€|eur\b|euro\b)|(?:€|eur\b|euro\b)\s*(\d+(?:[.,]\d{1,2})?)/i;
const SAYS_FREE = /kostenlos|kostenfrei|eintritt frei|freier eintritt|kein eintritt|gratis|umsonst/i;
/** "Kostenlos für Kinder", "Parken kostenlos", "nicht umsonst": free for somebody or something else. */
const FREE_BUT = /\b(?:nicht|nur|für|bis|unter|ab|kinder|mitglieder|park\p{L}*)\b/iu;
const SAYS_PAID = /kostenpflichtig|gebührenpflichtig|eintrittsgebühr|\bkostet\b/i;

/** What somebody recorded about the price, or null when nothing was. */
function recorded(p: AdmissionInput, anchors: Anchor[]): Admission | null {
  if (p.cost_adult_cents !== null) return p.cost_adult_cents > 0 ? "price" : "free";
  if (p.cost_child_cents !== null) return p.cost_child_cents > 0 ? "price" : "unknown";
  const note = p.cost_note?.trim() ?? "";
  if (note !== "") {
    const amount = AMOUNT.exec(note);
    if (amount) return Number((amount[1] ?? amount[2])!.replace(",", ".")) > 0 ? "price" : "free";
    if (SAYS_PAID.test(note)) return "price";
    // Anything else ("Spende") is neither a price nor free, and must not be read as either.
    return SAYS_FREE.test(note) && !FREE_BUT.test(note) ? "free" : "unknown";
  }
  const fees = anchors.map((a) => a.tags["fee"]);
  if (fees.includes("yes")) return "price";
  return fees.includes("no") ? "free" : null;
}

/** Names, normalised (`ö` is `oe`), of places that usually have a till whatever OSM calls them. */
const TILL_NAME = new RegExp(
  "[a-z]bad\\b|baeder\\b|\\btherme|therme\\b|thermen\\b|schwimmhalle|museum|\\bzoo\\b|tierpark|tiergarten|wildpark|" +
  "freizeitpark|maerchenpark|erlebnispark|rodelbahn|minigolf|kletterwald|kletterpark|klettergarten|" +
  "schauhoehle|schaubergwerk|tropfsteinhoehle|baumwipfelpfad|fernsehturm|planetarium|aquarium",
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
  const always = typeof hours === "string" && ALWAYS_OPEN.test(hours);
  if (tags["access"] === "customers" || tags["access"] === "private" || tags["tourism"] === "museum") return false;
  switch (kind) {
    // A deer pen in the woods, by its name; a camel farm or a petting zoo is no such thing.
    case "zoo":
    case "wildlife":
      return PEN_NAME.test(name);
    // Many towers take a coin at the top, so one counts only when it is never locked.
    case "obs_tower":
    case "hist_tower":
      return always;
    // A ruin with an inn in it is looked after, and may well have a gate.
    case "castle":
      return hours === undefined && !beside.includes("restaurant") && !MANAGED.test(summary) &&
        (/^(?:burg)?ruine\b/.test(name) || (REMAINS.test(summary) && !/schloss\b/.test(name)));
    case "ruin":
    case "archaeology":
      return (hours === undefined || always) && !MANAGED.test(summary);
    case "lake":
      return !BATHING.test(summary);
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
  const { anchors, beside } = parseEvidence(p.admission_evidence);
  const known = recorded(p, anchors);
  if (known !== null) return known;

  const name = normalizeName(p.name);
  const all: Anchor[] = anchors.length > 0 ? anchors : [{ kind: null, tags: {} }];
  const tillName = TILL_NAME.test(name);
  if (all.every((a) => openGround(a, p, name, beside))) {
    // The kind says open and the name or the neighbours say till: we cannot tell.
    return tillName || beside.some((k) => tillKinds.has(k)) ? "unknown" : "open_ground";
  }
  return tillName || all.some((a) => usuallyCharged(a, p)) ? "usually_charged" : "unknown";
}
