import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { normalizeName } from "../../lib/geo.ts";
import { discard } from "../exclusions.ts";
import { INDOOR_KINDS, OPEN_AIR_KINDS, OPEN_AIR_NAME_RE, type OsmTags } from "../taxonomy.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Derive family-facing facts from OSM tags we already harvested.
 *
 * No network, no model, no tokens: every value below is a tag that came down with the
 * original harvest and has been sitting unread in `poi.tags`. This is tier 0 work in the
 * strictest sense, and it is the cheapest coverage in the project.
 *
 * Two derivations are worth defending, because both look like inference and are not:
 *
 *  - `wheelchair` -> `stroller_ok`. A route someone has certified as wheelchair-passable is
 *    passable with a pushchair, and one certified as *not* is not. `limited` stays NULL,
 *    because limited-for-a-wheelchair genuinely does not settle the pushchair question.
 *    This matters more than its size suggests: the youngest child is one.
 *  - `access` in (private, no, residents), UNCONTRADICTED by `foot` -> a `no_public_access`
 *    exclusion. This is the mapper stating the place cannot be entered. Acting on it is not
 *    a guess, and it is the difference between a wasted Saturday and never seeing the place
 *    in the deck. Both halves of that sentence are load-bearing: see `noPublicAccess` for
 *    why `permit` is not on the list and why `foot=yes` overrules the rest.
 *
 * Everything else is a straight copy. Where OSM says nothing the fact stays NULL and the app
 * asks the family instead — which is what ADR 0002 requires and what "Offene Fragen" exists
 * to collect.
 */

/**
 * The access values that mean you cannot go, and the tag that overrules them.
 *
 * `permit` is NOT here, and its removal is the correction. "Reserve it with the Gemeinde
 * first" is a fact about how you visit, not a reason to hide the place: it retired seven
 * outings, among them `Grillplatz Conweiler am Panoramaweg`, `Grillplatz Miss` and
 * `Grillplatz der Deifelzunft` — three municipal grill sites carrying
 * `reservation=required` and an `operator` that is the council, which is exactly what a
 * family drives to on a Saturday.
 *
 * `foot` is the overrule, and it is the same shape as the `/^wald/` mistake this file
 * already records: a rule reading one tag while the object carries the tag that contradicts
 * it. On a `highway=path`, `access=no` means "not a public right of way for VEHICLES", and
 * the mapper says so in the very same dictionary by adding `foot=yes` or `foot=designated`.
 * Three outings went that way, `Barfußpark Hallwangen` among them — a barefoot park with a
 * Kletterwald, a trampoline park, a water playground, four more playgrounds and a picnic
 * shelter, retired because three of its `leisure=barefoot` path segments are closed to cars.
 *
 * Only `yes` and `designated` count, because only those two occur locally and only those
 * two are the mapper stating outright that walking is allowed. An access value with no
 * `foot` tag at all is still refused: the sealed caves, the mine adits and the private
 * Burgen all belong out, and silence is not a contradiction.
 */
const NO_ACCESS = new Set(["private", "no", "residents"]);
const FOOT_PERMITTED = new Set(["yes", "designated"]);

/**
 * Does OSM say a family cannot walk in here? Returns the access value that says so, or null.
 *
 * Exported because `facts:repair` has to apply exactly this predicate to undo the retirements
 * the older, looser version made. A repair that reimplemented the rule would drift from it
 * the first time either was touched, and the drift would be invisible.
 */
export function noPublicAccess(tags: OsmTags): string | null {
  const access = tags["access"] ?? "";
  if (!NO_ACCESS.has(access)) return null;
  if (FOOT_PERMITTED.has(tags["foot"] ?? "")) return null;
  return access;
}

/**
 * Compound heads that make a leading "Wald-" descriptive rather than a proper name.
 *
 * Every one of these is a thing you visit, not a place you live: a forest playground, a
 * forest nature trail, a forest open-air pool. "See", "burg", "hausen", "heim" and the rest
 * of the toponym formers are absent on purpose — that is the whole discrimination.
 */
const WALD_DESCRIPTIVE_HEAD =
  /(spielplatz|spielpfad|spielpark|lehrpfad|erlebnis|naturpfad|themenweg|abenteuer|barfuss|klettergarten|seilgarten|kindergarten|klassenzimmer|murmelbahn|wichtel|wiese|sportplatz|sportpfad|freibad|schwimmbad|schenke|huette|moor)/;

