import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { geohash, geohashNameKey, haversineM, normalizeName, slugify } from "../../lib/geo.ts";
import {
  ALL_SELECTORS,
  isVanished,
  NAME_CREDENTIALLED_KINDS,
  notADestination,
  payoffFromName,
  payoffFromTags,
  saysShutIndefinitely,
  type OsmTags,
} from "../taxonomy.ts";
import { isExcluded } from "../exclusions.ts";
import { nameProvenance, qualifiedOutingName } from "./names-qualify.ts";
import {
  commonsTitle,
  holdsCommonsFile,
  isWikimediaHosted,
  titleMentionsPlace,
} from "./photos.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * How close two anchors have to be to count as one outing.
 *
 * ~800 m straight line stands in for "about a kilometre of walking from one car park",
 * which is the real question: can a family do both without moving the car? It is also
 * what merges the OSM node and the Wikidata item for the same castle without any
 * name matching at all.
 */
const CLUSTER_RADIUS_M = 800;

/**
 * Payoff implied by our own kind taxonomy — evidence from the tag, not a guess.
 *
 * Built from ALL_SELECTORS rather than from ANCHORS, and that is a defect being fixed rather
 * than a widening. `SUPPORTING` in `taxonomy.ts` already states that `leisure=playground`
 * means `rutschen` and `amenity=bbq` means `feuer`; reading only the anchor half of the same
 * table silently discarded those assertions for every supporting POI that had been PROMOTED
 * to an anchor — which `playgroundIsAnchor` and the name sweep do by the hundred (424
 * playground and 145 bbq anchors on 2026-09-01, against 403 harvested as supporting).
 *
 * A playground therefore had a payoff only where its NAME happened to carry one, so the same
 * kind resolved both ways for no reason a reader could see: `Waldspielplatz` passed on
 * `payoffFromName`, while `Tannenwald`, `Abenteuerinsel`, `Freizeitanlage Hartwald` and every
 * English destination.one title — "water playground Hörschwag" — were `look_at_only` and
 * therefore unpublishable. 40 outings stood blocked that way on 2026-09-01 (38 playgrounds,
 * 2 barbecue sites), 14 of them inside the hour; 10 of those 14 now carry a payoff and the
 * other four are refused for reasons that have nothing to do with this line — three are a
 * Kita's garden, one is `Spielplatz am ehemaligen Kindergarten`, which `isVanished` reads as
 * a record of a playground that WAS there.
 *
 * This asserts nothing new about any place. Whether a playground is worth a drive at all is
 * `playgroundIsAnchor`'s judgement and is unchanged; all this does is let the selector's own
 * payoff be read once it has been made.
 */
const KIND_PAYOFF = new Map<string, readonly string[]>(
  ALL_SELECTORS.flatMap((s) => (s.payoff ? [[s.kind, s.payoff] as const] : [])),
);

const EXTRA_KIND_PAYOFF: Record<string, readonly string[]> = {
  // A Schloss is a residence: nothing to climb, and nothing in the kind says there is a view
  // (see `RESIDENCE_CASTLE_TYPES`). It used to assert `aussicht`, which put the Jagdschloss
  // in the middle of Pfullingen on the deck as a viewpoint.
  palace: [],
  // A bike park and a skate park are the same claim minigolf makes and that migration 0005
  // accepted: the KIND states what the child does there, because doing it is the only reason
  // the place exists. Without a payoff neither could ever pass `publish`, which is a silent
  // loss rather than an honest NULL. The other destination.one kinds are deliberately absent
  // — `gorge` is a walk and nothing in the tag says what a child does in it, and
  // `nature_res` and `museum` keep the same look-at-only answer their OSM selectors give.
  // `playground` and `bbq` are absent for the opposite reason: `KIND_PAYOFF` reads them
  // straight off the SUPPORTING selectors, so naming them here would be a second copy of a
  // fact `taxonomy.ts` already states.
  bike_park: ["spielen"],
  skate: ["spielen"],
  lake: ["wasser", "buddeln"],
  geotope: ["klettern"],
  monastery: [],
  botanic: [],
  named_feature: [],
};

export type AnchorRow = {
  id: number;
  source_kind: string;
  external_id: string;
  name: string | null;
  name_norm: string | null;
  lat: number;
  lon: number;
  kind: string;
  tags: string;
};

/**
 * How good a candidate is this POI for being the *named* thing an outing is about?
 *
 * Wikidata rows win over OSM ones because they carry an article and often a photograph;
 * a named thing wins over an unnamed one; and specific kinds win over the placeholder the
 * name sweep assigns.
 */
function primacy(p: AnchorRow): number {
  let score = 0;
  if (p.name) score += 100;
  if (p.source_kind === "wikidata") score += 40;
  // A destination.one record never takes primacy from an anchor that was already here, and
  // this is a correctness guard rather than a preference. An outing is identified by its
  // PRIMARY anchor — `writeOuting` looks up `outing_poi.role = 'anchor'` on that one POI —
  // so if a newly harvested row outranks the primary of an existing cluster, the next
  // clustering pass writes a SECOND outing for the same place and leaves the first behind
  // with its anchor link intact, published, and never updated again. Every destination.one
  // record is named, so without this it would score 110 and beat any unnamed OSM primary
  // outright. Well below zero also puts these rows last in `ordered`, so an existing cluster
  // claims them before they get a turn to seed — which is what makes "absorbed as a
  // companion" rather than "duplicated" the default. A record with no OSM or Wikidata anchor
  // within the radius still seeds its own outing, because every unclaimed anchor does.
  if (p.source_kind === "destination_one") score -= 200;
  const tags = safeTags(p.tags);
  if (tags["wikipedia"]) score += 30;
  if (tags["image"]) score += 20;
  if (p.kind !== "named_feature") score += 10;
  if (p.kind === "archaeology") score -= 25; // frequently nothing visible on the ground
  return score;
}