/**
 * Does this name assert that the place is in a forest?
 *
 * Two conditions, and both are needed: the name must OPEN with "Wald-" (so
 * "Schwarzwaldhotel" is out, an infix says nothing) and it must be a compound whose head
 * names a facility (so "Waldsee" and "Waldenburg" are out, those are just what the place is
 * called). The head is looked for anywhere in the normalised name so that
 * "Waldgeschichtlicher Lehrpfad" and "Waldhöhenfreibad" are both caught.
 */
export function nameAssertsForest(name: string): boolean {
  const n = name
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss");
  return /^wald/.test(n) && WALD_DESCRIPTIVE_HEAD.test(n);
}

/** Cents, from the free-text `charge` tag. Only unambiguous forms; anything else is a note. */
export function parseCharge(charge: string): { cents: number | null; note: string } {
  const m = charge.match(/(\d+(?:[.,]\d{1,2})?)\s*(?:EUR|€)/i);
  if (!m) return { cents: null, note: charge };
  const cents = Math.round(Number(m[1]!.replace(",", ".")) * 100);
  return { cents, note: charge };
}

export type FactsStats = {
  considered: number;
  updated: number;
  openingHours: number;
  cost: number;
  toilets: number;
  stroller: number;
  picnic: number;
  bbq: number;
  shade: number;
  indoor: number;
  descriptions: number;
  noAccessDiscarded: number;
};

type MemberRow = { outing_id: number; role: string; kind: string | null; tags: string };

export function deriveFacts(db: Db, opts: { discardPrivate?: boolean } = {}): FactsStats {
  const stats: FactsStats = {
    considered: 0,
    updated: 0,
    openingHours: 0,
    cost: 0,
    toilets: 0,
    stroller: 0,
    picnic: 0,
    bbq: 0,
    shade: 0,
    indoor: 0,
    descriptions: 0,
    noAccessDiscarded: 0,
  };
  const runId = startRun(db, "facts");

  try {
    const members = db
      .prepare(
        `SELECT op.outing_id, op.role, p.kind, p.tags
           FROM outing_poi op JOIN poi p ON p.id = op.poi_id
          WHERE p.tags IS NOT NULL AND p.tags != '{}'
          ORDER BY op.outing_id, CASE op.role WHEN 'anchor' THEN 0 ELSE 1 END`,
      )
      .all() as MemberRow[];

    const byOuting = new Map<
      number,
      Array<{ role: string; kind: string; tags: Record<string, string> }>
    >();
    for (const m of members) {
      let tags: Record<string, string>;
      try {
        tags = JSON.parse(m.tags) as Record<string, string>;
      } catch {
        continue;
      }
      const list = byOuting.get(m.outing_id) ?? [];
      list.push({ role: m.role, kind: m.kind ?? "", tags });
      byOuting.set(m.outing_id, list);
    }

    // Which fields on which outings were answered by a human. Those are never overwritten.
    const layerRows = db
      .prepare("SELECT id, field_layers, summary, lat, lon, name, status FROM outing")
      .all() as Array<{
      id: number;
      field_layers: string;
      summary: string | null;
      lat: number;
      lon: number;
      name: string;
      status: string;
    }>;
    const outingById = new Map(layerRows.map((r) => [r.id, r]));
    const humanFields = new Map<number, Set<string>>();
    const hasSummary = new Set<number>();
    for (const r of layerRows) {
      if (r.summary) hasSummary.add(r.id);
      try {
        const layers = JSON.parse(r.field_layers) as Record<string, string>;
        const human = new Set(
          Object.entries(layers)
            .filter(([, v]) => v === "human")
            .map(([k]) => k),
        );
        if (human.size > 0) humanFields.set(r.id, human);
      } catch {
        // Unparseable layers are treated as "nothing is human", which is the safe direction:
        // we may re-derive a value, but we never silently drop one.
      }
    }

    tx(db, () => {
      for (const [outingId, list] of byOuting) {
        stats.considered++;
        const human = humanFields.get(outingId) ?? new Set<string>();
        const anchorMember = list.find((m) => m.role === "anchor");
        const anchor = anchorMember?.tags ?? {};

        const facts: Record<string, string | number> = {};
        const set = (field: string, value: string | number | null): boolean => {
          if (value === null || human.has(field)) return false;
          facts[field] = value;
          return true;
        };

        // --- opening hours: anchor only. A cafe's hours are not the ruin's hours. ---
        if (anchor["opening_hours"] && set("opening_hours", anchor["opening_hours"])) {
          stats.openingHours++;
        }

        // --- cost ---
        const fee = anchor["fee"];
        const charge = anchor["charge"] ?? anchor["fee:charge"];
        if (fee === "no") {
          set("cost_child_cents", 0);
          if (set("cost_adult_cents", 0)) stats.cost++;
        } else if (charge) {
          const { cents, note } = parseCharge(charge);
          set("cost_adult_cents", cents);
          if (set("cost_note", note)) stats.cost++;
        } else if (fee === "donation") {
          if (set("cost_note", "Spende")) stats.cost++;
        } else if (fee === "yes") {
          if (set("cost_note", "kostenpflichtig, Betrag unbekannt")) stats.cost++;
        }

        // --- toilets: any member counts. A toilet fifty metres away is a toilet. ---
        const toilets = list.some(
          (m) => m.tags["toilets"] === "yes" || m.tags["amenity"] === "toilets",
        );
        if (toilets && set("toilets", 1)) stats.toilets++;

        // --- pushchair, via wheelchair certification on the anchor ---
        const wheelchair = anchor["wheelchair"];
        if (wheelchair === "yes" || wheelchair === "designated") {
          if (set("stroller_ok", 1)) stats.stroller++;
        } else if (wheelchair === "no") {
          set("carrier_needed", 1);
          if (set("stroller_ok", 0)) stats.stroller++;
        }

        // --- food on site ---
        // `pub` and the two hut tags are here for the same reason they are in the nearby
        // harvest: on a hill, the thing that feeds you is a Wanderheim tagged
        // `tourism=alpine_hut`, not a restaurant. A `wilderness_hut` is usually unstaffed
        // and does not feed anyone, so it is deliberately absent.
        const food =
          list.some((m) =>
            ["restaurant", "cafe", "biergarten", "fast_food", "pub"].includes(
              m.tags["amenity"] ?? "",
            ),
          ) || list.some((m) => m.tags["tourism"] === "alpine_hut");
        if (food) set("food_onsite", 1);

        // --- picnic and fire: the same walk-up evidence the toilets rule uses ---
        //
        // These two columns have existed since the first migration and nothing has ever
        // written them, while `nearby` has been attaching picnic sites, barbecues and
        // firepits to outings all along. So this is not new data — it is a join that was
        // never made, and it is the cheapest coverage left in the project.
        //
        // A tagged picnic site or bench-and-table within walking distance is the mapper
        // asserting you can sit down and eat, which is exactly what `picnic_ok` claims.
        // Nothing is inferred from its absence: no picnic site means NULL, not 0, because
        // "nobody has mapped one" and "there is nowhere to sit" are different facts
        // (ADR 0002).
        const picnic = list.some(
          (m) => m.tags["tourism"] === "picnic_site" || m.tags["leisure"] === "picnic_table",
        );
        if (picnic && set("picnic_ok", 1)) stats.picnic++;

        // A firepit or a public barbecue is a stronger claim than picnic: it says open fire
        // is permitted here, which is never true by default in a German forest. Both tags
        // assert it outright, so both count, and nothing else does.
        const bbq = list.some(
          (m) =>
            m.tags["amenity"] === "bbq" ||
            m.tags["leisure"] === "firepit" ||
            m.tags["leisure"] === "fireplace",
        );
        if (bbq) {
          // Somewhere you may light a fire is somewhere you may eat, and the fireplaces in
          // this region come with tables. Grilling implies picnicking; the reverse does not.
          if (!picnic && set("picnic_ok", 1)) stats.picnic++;
          if (set("bbq_ok", 1)) stats.bbq++;
        }

        // --- shade: two tiers of evidence, and never an assumption ---
        //
        // Read as "how well is this backed", not "how shady": 2 = a source says so, 1 = the
        // name says so. `shade > 0` is the only comparison callers should make.
        //
        // Tier 2 is a member tagged `natural=wood` or `landuse=forest` — a mapper stating
        // this place is in trees.
        //
        // Tier 1 is the name, and it needs more care than it first appears. "Wald-" at the
        // front of a German name is doing one of two completely different jobs. In
        // "Waldspielplatz" it is DESCRIPTIVE — a playground that is in a forest — and
        // asserts shade the same way "Wasserspielplatz" asserts water for `payoffFromName`.
        // In "Waldsee", "Waldenburg" or "Waldshut" it is part of a PROPER NAME, and asserts
        // nothing at all: a lake called Waldsee need not have a single tree on its bank.
        //
        // Anchoring the match to the start of the name does not separate these, which is
        // worth stating plainly because it is the mistake this rule shipped with: "Waldshut"
        // and "Waldsee" are prefixes too. What separates them is the HEAD of the compound —
        // what the place actually is — so tier 1 requires a head from the closed list below.
        //
        // The list fails closed. An unfamiliar Wald- compound gets no shade rather than a
        // guessed one, and on the live data that costs about thirty outings to keep five
        // wrong ones out. Under ADR 0002 that is the correct direction to be wrong in: on a
        // 35-degree day, a place wrongly offered as shade is a worse outcome than a shaded
        // place we failed to offer.
        //
        // What is deliberately NOT here: guessing from a rural coordinate, from kind=cave,
        // or from the absence of buildings. Coverage from this rule is thin because the
        // forest polygons that would settle it properly are not harvested; that is an honest
        // gap, not something to paper over.
        const woodTagged = list.some(
          (m) => m.tags["natural"] === "wood" || m.tags["landuse"] === "forest",
        );
        const o0 = outingById.get(outingId);
        const woodNamed = nameAssertsForest(o0?.name ?? "");
        if (woodTagged) {
          if (set("shade", 2)) stats.shade++;
        } else if (woodNamed) {
          if (set("shade", 1)) stats.shade++;
        }

        // --- indoor: the one fact that makes a place better in the rain ---
        //
        // Read the ladder top-down; the first rung that answers wins, and if none does the
        // value stays NULL. That ordering is the whole rule: `museum=open_air` has to beat
        // "a museum is a building", or the seven Freilichtmuseen in range — the museums most
        // worth taking a three-year-old to — would be filed as the wet-weather option.
        //
        // Rung three is our own `kind`, which is a source assertion rather than an inference:
        // a selector only ever writes `museum` because `tourism=museum` matched, and a
        // museum is a building unless something above says otherwise. This is the same move
        // `KIND_PAYOFF` makes at clustering, and it is what gives the column any coverage at
        // all — `indoor` is tagged on none of the 900 museums here, and `hands_on` on none
        // either, so waiting for the purpose-built tags would mean waiting forever.
        //
        // Rung four is a short closed list of kinds that cannot be under a roof. Everything
        // outside both lists stays NULL rather than being assumed outdoors, because "the
        // corpus is mostly outdoors" is a fact about the corpus, not about this place.
        const indoorTag = anchor["indoor"];
        const anchorKind = anchorMember?.kind ?? "";
        const museumSubtype = `${anchor["museum"] ?? ""};${anchor["museum:type"] ?? ""}`;
        const openAirNamed = OPEN_AIR_NAME_RE.test(normalizeName(o0?.name ?? ""));

        let indoor: number | null = null;
        if (indoorTag === "yes") indoor = 1;
        else if (indoorTag === "no") indoor = 0;
        else if (museumSubtype.includes("open_air") || openAirNamed) indoor = 0;
        else if (INDOOR_KINDS.has(anchorKind)) indoor = 1;
        else if (OPEN_AIR_KINDS.has(anchorKind)) indoor = 0;
        if (indoor !== null && set("indoor", indoor)) stats.indoor++;

        if (Object.keys(facts).length > 0) {
          upsertFacts(db, outingId, facts);
          stats.updated++;
        }

        // --- an OSM description is a source, so it may seed a summary we do not have ---
        const description = anchor["description:de"] ?? anchor["description"];
        if (description && !hasSummary.has(outingId) && !human.has("summary")) {
          const text = description.trim();
          if (text.length >= 40) {
            db.prepare(
              `UPDATE outing
                  SET summary = ?,
                      field_layers = json_set(field_layers, '$.summary', 'harvested'),
                      updated_at = ?
                WHERE id = ?`,
            ).run(text, nowIso(), outingId);
            stats.descriptions++;
          }
        }

        // --- and finally: places that cannot be entered ---
        const o = outingById.get(outingId);
        const refused = noPublicAccess(anchor);
        if (opts.discardPrivate !== false && o && o.status !== "rejected" && refused) {
          discard(
            db,
            {
              lat: o.lat,
              lon: o.lon,
              name: o.name,
              ...(anchor["_osm_id"] ? { osmId: anchor["_osm_id"] } : {}),
            },
            "no_public_access",
            { note: `OSM access=${refused}`, decidedBy: "pipeline" },
          );
          db.prepare("UPDATE outing SET status = 'rejected', updated_at = ? WHERE id = ?").run(
            nowIso(),
            outingId,
          );
          stats.noAccessDiscarded++;
        }
      }
    });

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

function upsertFacts(db: Db, outingId: number, facts: Record<string, string | number>): void {
  const cols = Object.keys(facts);
  const assignments = cols.map((c) => `${c} = excluded.${c}`).join(", ");
  db.prepare(
    `INSERT INTO outing_facts (outing_id, ${cols.join(", ")})
     VALUES (?, ${cols.map(() => "?").join(", ")})
     ON CONFLICT(outing_id) DO UPDATE SET ${assignments}`,
  ).run(outingId, ...cols.map((c) => facts[c]!));
}