function safeTags(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    // A `tags` column holding the literal text `null` parses without throwing, and every
    // caller here indexes straight into the result.
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export type ClusterStats = {
  anchors: number;
  clusters: number;
  created: number;
  updated: number;
  merged: number;
  skippedExcluded: number;
  /** Swept in by name, refused by their own tags. See `notADestination`. */
  skippedNotADestination: number;
  lookAtOnly: number;
  withPayoff: number;
};

export function clusterAnchors(db: Db, opts: { radiusM?: number } = {}): ClusterStats {
  const radius = opts.radiusM ?? CLUSTER_RADIUS_M;
  const stats: ClusterStats = {
    anchors: 0,
    clusters: 0,
    created: 0,
    updated: 0,
    merged: 0,
    skippedExcluded: 0,
    skippedNotADestination: 0,
    lookAtOnly: 0,
    withPayoff: 0,
  };

  const runId = startRun(db, "cluster");

  try {
    const harvested = db
      .prepare(
        `SELECT id, source_kind, external_id, name, name_norm, lat, lon, kind, tags
           FROM poi WHERE is_anchor = 1 ORDER BY id`,
      )
      .all() as AnchorRow[];
    stats.anchors = harvested.length;

    // Drop the ones the name sweep promoted that their own tags contradict, BEFORE the grid
    // is built — so they cannot seed a cluster, and cannot be a member of one either.
    //
    // Refusing them at the seed only is not enough, and this is the part that bites. A
    // refused POI left in the grid is still a member of whatever anchor is next door, and
    // `writeOuting` names an outing `primary.name ?? members.find(m => m.name)?.name`. An
    // unnamed anchor picking up a refused NAMED neighbour therefore inherits its name: an
    // unnamed minigolf course 155 m from `Sebastian-Kneipp-Straße` becomes an outing called
    // Sebastian-Kneipp-Straße, anchored on the minigolf POI — whose `kind` is no longer
    // `named_feature`, so `cluster:repair` can never see it either. 112 of the 372 refused
    // anchors have an unnamed anchor within the 800 m radius, so this is the common case
    // rather than the corner one.
    //
    // Dropping them also stops a street donating a PAYOFF. `payoffFromName` reads every
    // member, and "Nebelhöhlenstraße" asserts `hoehle` exactly as loudly as a cave does —
    // which is how outing 4609 came to claim a cave payoff from two road segments.
    //
    // They are dropped rather than `claimed`, so the legitimate anchor beside one still gets
    // its turn as a seed: the car park called "Oberholz / Trimm-Dich-Pfad" hands its cluster
    // back to the Barfußpfad 158 m away instead of taking the whole thing down with it.
    //
    // `playground` is in `NAME_CREDENTIALLED_KINDS` beside `named_feature` and belongs there:
    // `leisure=playground` is a SUPPORTING selector, so what made these anchors is
    // `playgroundIsAnchor`, a name regex and an equipment count. See the list for the
    // measurement that keeps it to those two kinds. All three rows it catches are a Kita's
    // own garden tagged `leisure=playground` + `amenity=kindergarten`, and dropping them
    // costs nothing: `Waldkindergarten Deizisau` stood 250 m from `Waldspielplatz
    // Klingenhölzle`, which is a public forest playground, already published, and at the
    // same 38 minutes.
    const anchors = harvested.filter((a) => {
      if (!NAME_CREDENTIALLED_KINDS.has(a.kind)) return true;
      if (!notADestination(safeTags(a.tags) as OsmTags)) return true;
      stats.skippedNotADestination++;
      return false;
    });

    // Grid index so clustering is not O(n^2): geohash6 is ~1.2 km, so a cell plus its
    // eight neighbours always contains everything within 800 m.
    const grid = new Map<string, AnchorRow[]>();
    for (const a of anchors) {
      const cell = geohash(a.lat, a.lon, 6);
      let bucket = grid.get(cell);
      if (!bucket) grid.set(cell, (bucket = []));
      bucket.push(a);
    }

    const claimed = new Set<number>();
    const ordered = [...anchors].sort((a, b) => primacy(b) - primacy(a));

    tx(db, () => {
      for (const seed of ordered) {
        if (claimed.has(seed.id)) continue;

        const members = neighbours(grid, seed, radius).filter((p) => !claimed.has(p.id));
        if (members.length === 0) continue;

        // The seed is the highest-primacy member by construction of `ordered`.
        const primary = seed;
        if (
          isExcluded(db, [
            { kind: "anchor_poi", key: String(primary.id) },
            {
              kind: primary.source_kind === "wikidata" ? "wikidata_id" : "osm_id",
              key: primary.external_id,
            },
            { kind: "geohash_name", key: geohashNameKey(primary.lat, primary.lon, primary.name) },
          ])
        ) {
          for (const m of members) claimed.add(m.id);
          stats.skippedExcluded++;
          continue;
        }

        for (const m of members) claimed.add(m.id);
        stats.clusters++;
        if (members.length > 1) stats.merged += members.length - 1;

        writeOuting(db, primary, members, stats);
      }
    });

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }
}

function neighbours(
  grid: Map<string, AnchorRow[]>,
  seed: AnchorRow,
  radiusM: number,
): AnchorRow[] {
  const out: AnchorRow[] = [];
  const seen = new Set<string>();
  // Walk a small lat/lon box and collect every geohash6 cell it touches.
  for (const dLat of [-0.011, 0, 0.011]) {
    for (const dLon of [-0.016, 0, 0.016]) {
      const cell = geohash(seed.lat + dLat, seed.lon + dLon, 6);
      if (seen.has(cell)) continue;
      seen.add(cell);
      for (const p of grid.get(cell) ?? []) {
        if (haversineM(seed, p) <= radiusM) out.push(p);
      }
    }
  }
  return out;
}

/**
 * Phrases in a SUMMARY that say the thing this outing is named after is gone.
 *
 * This is not the same evidence as `isVanished`, and it is deliberately not used the same
 * way. `isVanished` reads a NAME the mapper wrote and refuses the whole cluster. A summary
 * is a Wikipedia article, and what 104 of them actually say is *"Die Burg X ist eine
 * abgegangene Höhenburg bei Y"* and then nothing at all about the ground — that is the
 * article being a stub, not a statement that nothing survives. Refusing an outing on it
 * would be refusing on silence. So this fires a much narrower rule; see `derivedTags`.
 *
 * `überbaut` is deliberately NOT in the list, though it reads like it belongs. It means
 * "built over", and what is built over a vanished castle is usually a building that is still
 * there - `Schloss Obermönsheim` is *"mit Dreiflügelanlage überbaut"* and the Dreiflügelanlage
 * stands. Across the rows this rule moves it is the only trigger on exactly two, one of which
 * is that Schloss and the other of which says `nicht sichtbar` in the same breath and is
 * retired by hand anyway, so the token buys nothing and costs a standing building. ADR 0002:
 * a rule that cannot tell the two cases apart declines both.
 *
 * `zerstört` and `aufgegeben` came out for a bigger reason, and the Denkmalpflege corpus is
 * what exposed it: they are words about HISTORY, not about the ground. Every castle on the
 * Alb was destroyed or abandoned - that is why it is a ruin - and the register says so in the
 * same sentence in which it lists what still stands. `Burg Hofen` reads *"Während des
 * Dreißigjährigen Krieges wird die Burg bis auf den Turm zerstört"* and then *"Von der
 * ehemaligen Burganlage stehen noch heute imposante Reste wie die neckarabgewandte
 * Schildmauer, Kellergewölbe und weitere Mauerzüge"* - the only castle in Stuttgart with
 * masonry still standing, and the word `zerstört` was taking `klettern` off it. `Ruine
 * Ehestetten` lost its payoff to the `zerstörten Ortsburg`, a DIFFERENT castle named in
 * passing. Between them the two tokens decided 8 rows on their own and were wrong about 5.
 * What replaces them is not another word but `standsOnlyAsEarthwork`, which reads what the
 * register says SURVIVES instead of hunting for a word about what happened.
 */
const SUMMARY_SAYS_GONE_RE =
  /nicht erhalten|abgegangen|abgetragen|abgebrochen|wüstung|nicht sichtbar|nichts mehr (vorhanden|erhalten|sichtbar)|nur noch (reste|spuren|geringe|grundmauern)|kein[e]? (reste|spuren|überreste)[^.]{0,40}(erhalten|sichtbar|vorhanden)/i;

/**
 * ...unless the same summary says a piece of the building is still standing, in which case it
 * is not saying the thing is gone. This is the exact complement of `nur noch (reste|spuren|
 * grundmauern)` above: "only rubble survives" is gone, "only the south-east wing survives" is
 * a building you can walk up to. Without it `Jagdschloss Pfullingen`, the closest card in the
 * whole set at three minutes, leaves the deck on the word `abgegangenen` in *"wurde auf den
 * Resten der abgegangenen Wasserburg Rempenburg errichtet"* - where the thing that is gone is
 * the predecessor the Jagdschloss was built on top of, not the Jagdschloss. It fires on
 * exactly one of the 770 summaries we hold today, which is a thin measurement; it is written
 * as a veto rather than a trigger so that being wrong about it costs a kept card, not a lost
 * one.
 *
 * The second arm is the register's own distinction and matches one of the same 770. Masonry
 * that STANDS is not masonry that is merely `erhalten`: `Burg Hofen` is *"Von der ehemaligen
 * Burganlage stehen noch heute imposante Reste wie die neckarabgewandte Schildmauer,
 * Kellergewölbe und weitere Mauerzüge"*, which is a wall a child can put a hand on, whereas
 * `Burg Neckarhausen` is *"lediglich ein Graben und Mauerreste erhalten"*, which is a line of
 * stones in the grass. Without this arm `Burg Hofen` — the only castle in Stuttgart with
 * masonry still standing — loses `klettern` to the word `abgetragen`, which in that sentence
 * is about the tower being taken down to build the Barbarakirche.
 */
const SUMMARY_SAYS_IT_STANDS_RE =
  /nur noch [^.]{0,60}(flügel|gebäude|turm|kapelle|haus|bau)\w*[^.]{0,25}erhalten|(stehen|steht|stehend\w*) noch [^.]{0,90}(mauer|gewölbe|turm|bergfried|quader|palas)/i;

export const summarySaysGone = (summary: string | null): boolean =>
  summary !== null &&
  SUMMARY_SAYS_GONE_RE.test(summary) &&
  !SUMMARY_SAYS_IT_STANDS_RE.test(summary);

/**
 * The Denkmalpflege register does not say whether a castle is gone. It says what SURVIVES,
 * and that is better evidence, because it is a description of the ground rather than a
 * sentence about the 13th century. Two vocabularies run through all 134 of its summaries:
 *
 *   masonry    Mauer, Bergfried, Gewölbe, Keller, Quader, Palas, Turm, Fundament
 *   earthwork  Wall, Graben, Burghügel, Erdhügel, Burgkegel, Burgstall, Burgfläche
 *
 * Masonry is something a six-year-old can climb on. An earthwork is a shape in a field: you
 * can walk to `Wasserburg Rohr`, *"heute als Burgstall erhalten"*, and stand on a mound
 * inside a wet ditch, and it is a pleasant half hour - but `klettern` and `aussicht` are not
 * true of it and `look_at_only` is. So when the register lists earthwork and NO masonry, the
 * building the kind implies is gone even though the site is not.
 *
 * Scoped to `castle` and `ruin` on purpose, and that scoping is the whole of the rule's
 * safety. A `Viereckschanze` or a `Schanze` IS an earthwork - the rampart is the monument,
 * not the wreck of something else - and an unscoped version called 11 well-preserved Celtic
 * earthworks "gone", including ones the register itself calls `gut erhalten`. `palace` is
 * left out for the same reason: every misfire in the measurement was a standing Schloss with
 * a moat, `Schloss Ditzingen` and `Schloss Göppingen`, where `Graben` is a water feature in
 * the garden.
 *
 * It runs AFTER `summarySaysGone`, never instead of it. `Burg Stahleck` is an *abgegangene*
 * castle whose only survivals are *"der Burggraben und Fundamente eines steinernen
 * Wohnhauses"*, and the word `Fundamente` must not buy back a payoff the article denied in
 * its first line.
 */
const MASONRY_RE =
  /mauer|bergfried|gewölbe|\bkeller|quader|palas|zwinger|bausubstanz|im aufgehenden|treppenstufe|steinhaus|torbogen|\bturm\b|\btürme\b|fundament/i;

const EARTHWORK_RE =
  /\bwälle?\b|wäll|\bwall[- ]|wallanlage|wallburg|wallgraben|ringwall|\bgraben\b|\bgräben\b|grabenrest|grabenwerk|grabenbefund|halsgraben|burggraben|ringgraben|wassergraben|burghügel|erdhügel|burgkegel|burgstall|burgstelle|burgfläche|hangterrasse|verebnet/i;

/** The kinds that mean a BUILDING stood here, so that only masonry can vouch for one. */
const EARTHWORK_ONLY_KINDS = new Set(["castle", "ruin"]);

/**
 * ...except where the register names a monument that never was a building. The kind scoping
 * above reads the MAPPER's tag, and a mapper will put `historic=ruins` on a Celtic
 * `Viereckschanze`; the register then says the rampart is `gut erhalten`, and the rule would
 * answer that a building is gone when none was ever there. These six words are the register's
 * own classification and it outranks the tag.
 */
const MONUMENT_IS_THE_EARTHWORK_RE = /schanze|ringwall|wallburg|fliehburg|grabhügel|oppidum/i;

export const standsOnlyAsEarthwork = (summary: string | null, kind: string): boolean =>
  summary !== null &&
  EARTHWORK_ONLY_KINDS.has(kind) &&
  EARTHWORK_RE.test(summary) &&
  !MASONRY_RE.test(summary) &&
  !MONUMENT_IS_THE_EARTHWORK_RE.test(summary);

/**
 * How close a neighbour must stand to count as the SAME SITE as the main place, and so lend it
 * what its kind asserts.
 *
 * The 800 m cluster radius is "one car park", not "one place", and reading every member's kind
 * as a fact about the card is how the Heimatmuseum Eningen came to say `klettern` and
 * `aussicht` on the strength of an unnamed tower 381 m away, and the Klarissenkloster Pfullingen
 * `wasser` from an unnamed waterfall at 171 m. 120 m is where the measurement under
 * `summaryGone` below found the duplicates: 27 of the 42 neighbours vouching for a primary stood
 * within it and were the same castle harvested twice (21-31 m apart). The neighbour must also
 * be NAMED: an unnamed tower or waterfall gives no reader a way to know it belongs to the card.
 * A neighbour's NAME follows the same rule (2026-11-26: "Waldklettergarten" 703 m away gave the
 * Porsche Museum `klettern`); the main place's own name always counts. A neighbour's TAGS
 * (`payoffFromTags`: museum subtypes, `hands_on`) still speak across the cluster.
 */
export const SAME_SITE_M = 120;

/**
 * OSM `castle_type` values that mean a residence rather than a fortification. A Schloss in a
 * town has no wall to climb and, measured on 2026-11-26, nothing that says it has a view
 * either: `aussicht` is declined for these too (ADR 0002 — the type cannot tell the hilltop
 * Schloss from the one on the market square, so it asserts neither). A real view still arrives
 * through a name ("Aussicht", "Panorama") or a named viewpoint on the same site.
 */
const RESIDENCE_CASTLE_TYPES = new Set(["palace", "manor", "stately", "hunting_lodge"]);

/** `historic=castle` that is a residence. Mixed types such as `defensive;stately` stay castles. */
export function isResidenceCastle(tags: OsmTags, nameNorm: string | null): boolean {
  const raw = tags["castle_type"];
  if (typeof raw === "string" && raw.trim() !== "") {
    const types = raw.split(";").map((t) => t.trim().toLowerCase()).filter(Boolean);
    return types.length > 0 && types.every((t) => RESIDENCE_CASTLE_TYPES.has(t));
  }
  // By name only when the mapper gave no type. A ruin wins ("Schloss-Ruine Hornberg" is
  // something to climb). The name cannot tell a hilltop Schloss from a town one either:
  // "Schloss Lichtenstein" without a type counts as a residence too, and is not special-cased.
  if (nameNorm === null || /ruine/.test(nameNorm)) return false;
  return /^(jagd|wasser|residenz)?schloss\b|schloessle\b/.test(nameNorm);
}

/** Our kind, with a residence `castle` read as the `palace` Wikidata already calls one. */
function siteKind(p: AnchorRow): string {
  if (p.kind === "castle" && isResidenceCastle(safeTags(p.tags) as OsmTags, p.name_norm)) {
    return "palace";
  }
  return p.kind;
}

/**
 * A place that remembers violence: a concentration camp, a killing centre, a war memorial.
 * Decided from the MAIN place only — a plaque 33 m from a castle does not make the castle one.
 *
 * Tight on purpose (review 2026-11-26): bare `historic=memorial` also covers the Bismarckturm,
 * a Schiller statue, a bench and a Stolperstein, and "Gedenkstätte Uhland" remembers a poet.
 * What counts:
 *  - OSM `memorial=concentration_camp` or `memorial=war_memorial` (the latter only because it
 *    is the main place: a war memorial next door says nothing about the playground);
 *  - a name with Tötungsanstalt, Konzentrationslager, KZ (as a word), Euthanasie or
 *    Kriegerdenkmal;
 *  - "Gedenkstätte" together with NS, Nazi, Nationalsozialismus, Opfer, Holocaust,
 *    Zwangsarbeit, Deportation, Synagoge or jüdisch.
 * Not: Mahnmal on its own ("Mahnmalweg"), memorial=tower|statue|bench|plaque|stolperstein|
 * bust|stone, or "Gedenkstätte <person>".
 */
const VIOLENCE_NAME_RE = /toetungsanstalt|konzentrationslager|\bkz\b|euthanasie|kriegerdenkmal/;
const GEDENKSTAETTE_OF_VIOLENCE_RE =
  /\b(ns|nazi\w*|nationalsozialis\w*|opfern?|holocaust|zwangsarbeit\w*|deportation\w*|synagoge\w*|juedisch\w*|juden)\b/;
const MEMORIALS_OF_VIOLENCE = new Set(["concentration_camp", "war_memorial"]);

export function isMemorialOfViolence(tags: OsmTags, nameNorm: string | null): boolean {
  if (MEMORIALS_OF_VIOLENCE.has(tags["memorial"] ?? "")) return true;
  if (nameNorm === null) return false;
  if (VIOLENCE_NAME_RE.test(nameNorm)) return true;
  return /gedenkstaette/.test(nameNorm) && GEDENKSTAETTE_OF_VIOLENCE_RE.test(nameNorm);
}

/** Theme tags our kind taxonomy already distinguishes. Only kinds, never a guess from a name. */
const KIND_THEME: Record<string, string> = {
  castle: "burg",
  ruin: "burg",
  mine: "bergwerk",
  adit: "bergwerk",
  geotope: "geologie",
};

/** Evidence written by clustering, old and new shape, so a re-run can find what it owns. */
export const LEGACY_CLUSTER_EVIDENCE = "kind/name evidence at clustering";
export const CLUSTER_EVIDENCE_SQL = `(evidence = '${LEGACY_CLUSTER_EVIDENCE}' OR evidence LIKE 'cluster:%')`;

export type DerivedTags = {
  /** tag key -> the evidence sentence naming which member gave it. */
  tags: Map<string, string>;
  /** A memorial of violence: shown, never as somewhere to play. */
  memorial: boolean;
};

const THEME_KEYS = new Set(Object.values(KIND_THEME));

function who(m: AnchorRow, distanceM: number): string {
  const label = m.name ? `"${m.name}"` : "unnamed";
  return distanceM === 0 ? `${label} (main place)` : `${label} at ${distanceM} m`;
}

/**
 * The payoff and theme tags an outing earns from its members, each with the member that gave it.
 */
export function derivedTags(
  primary: AnchorRow,
  members: AnchorRow[],
  opts: { summaryGone?: boolean } = {},
): DerivedTags {
  const tags = new Map<string, string>();
  // What the PRIMARY's kind alone asserts, kept apart so the summary rule below can drop
  // exactly it and nothing more.
  const fromPrimaryKind = new Set<string>();
  const vouched = new Set<string>();
  const add = (key: string, evidence: string, from: "primaryKind" | "kind" | "evidence") => {
    if (!tags.has(key)) tags.set(key, evidence);
    if (from === "primaryKind") fromPrimaryKind.add(key);
    if (from === "evidence") vouched.add(key);
  };

  // "Abgegangene Burg" is a record of where a castle stood, not a castle. Nothing about
  // kind=castle may be asserted of it, so it contributes no payoff at all.
  //
  // `saysShutIndefinitely` is the same refusal one step removed and arrived with the
  // `technik` payoff: the building is still standing, but its own mapper has written "bis
  // auf weiteres geschlossen" or "dauerhaft geschlossen" into its tags, and a family that
  // drives there cannot go in. It has to sit HERE rather than inside `payoffFromTags`
  // because a museum earns a payoff from its NAME as readily as from its subtype — the
  // Eisenbahn-Erlebniswelt Horb is shut and would have come through `payoffFromName` — and a
  // gate on one of the two paths is not a gate. Nine anchors match; see the note on the
  // regex for what separates them from "im Winter geschlossen".
  if (primary.name_norm && isVanished(primary.name_norm)) return { tags, memorial: false };
  if (saysShutIndefinitely(safeTags(primary.tags) as OsmTags)) return { tags, memorial: false };

  const ordered = members
    .map((m) => ({ m, d: m.id === primary.id ? 0 : Math.round(haversineM(primary, m)) }))
    .sort((a, b) => (a.m.id === primary.id ? -1 : b.m.id === primary.id ? 1 : a.d - b.d));
  if (!ordered.some((o) => o.m.id === primary.id)) ordered.unshift({ m: primary, d: 0 });

  const memorial = isMemorialOfViolence(safeTags(primary.tags) as OsmTags, primary.name_norm);
  for (const { m, d } of ordered) {
    if (m.name_norm && isVanished(m.name_norm)) continue;
    const mTags = safeTags(m.tags) as OsmTags;
    if (saysShutIndefinitely(mTags)) continue;
    const sameSite = m.id === primary.id || (d <= SAME_SITE_M && m.name !== null);

    if (sameSite) {
      const kind = siteKind(m);
      const from = m.id === primary.id ? "primaryKind" : "kind";
      for (const t of KIND_PAYOFF.get(kind) ?? EXTRA_KIND_PAYOFF[kind] ?? []) {
        add(t, `cluster: kind ${kind} of ${who(m, d)}`, from);
      }
      const theme = KIND_THEME[kind];
      if (theme) add(theme, `cluster: kind ${kind} of ${who(m, d)}`, from);
    }
    // A neighbour's NAME speaks only on the same site, like its kind: "Waldklettergarten" 703 m
    // from the Porsche Museum is a different outing that happens to share a car park.
    if (m.name_norm && sameSite) {
      for (const t of payoffFromName(m.name_norm)) add(t, `cluster: name of ${who(m, d)}`, "evidence");
    }
    // The third source of payoff evidence, and the one the museums needed: some kinds cover
    // places so different from each other that the selector cannot carry a payoff at all,
    // and only the member's own tags separate them. See `payoffFromTags`.
    for (const t of payoffFromTags(mTags)) add(t, `cluster: tags of ${who(m, d)}`, "evidence");
  }

  // The summary says the thing is gone, and the only reason we claimed a payoff was a KIND.
  //
  // `historic=castle` means `klettern` + `aussicht`, and for a standing castle that is a
  // fair reading of the tag. For one a source has told us is abgegangen it is the pipeline
  // asserting there is something here to climb about a castle that is not here — an ADR 0002
  // fabrication on its own terms, independent of anything the summary says about the ground.
  // On 2026-09-01 the corpus published 127 outings whose summary carries a gone-phrase while
  // the NAME is clean, and 60 of them carried EXACTLY `klettern,aussicht` and nothing else.
  //
  // Only the PRIMARY's kind-derived claim is dropped, never a payoff anything else vouched
  // for, and not a same-site neighbour's own kind either: `verstecken` from a `historic=ruins`
  // 22 m away is a mapper standing in front of a heap of stones saying it is there.
  //
  // VOUCHING IS NAME AND TAG EVIDENCE ONLY, never another member's KIND, and that restriction
  // was measured rather than assumed. Of the 42 members that would have rescued a primary-kind
  // payoff this way, 27 stand within 120 m of the primary and are the SAME vanished castle
  // harvested a second time — `Burgruine Wildenau` 22 m from `Burg Wildenau`, `Ruine Müneck`
  // 31 m from `Burg Müneck`, `Hohengenkingen` 21 m from `Burg Hohengenkingen`. `historic=ruins`
  // on the second copy is the same inference from the same premise the summary just
  // contradicted, so letting it vouch would launder the fabrication rather than remove it.
  //
  // What is left when nothing else vouches is an empty set, hence `look_at_only`, which is
  // the honest label for a Burgstall: you may go and look at where a castle was. It is a
  // label, not a deletion.
  if (opts.summaryGone === true) {
    for (const t of fromPrimaryKind) if (!vouched.has(t)) tags.delete(t);
  }
  // A memorial of violence is not a castle with a view: no payoff, theme or view at all.
  if (memorial) tags.clear();
  return { tags, memorial };
}

/**
 * The one rule for `look_at_only`, shared by `cluster` and `tags:repair`: a memorial of
 * violence, or a place with no payoff tag of any origin (clustering, a named source, a person).
 */
export function lookAtOnlyAfterTags(db: Db, outingId: number, memorial: boolean): boolean {
  if (memorial) return true;
  return (
    db
      .prepare(
        `SELECT 1 FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
          WHERE ot.outing_id = ? AND t.kind = 'payoff' LIMIT 1`,
      )
      .get(outingId) === undefined
  );
}

/** Is this tag key a payoff (as opposed to a theme)? */
export const isPayoffKey = (key: string): boolean => !THEME_KEYS.has(key);

/**
 * Replace the payoff and theme tags clustering wrote on one outing with `tags`.
 *
 * Re-clustering must be able to REMOVE a tag, not only add one: the vanished-site rule only
 * takes effect if a previously asserted tag can go away. Only rows carrying clustering's own
 * evidence are touched — a hand-set tag (`evidence IS NULL` or `human:`) and one a named source
 * stated (`towers` writes the page URL) are never deleted, and an INSERT never overwrites one.
 * Returns the keys removed and added, so a repair can count them.
 */
export function writeDerivedTags(
  db: Db,
  outingId: number,
  tags: ReadonlyMap<string, string>,
): { removed: string[]; added: string[] } {
  const current = db
    .prepare(
      `SELECT t.key, ot.evidence FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
        WHERE ot.outing_id = ? AND t.kind IN ('payoff', 'theme') AND ${CLUSTER_EVIDENCE_SQL}`,
    )
    .all(outingId) as Array<{ key: string; evidence: string }>;
  const removed: string[] = [];
  const added: string[] = [];
  const del = db.prepare(
    `DELETE FROM outing_tag WHERE outing_id = ? AND tag_id = (SELECT id FROM tag WHERE key = ?)`,
  );
  const upd = db.prepare(
    `UPDATE outing_tag SET evidence = ? WHERE outing_id = ? AND tag_id = (SELECT id FROM tag WHERE key = ?)`,
  );
  for (const row of current) {
    const want = tags.get(row.key);
    if (want === undefined) {
      del.run(outingId, row.key);
      removed.push(row.key);
    } else if (want !== row.evidence) {
      upd.run(want, outingId, row.key);
    }
  }
  const ins = db.prepare(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT ?, id, 70, ? FROM tag WHERE key = ? AND kind IN ('payoff', 'theme')
     ON CONFLICT(outing_id, tag_id) DO NOTHING`,
  );
  const had = new Set(current.map((r) => r.key));
  for (const [key, evidence] of tags) {
    if (had.has(key)) continue;
    if (Number(ins.run(outingId, evidence, key).changes) > 0) added.push(key);
  }
  return { removed, added };
}

function uniqueSlug(db: Db, base: string, primaryId: number): string {
  const root = base || `outing-${primaryId}`;
  const taken = db.prepare("SELECT 1 FROM outing WHERE slug = ?");
  if (!taken.get(root)) return root;
  for (let n = 2; n < 50; n++) {
    const candidate = `${root}-${n}`;
    if (!taken.get(candidate)) return candidate;
  }
  return `${root}-${primaryId}`;
}

type ExistingOuting = {
  id: number;
  summary: string | null;
  name: string;
  name_norm: string;
  municipality: string | null;
  field_layers: string;
};

/**
 * What to call an outing that already exists, given what its POIs are called now.
 *
 * Two things a re-cluster must not undo, and until this existed it undid both, because the
 * UPDATE wrote `primary.name` unconditionally.
 *
 * **A name a person set is final** (CLAUDE.md, `pipeline.md`: "the pipeline never overwrites
 * a `human` field layer"). No row carries one today — the count is 0 of 4 999 — which is
 * exactly why this was easy to miss: it would have been silently correct until the first
 * time the family renamed a card on their phone, and then silently wrong.
 *
 * **A municipality qualifier is kept**, so `names:qualify` does not have to be re-run after
 * every clustering pass to stop `Grabhügel (Neustetten)` reverting to `Grabhügel`. The test
 * is the qualifier stage's OWN function rather than a parenthesis check, so the two cannot
 * disagree about what a qualified name looks like; and it is deliberately an equality test
 * against the name we would compose today, so a name that stopped matching — the POIs were
 * renamed upstream, or `geocode --force` moved the municipality — falls back to the
 * harvested name and lets the stage qualify it afresh.
 *
 * `cluster` cannot DERIVE the qualification itself, and that is an ordering fact rather than
 * a shortcut. A new outing is inserted before `geocode` has ever seen it, so its
 * municipality is NULL at the moment it is named — 3 381 of the 4 999 visible rows are still
 * in that state — and ambiguity has to be judged over a whole group of namesakes at once,
 * which a loop inserting them one at a time cannot do without naming the first of 27
 * `Waldspielplatz` rows differently from the other 26. So `names:qualify` runs after
 * `geocode` and is the only writer of a qualifier; this function is only the promise that
 * clustering will not throw it away.
 */
function nameOnUpdate(
  existing: ExistingOuting,
  harvested: string,
): { name: string; nameNorm: string } {
  if (nameProvenance(existing.field_layers) !== "pipeline") {
    return { name: existing.name, nameNorm: existing.name_norm };
  }
  const qualified = qualifiedOutingName(harvested, existing.municipality);
  if (qualified !== null && existing.name === qualified) {
    return { name: qualified, nameNorm: normalizeName(qualified) };
  }
  return { name: harvested, nameNorm: normalizeName(harvested) };
}

function writeOuting(
  db: Db,
  primary: AnchorRow,
  members: AnchorRow[],
  stats: ClusterStats,
): void {
  const name = primary.name ?? members.find((m) => m.name)?.name ?? null;
  if (!name) return; // an unnamed cluster is not something we can present

  // The cluster is identified by its primary anchor, so re-running clustering updates the
  // same outing rather than creating a second one.
  //
  // The summary is read here, before the payoff is computed, because it is evidence about
  // the anchor that no POI tag carries: `historic=castle` says a castle, and only the
  // article says it is abgegangen. It is a plain column read, not an upstream — `cluster`
  // still declares no upstream in `UPSTREAMS_OF`. A brand-new outing has no summary yet, so
  // this can only ever fire on a re-cluster, which is correct: the evidence genuinely
  // arrives later, with `summarise`.
  //
  // The name, the municipality and the field layers come back with it for the same reason
  // in a different direction: what an outing is CALLED is not always what its POIs are
  // called any more. See `nameOnUpdate`.
  const existing = db
    .prepare(
      `SELECT o.id, o.summary, o.name, o.name_norm, o.municipality, o.field_layers
         FROM outing o
         JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
        WHERE op.poi_id = ?`,
    )
    .get(primary.id) as ExistingOuting | undefined;

  const summary = existing?.summary ?? null;
  const derived = derivedTags(primary, members, {
    summaryGone: summarySaysGone(summary) || standsOnlyAsEarthwork(summary, primary.kind),
  });
  const lookAtOnly = derived.memorial || ![...derived.tags.keys()].some(isPayoffKey);
  const now = nowIso();

  let outingId: number;

  if (existing) {
    const kept = nameOnUpdate(existing, name);
    db.prepare(
      `UPDATE outing SET name = ?, name_norm = ?, lat = ?, lon = ?, geohash7 = ?,
                         look_at_only = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      kept.name,
      kept.nameNorm,
      primary.lat,
      primary.lon,
      geohash(primary.lat, primary.lon),
      lookAtOnly ? 1 : 0,
      now,
      existing.id,
    );
    outingId = existing.id;
    stats.updated++;
  } else {
    const row = db
      .prepare(
        `INSERT INTO outing (slug, name, name_norm, lat, lon, geohash7, look_at_only,
                             status, discovery, field_layers, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'candidate', 'anchor', ?, ?, ?)
         RETURNING id`,
      )
      .get(
        uniqueSlug(db, slugify(name), primary.id),
        name,
        normalizeName(name),
        primary.lat,
        primary.lon,
        geohash(primary.lat, primary.lon),
        lookAtOnly ? 1 : 0,
        JSON.stringify({ name: "harvested", lat: "harvested", lon: "harvested" }),
        now,
        now,
      ) as { id: number };
    outingId = row.id;
    db.prepare("INSERT INTO outing_facts (outing_id) VALUES (?)").run(outingId);
    stats.created++;
  }

  const linkStmt = db.prepare(
    `INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, ?, ?)
     ON CONFLICT(outing_id, poi_id) DO UPDATE SET role = excluded.role,
                                                  distance_m = excluded.distance_m`,
  );
  for (const m of members) {
    linkStmt.run(
      outingId,
      m.id,
      m.id === primary.id ? "anchor" : "payoff",
      Math.round(haversineM(primary, m)),
    );
  }

  writeDerivedTags(db, outingId, derived.tags);
  // The flag is settled AFTER the tags, from every payoff on the card whoever wrote it, so that
  // `cluster` and `tags:repair` cannot flip it back and forth (a `towers` payoff counts too).
  const finalLook = lookAtOnlyAfterTags(db, outingId, derived.memorial);
  if (finalLook !== lookAtOnly) {
    db.prepare("UPDATE outing SET look_at_only = ? WHERE id = ?").run(finalLook ? 1 : 0, outingId);
  }
  if (finalLook) stats.lookAtOnly++;
  else stats.withPayoff++;

  // Promote a photograph a source already pointed at — Wikidata's P18, OSM's `image` — into
  // the image ladder, now that there is an outing to hang it on.
  //
  // Every line of gate below was bought by a row this loop had already written. The
  // ungated version took the FIRST member carrying an `image` tag, called it a Commons
  // file, and credited it to "Wikimedia Commons" — 348 rows, of which 12 were not on a
  // Wikimedia server at all and 33 were photographs of somewhere else.
  //
  // 1. THE HOST, and this is the one that matters. `image` is free text and OSM mappers
  //    fill it with whatever they had to hand: mapio.net, a district council's CMS, a
  //    Wayback capture of Panoramio. Written as tier 'wikimedia' those rows take the
  //    `rights` default of 'free', which puts them beyond the reach of
  //    `DELETE FROM image WHERE rights = 'unverified'` — the query migration 0008 promises
  //    is "a complete and sufficient purge", and the promise the household was given when
  //    they agreed to hold unlicensed pictures at all. A foreign URL is REFUSED rather
  //    than downgraded to 'web'/'unverified': `photos:web` is the stage for open-web
  //    pictures, it has accuracy gates this loop does not, and clustering is not a photo
  //    source. The cost is the six OSM tags that name a bare `File:...` with no host at
  //    all — real Commons pointers we cannot prove are Commons without a lookup. Their
  //    home is `photos:tags`, which already reads `wikimedia_commons` through the full
  //    licence-and-author gate and has simply never been taught to read `image`.
  //
  // 2. THE NAME. See `titleMentionsPlace` for the measurements; it is loose on purpose and
  //    tightening it to `titleNamesPlace` would throw away about 120 correct photographs.
  //    It is also what makes iterating over MEMBERS safe: a cluster is an anchor plus its
  //    neighbours, so without it the tag on the thing next door wins whenever it is read
  //    first. Hence `break` moved to after the insert — one bad tag no longer blocks a
  //    good one on the next member.
  //
  // 3. NO ATTRIBUTION. The old literal "Wikimedia Commons" named the warehouse in the
  //    column that means the photographer, which migration 0008 calls out by name as how
  //    the last mess was made. `licence` and `author` are unchecked here, so the honest
  //    value for all three is NULL; `photos:licences` selects exactly on
  //    `licence IS NULL` and fills them in or deletes the row.
  for (const m of members) {
    const image = safeTags(m.tags)["image"];
    if (typeof image !== "string" || !isWikimediaHosted(image)) continue;
    const title = commonsTitle(image);
    if (!title || !titleMentionsPlace(title, name)) continue;
    // 4. THE FILE, not the URL string. The old guard was a SQL `NOT EXISTS ... url = ?`,
    //    which quietly stopped working the moment `photos:licences` rewrote a credited
    //    row's URL to a rendered thumbnail — so the next run inserted the same photograph
    //    again under its original spelling. 291 outings ended up showing one picture twice.
    //    Asking `holdsCommonsFile` removes the silent no-op rather than reporting it: there
    //    is no longer an INSERT that can match nothing, so there is no `.changes` to check.
    if (holdsCommonsFile(db, outingId, title)) break;
    db.prepare(
      `INSERT INTO image (outing_id, tier, url, source_url, created_at)
       VALUES (?, 'wikimedia', ?, ?, ?)`,
    ).run(outingId, image, image, now);
    break;
  }
}
