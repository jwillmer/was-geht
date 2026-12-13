/**
 * What we harvest from OpenStreetMap, and what it means to us.
 *
 * This file is the extension point: adding a new kind of place is a row here, not code.
 * Two things are decided per row — our `kind`, and whether it is an ANCHOR (a thing that
 * alone justifies a forty-minute drive) or merely SUPPORTING (decisive once you are there,
 * but nobody drives to a toilet). See ADR 0001.
 */

import { normalizeName } from "../lib/geo.ts";

export type OsmTags = Record<string, string>;

export type Selector = {
  /** Our taxonomy name. */
  kind: string;
  /** Overpass tag filter, e.g. '["historic"="castle"]'. */
  filter: string;
  anchor: boolean;
  /** Payoff tags implied by this kind, used as evidence rather than as a guess (ADR 0002). */
  payoff?: readonly string[];
  note?: string;
};

/**
 * Anchors. Deliberately conservative: everything here is somewhere a family would
 * plausibly set out for on purpose.
 */
export const ANCHORS: readonly Selector[] = [
  { kind: "ruin",        filter: '["historic"="ruins"]',                anchor: true, payoff: ["klettern", "verstecken"] },
  { kind: "castle",      filter: '["historic"="castle"]',               anchor: true, payoff: ["klettern", "aussicht"] },
  { kind: "archaeology", filter: '["historic"="archaeological_site"]',  anchor: true, payoff: ["verstecken"] },
  { kind: "hist_tower",  filter: '["historic"="tower"]',                anchor: true, payoff: ["aussicht", "klettern"] },
  { kind: "cave",        filter: '["natural"="cave_entrance"]',         anchor: true, payoff: ["hoehle"] },
  { kind: "waterfall",   filter: '["waterway"="waterfall"]',            anchor: true, payoff: ["wasser"] },
  { kind: "obs_tower",   filter: '["man_made"="tower"]["tower:type"="observation"]', anchor: true, payoff: ["aussicht", "klettern"] },
  { kind: "zoo",         filter: '["tourism"="zoo"]',                   anchor: true, payoff: ["tiere"] },
  { kind: "wildlife",    filter: '["attraction"="animal"]',             anchor: true, payoff: ["tiere"] },
  { kind: "theme_park",  filter: '["tourism"="theme_park"]',            anchor: true, payoff: ["rutschen"] },
  { kind: "toboggan",    filter: '["attraction"="summer_toboggan"]',    anchor: true, payoff: ["rutschen"] },
  { kind: "mine",        filter: '["historic"="mine"]',                 anchor: true, payoff: ["hoehle"] },
  { kind: "adit",        filter: '["man_made"="adit"]',                 anchor: true, payoff: ["hoehle"] },
  { kind: "swimming",    filter: '["leisure"="swimming_area"]',         anchor: true, payoff: ["wasser"] },
  { kind: "water_park",  filter: '["leisure"="water_park"]',            anchor: true, payoff: ["wasser", "rutschen"] },
  { kind: "minigolf",    filter: '["leisure"="miniature_golf"]',        anchor: true, payoff: ["spielen"] },
  { kind: "climb_park",  filter: '["sport"="climbing_adventure"]',      anchor: true, payoff: ["klettern"] },
  // Two selectors for one thing, because OSM tags disc golf two ways and neither is
  // dominant locally: a dedicated `leisure=disc_golf_course`, or an ordinary pitch carrying
  // `sport=disc_golf`. Fetching only the first would have missed the course on the Eninger
  // Weide entirely, which is how this kind came to be added at all.
  { kind: "disc_golf",   filter: '["leisure"="disc_golf_course"]',      anchor: true, payoff: ["spielen"] },
  { kind: "disc_golf",   filter: '["leisure"="pitch"]["sport"="disc_golf"]', anchor: true, payoff: ["spielen"] },
  { kind: "nature_res",  filter: '["leisure"="nature_reserve"]',        anchor: true, note: "large; often better as context than as a destination" },

  // ---------------------------------------------------------------- under a roof
  //
  // Everything above this line is outdoors, which was fine until somebody asked what to do
  // when it is raining and the honest answer was "nothing in the database". A museum is the
  // one kind of place a wet Saturday makes BETTER, and there were zero of them in a corpus
  // of 38 551.
  //
  // `museum` carries no payoff here on purpose. 900 of them stand inside the harvest box and
  // for a one-, a three- and a six-year-old most are genuinely nothing to *do*: a room of
  // vitrines is looking, and `look_at_only` is the correct, honest label for it. The ones
  // that are not — a Freilichtmuseum you walk into, a Mitmachmuseum, a museum tagged for
  // children — are separated by `payoffFromTags` and by name, on evidence, one museum at a
  // time. A blanket payoff on the selector would have declared all nine hundred worth a
  // drive, which is exactly the confident wrong answer ADR 0002 exists to prevent.
  //
  // One clause of that reasoning was wrong, and the household said so on 2026-09-01:
  // "museums with cars/tractor etc is something a kid would be interested in as well. same
  // for steam machines etc." A room of vitrines is still looking. A hall of locomotives,
  // tractors and motorbikes is not — a six-year-old stands next to a steam engine the way he
  // stands next to a cow — and the file had no tag that could say so, so it said nothing.
  // Migration 0011 adds `technik`, and `payoffFromTags` and `NAME_PAYOFF` below now read the
  // machine subtypes and the machine names. Nothing else about this line changes: the
  // selector still asserts no payoff, and the separation is still one museum at a time on
  // its own evidence. Of the 526 museum-ish outings in the corpus on 2026-09-01, 15 carry a
  // subtype that names the machines and 405 carry no subtype at all; the great majority stay
  // `look_at_only`.
  { kind: "museum",      filter: '["tourism"="museum"]',          anchor: true },
  // Fish are animals doing something behind glass, which is the same claim `zoo` makes and a
  // different one from a stuffed bird in a case. One object in range today; it costs one
  // cheap query to keep noticing if a second appears.
  { kind: "aquarium",    filter: '["tourism"="aquarium"]',        anchor: true, payoff: ["tiere"] },
  // Four in range, no payoff any of our nine tags honestly describes — sitting in the dark
  // looking up is looking. Harvested anyway because it is indoors and real, and because
  // `look_at_only` is a label rather than a deletion.
  { kind: "planetarium", filter: '["amenity"="planetarium"]',     anchor: true },
  // The least ambiguous payoff in this whole file: a trampoline park is a building whose
  // entire purpose is children doing something physical, in the dry.
  { kind: "trampoline",  filter: '["leisure"="trampoline_park"]', anchor: true, payoff: ["spielen"] },
  // Not indoors, but it arrived with the same review and belongs with it. A maze is one of
  // the few `attraction=*` values where the tag alone states what the child does: get lost
  // in it, and find the way out. Same evidence class as the `verstecken` we already assert
  // of a ruin you can walk into.
  { kind: "maze",        filter: '["attraction"="maze"]',         anchor: true, payoff: ["verstecken"] },
];

/**
 * What was considered alongside the museums and deliberately left out.
 *
 * Written down because every one of these looks like an obvious omission from the list
 * above, and rediscovering the counts costs an afternoon of Overpass queries. All figures
 * are from the 75 km harvest box on 2026-08-31.
 *
 * `tourism=attraction` — 1 863 objects, 1 737 of them named, and REFUSED. It is OSM's "this
 * is a sight" catch-all rather than a kind of place. What is in it that a family would drive
 * to is already harvested under its own primary tag on the very same object: 122 carry
 * `attraction=animal`, 59 `historic=castle`, 44 `man_made=tower`, 27
 * `natural=cave_entrance`, 20 `attraction=summer_toboggan`. Take those away and what the
 * selector actually ADDS is roughly fifteen hundred named monuments, fountains, city gates,
 * memorial stones, a town hall and "Das größte Klo der Welt" — every one of which would
 * become a look-at-only candidate outing. It is a large query in every harvest for a corpus
 * of things to look at, and the family asked for things to do. Worth revisiting only if the
 * app ever grows a proper "Sehenswürdigkeit" surface that wants them.
 *
 * `tourism=gallery` — 130 objects, REFUSED. An art gallery is the purest look-at-only place
 * that exists for a one-, three- and six-year-old, and the 20 museums already tagged
 * `museum=art` are the same proposition. Nothing here would ever be published.
 *
 * `attraction=water_slide` — 301 objects, 287 of them ways, REFUSED, and this one is a
 * genuine gap being deliberately left open rather than a dead end. A slide mapped inside a
 * Freibad is not the outing; the Freibad is. `leisure=swimming_pool` is not harvested at all
 * — we take `swimming_area` (natural bathing) and `water_park` — so the honest fix is to
 * decide about public open-air pools as a kind, not to anchor their plumbing.
 *
 * `attraction=amusement_ride|roller_coaster|carousel|drop_tower|swing_carousel` — about 110
 * objects, REFUSED. They sit inside `tourism=theme_park`, which is already an anchor and
 * absorbs them at the 800 m clustering radius. As standalone anchors they would name an
 * outing "Riesenrad" for a place the family already has under the park's own name.
 *
 * `attraction=quiz_station|guidepost` — trail furniture. The trails themselves come in
 * through the name sweep, which is the right granularity.
 */
export const CONSIDERED_AND_REJECTED = [
  "tourism=attraction",
  "tourism=gallery",
  "attraction=water_slide",
  "attraction=amusement_ride",
  "attraction=roller_coaster",
  "attraction=carousel",
] as const;

/**
 * Supporting features. Harvested in bulk, never a reason to go, but they decide a trip
 * for a family with a three-year-old: is there a toilet, can we grill, is there a bench.
 */
export const SUPPORTING: readonly Selector[] = [
  { kind: "playground",  filter: '["leisure"="playground"]',   anchor: false, payoff: ["rutschen"], note: "promoted to anchor only by NAME_ANCHOR_RE" },
  { kind: "toilets",     filter: '["amenity"="toilets"]',      anchor: false },
  { kind: "bbq",         filter: '["amenity"="bbq"]',          anchor: false, payoff: ["feuer"] },
  { kind: "picnic",      filter: '["tourism"="picnic_site"]',  anchor: false },
  { kind: "shelter",     filter: '["amenity"="shelter"]',      anchor: false },
  { kind: "viewpoint",   filter: '["tourism"="viewpoint"]',    anchor: false, payoff: ["aussicht"] },
  { kind: "spring",      filter: '["natural"="spring"]',       anchor: false, payoff: ["wasser"] },
  { kind: "peak",        filter: '["natural"="peak"]',         anchor: false, payoff: ["aussicht"] },
  { kind: "parking",     filter: '["amenity"="parking"]',      anchor: false },
  { kind: "restaurant",  filter: '["amenity"="restaurant"]',   anchor: false },
  { kind: "cafe",        filter: '["amenity"="cafe"]',         anchor: false },
  { kind: "firepit",     filter: '["leisure"="firepit"]',      anchor: false, payoff: ["feuer"] },
  { kind: "rock",        filter: '["natural"="rock"]',         anchor: false, payoff: ["klettern"] },
  { kind: "stone",       filter: '["natural"="stone"]',        anchor: false },
];

export const ALL_SELECTORS: readonly Selector[] = [...ANCHORS, ...SUPPORTING];

/**
 * What a default harvest fetches: the anchors, plus playgrounds.
 *
 * Playgrounds are not anchors — the swing set behind the village church is not worth a
 * drive, and `playgroundIsAnchor` is what decides which ones are. But leaving them out of
 * the default fetch meant that decision never got to run, and the forest playground is
 * precisely the kind of unpromoted place this project exists to find. The rest of
 * SUPPORTING stays out: across a 150 km box, parking and benches run to tens of thousands
 * of rows and are only ever useful within walking distance of an anchor.
 */
export const DEFAULT_HARVEST: readonly Selector[] = [
  ...ANCHORS,
  ...SUPPORTING.filter((s) => s.kind === "playground"),
];

/**
 * The name sweep — the single highest-yield query we run.
 *
 * German names announce what a place is. A way called "Walderlebnispfad" or
 * "Zwergenweg" is exactly the unpromoted, kid-shaped thing this project exists to find,
 * and no tag captures it. Matched against `name` across the whole bbox.
 */
export const NAME_ANCHOR_RE =
  /(erlebnispfad|walderlebnis|barfusspfad|barfusspark|lehrpfad|naturpfad|themenweg|wichtel|zwerg|maerchen|sagenweg|waldspielplatz|wasserspielplatz|abenteuerspielplatz|spielplatz am|grillstelle|grillhuette|grillplatz|aussichtsturm|burgruine|hoehle|wackelstein|felsenmeer|trimm.?dich|kneipp|wildgehege|wildpark|tierpark|schaubergwerk|besucherbergwerk|klettergarten|kletterwald|sommerrodel|baumkronen|planetenweg|skulpturenpfad)/;

/** Overpass regex form of the same sweep, applied to the raw (un-normalised) name. */
export const NAME_ANCHOR_OVERPASS =
  "Erlebnispfad|Walderlebnis|Barfußpfad|Barfusspfad|Barfußpark|Lehrpfad|Naturpfad|Themenweg|Wichtel|Zwerg|Märchen|Sagenweg|Waldspielplatz|Wasserspielplatz|Abenteuerspielplatz|Grillstelle|Grillhütte|Grillplatz|Aussichtsturm|Burgruine|Höhle|Wackelstein|Felsenmeer|Trimm-dich|Kneipp|Wildgehege|Wildpark|Tierpark|Schaubergwerk|Besucherbergwerk|Klettergarten|Kletterwald|Sommerrodel|Baumkronen|Planetenweg|Skulpturenpfad";

/**
 * The other half of the name sweep: what the object's own tags say it is.
 *
 * The sweep above is the highest-yield query in the project and it is also the only place
 * that promotes something to an anchor WITHOUT any tag vouching for it. A German name
 * announces what a place is — right up until the name belongs to a street, a Kita or a
 * shop. Every word in `NAME_ANCHOR_RE` has a namesake of that sort, counted across the
 * swept anchors on 2026-08-31: "Kneipp" names 98 roads and 2 shops, "Zwerg" names 46
 * kindergartens, "Höhle" names 45 roads — and every one of those was harvested as an
 * anchor. 45 of the 1 153 published outings were one of them,
 * and because none of them can ever earn an endorsement they sorted to the FRONT of
 * "Entdecken", which shows least-endorsed first: five of the first twenty cards.
 *
 * So this is the counterweight, and the only claim it makes is the one the mapper made.
 * `highway=residential` says "cars live here"; `amenity=kindergarten` says "this is a
 * nursery"; `shop=clothes` says "this is a shop". None of those is somewhere a family
 * turns up on a Saturday, whatever the sign on the corner says.
 *
 * WHAT IS DELIBERATELY ABSENT, because getting this wrong is the expensive direction —
 * every one of these was checked against the live rows before being left out:
 *
 *  - `path`, `footway`, `track`, `steps`, `cycleway`, `bridleway`, `pedestrian`. A way you
 *    walk for its own sake is exactly this project's subject matter: `Barfußpfad`,
 *    `Märchenpfad`, `Bacherlebnispfad`, `Dachshöhlerweg`, and the steps up to the
 *    Nebelhöhle. 13 published outings, all of them real. The discrimination this whole
 *    function turns on is a way you WALK versus a road that merely has a name.
 *  - `highway=service`. It looks like an alley and it is also how a Lehrpfad gets mapped
 *    when it is drivable: `Obstlehrpfad` and `Walderlebnispfad` are both `highway=service`,
 *    the second one `surface=fine_gravel, tracktype=grade2`. `service=alley` does not
 *    separate them either — the Obstlehrpfad carries it. Costs us `Im Zwergberg`.
 *  - `highway=emergency_access_point`. A forestry rescue point, named after the nearest
 *    landmark, and therefore SITTING ON one: five of the six published are a real
 *    Grillstelle or viewpoint with firepits, picnic sites and benches 20-60 m away, which
 *    is the outing. Refusing the class to catch the sixth ("südwestlich Nebelhöhle") is
 *    the wrong trade.
 *  - `amenity=parking`. A car park named `Besucherbergwerk` or `Wanderparkplatz
 *    Waldspielplatz` is frequently our only pointer to the thing it serves. That the
 *    OUTING ends up named after the car park is a naming defect, not an unvisitable place.
 *  - `shop=yes`, which asserts that something is sold and nothing about what the place is:
 *    both local rows are `Wildgehege Siegle` and `Das Kabinett des Herrn Hämmerle`. And
 *    `shop=no` / `office=no`, which assert the opposite of what this function reads a shop
 *    tag to mean.
 *  - `access`. Whether you MAY enter is a different question from what the thing IS, and
 *    `facts` already owns it (`NO_ACCESS` -> a `no_public_access` exclusion).
 *
 * Callers must apply this only where the NAME is the sole credential — see
 * `NAME_CREDENTIALLED_KINDS` below, the one list `cluster` and `cluster:repair` both read so
 * that they cannot drift apart. A POI whose anchorhood a real selector granted has better
 * evidence than its tags read in isolation: the `Siebenstern-Imkerei` is `tourism=museum`
 * AND `shop=farm`, and the museum is why it is here.
 */

/** Roads for cars. The path family is absent on purpose; see above. */
const CARRIAGEWAY: ReadonlySet<string> = new Set([
  "motorway",
  "motorway_link",
  "trunk",
  "trunk_link",
  "primary",
  "primary_link",
  "secondary",
  "secondary_link",
  "tertiary",
  "tertiary_link",
  "unclassified",
  "residential",
  "living_street",
  "road",
  "busway",
]);

/** Where a bus stops. Both tags are checked because the same post usually carries both. */
const TRANSPORT_STOP: ReadonlySet<string> = new Set(["platform", "stop_position", "station"]);

/**
 * Somewhere children are looked after, which is the opposite of somewhere you take yours.
 * `school` has no local row yet and is named anyway: it is the same assertion, it costs one
 * comparison, and the sweep word "Waldklassenzimmer" would land straight on one.
 */
const NOT_FOR_VISITORS: ReadonlySet<string> = new Set(["kindergarten", "childcare", "school"]);

/**
 * The kinds whose anchorhood rests on the NAME, and which therefore have to be read back
 * against `notADestination`.
 *
 * `named_feature` is the obvious one: no selector matched at all, so the sweep word is the
 * only credential the POI has. `playground` is the other, and it is easy to miss because it
 * looks tag-vouched. It is not: `leisure=playground` is a SUPPORTING selector, `anchor:
 * false`, and `harvest-osm` overrides that with `playgroundIsAnchor(tags, name)` — a name
 * regex plus an equipment count. So a playground is an anchor for exactly the same reason a
 * `named_feature` is, and `Waldkindergarten` is a nursery whatever the play equipment in the
 * garden says.
 *
 * The list is short because it was measured rather than reasoned. Across the 10 693 anchors
 * on 2026-09-01, `notADestination` refuses precisely three POIs that are neither
 * `named_feature` nor `playground`-kind — and every one of them is a place a family goes:
 * `Schloß Wurmlingen` (`amenity=school`), `Traktor Willi` (a theme park with
 * `shop=miniature`), `Kiosk am Itzelberger See` (a minigolf course with `shop=kiosk`).
 * Widening this set would throw those away to catch nothing. The three it does catch are all
 * `amenity=kindergarten` on a `leisure=playground`: a Kita's own garden, which is the worst
 * kind of dud — the family drives there and cannot go in.
 */
export const NAME_CREDENTIALLED_KINDS: ReadonlySet<string> = new Set([
  "named_feature",
  "playground",
]);

/**
 * Do this POI's own tags say it is not somewhere to go? Returns the tag that says so, so a
 * refusal can be reported as the evidence it is, or null to keep it.
 */
export function notADestination(tags: OsmTags): string | null {
  const highway = tags["highway"] ?? "";
  if (CARRIAGEWAY.has(highway)) return `highway=${highway}`;
  if (highway === "bus_stop") return "highway=bus_stop";

  const stop = tags["public_transport"] ?? "";
  if (TRANSPORT_STOP.has(stop)) return `public_transport=${stop}`;

  const amenity = tags["amenity"] ?? "";
  if (NOT_FOR_VISITORS.has(amenity)) return `amenity=${amenity}`;

  // `no` is the mapper asserting the OPPOSITE — there is no shop here, usually added to a
  // former or misattributed feature — so it must not be read as "this is a shop". A named
  // Grillhütte carrying `shop=no` would otherwise be refused, and by `cluster:repair` given
  // a permanent exclusion, on the strength of a tag saying there is nothing there.
  const shop = tags["shop"];
  if (shop && shop !== "yes" && shop !== "no") return `shop=${shop}`;

  const office = tags["office"];
  if (office && office !== "no") return `office=${office}`;

  return null;
}

/**
 * Payoff implied by a name, on the same evidence-only footing as tags: the word
 * "Wasserspielplatz" asserts water, it does not merely suggest it.
 */
//
// SHORT PARTS ARE BOUNDED, 2026-11-26. `bach`, `see`, `turm`, `fels`, `sand` and `sagen` are
// four or five letters and German hides them inside unrelated words: "Vogelbeo-bach-tungs-
// plattform" gave Schloss Kirchentellinsfurt `wasser`. Each now matches only as a whole word or
// as the HEAD of a compound — the last part, which is what the compound is ("Mühlbach",
// "Badesee", "Aussichtsturm") — or, for `fels` and `sagen`, as the FIRST part where that is
// still the meaning ("Felsenmeer", "Sagenweg"). Never mid-word.
//  - `bach` and `see` are no longer read on their own (review, same day): "Steinbach",
//    "Seebach" and "Haus am See" are villages, streets and houses, and `payoffFromName` has no
//    kind to tell them from water. Only the compounds that mean water play remain: Bachlauf,
//    Erlebnisbach, Planschbecken, Badesee, Baggersee, Seebad, Badeplatz. A real lake or stream
//    still earns `wasser` from its KIND. "Seeblick" is a view of a lake and was never read.
//    A NAME THAT IS A LAKE still says water: the LAST word a compound ending in -see or -teich
//    ("Bärensee", "Federsee", "Mühlteich"), and the `blautopf` (the one Karst spring by name).
//    The bare word "See" is not ("Haus am See"), nor is anything after it ("Seestraße").
//    There is no OSM water kind, so the name decides alone; a member kind is never consulted.
//  - `turm`: word-final, but not the word "Sturm", and not the towers nobody climbs for a view:
//    Wasserturm, Kirchturm, Uhrturm, Glockenturm, Pulverturm, Hungerturm.
//  - `fels`: not Felsenkeller, Felsenmühle, Felsenweg.
//  - `matsch` (a Matschanlage) is `buddeln`.
//  - `sand`: only the play compounds. A bare "Sand" is a field name or a village (Sandhausen).
// `brunnen`, `weiher`, `grill`, `rodel`, `rutsch` and `gehege` were left as they were: each is
// long or specific enough that no unrelated word containing it turned up in this review.
const NAME_PAYOFF: ReadonlyArray<readonly [RegExp, string]> = [
  [/wasserspielplatz|barfuss|kneipp|wasserfall|weiher|brunnen|bachlauf|erlebnisbach|planschbecken|badesee|baggersee|seebad|badeplatz|[a-z](see|teich)$|\bblautopf$/, "wasser"],
  [/hoehle|bergwerk|stollen|grotte/, "hoehle"],
  [/aussichtsturm|aussicht|panorama|(?<!\bs|wasser|kirch|uhr|glocken|pulver|hunger)turm\b/, "aussicht"],
  [/wildgehege|wildpark|tierpark|gehege/, "tiere"],
  [/klettern|kletterwald|klettergarten|\bfels(?!enkeller|enmuehle|enweg)|fels(en)?\b/, "klettern"],
  [/grill|feuerstelle|grillstelle/, "feuer"],
  [/spielplatz|rodel|rutsch/, "rutschen"],
  [/wichtel|zwerg|maerchen|\bsagen|versteck/, "verstecken"],
  [/sandkasten|sandspiel|sandstrand|buddel|matsch/, "buddeln"],
  // A Freilichtmuseum is a village of open historic buildings a child walks into and
  // through. That is the same thing we already assert of a ruin (`klettern`, `verstecken`)
  // and of an archaeological site (`verstecken`) — a structure you are inside rather than
  // in front of — so it gets the same tag rather than a new one. Only the compound heads
  // that mean it: `museumsdorf` and `bauernhausmuseum` name open-air sites, `dorfmuseum`
  // does not (it is usually two rooms above the Rathaus).
  [/freilichtmuseum|freilandmuseum|museumsdorf|bauernhausmuseum|bauernhofmuseum/, "verstecken"],
  // The German for "you may touch this". A Mitmachmuseum, an Erlebnismuseum and a
  // Kindermuseum each state in their own name that doing is the point, which is exactly the
  // footing `wasserspielplatz` stands on. Brand names of the same kind of place —
  // experimenta, Forscherfabrik, Entdeckerwelt — are deliberately NOT here: deriving a fact
  // from a proper noun is the "Waldsee" mistake, and the two local ones are tagged
  // `museum=children` anyway, which is real evidence.
  [/mitmachmuseum|erlebnismuseum|kindermuseum/, "spielen"],
  // Machines big enough to stand next to. German museum names state their subject plainly,
  // so this is the same footing "Wasserspielplatz" stands on — but the compounds bite, and
  // every token here was run against all 9 509 named anchor POIs (7 207 distinct names) and
  // every outing name on 2026-09-01 before it was allowed in. What SHIPPED, as anchor POIs
  // matched / false positives among them: `traktor` 1/0 (Traktor Willi), `oldtimer` 4/0,
  // `eisenbahn` 29/0 across 11 distinct names (five of them a Modelleisenbahn — the one
  // thing in this list a one-year-old can also watch), `strassenbahn` 1/0, `dampflok` 1/0,
  // `automuseum` 3/0, `autosammlung` 1/0, `fahrzeug` 3/0, `feuerwehr` 9/0 across 3 names,
  // `luftfahrt` 2/0, `technik` 6/0 (Landtechnik-Museum, Technikmuseum Alte Säge,
  // Mühlentechnik, Technikforum Backnang, Technik Museum St. Georgen, and the LA8).
  //
  // The mills were added a day later, because the household had asked about them by name and
  // the first pass only caught the one called `Mühlentechnik`. A working mill is a building
  // full of gears, shafts and a water wheel, which is the same proposition as the sawmill in
  // `Technikmuseum Alte Säge` and not the same one as a vitrine. `\b` before
  // `muehlenmuseum` is the whole rule and it is load-bearing: unbounded it also takes
  // `Kaffeemühlenmuseum` — a collection of coffee GRINDERS, 54 minutes away and a room of
  // vitrines by any reading — and `Fasnet- und Ölmühlenmuseum`, which is half carnival masks.
  // Bounded it matches the three plain `Mühlenmuseum`s and nothing else, which is the same
  // compound-head discrimination `museumsdorf` versus `dorfmuseum` already turns on above.
  // `museumsmuehle` is the same word the other way round; its one bearer (Bonndorf,
  // `man_made=watermill`) is at 107 minutes and so it changes nothing today, kept for the
  // reason `hands_on` is kept — the tag that answers the question should be read when it
  // appears, not worked around.
  //
  // What was MEASURED AND REFUSED, because the brief's warning about German compounds was
  // right about all four:
  //  - `auto`: 6 true against 5 false, and two of the false ones are caves — "Blautopf" and
  //    "Blautopfhöhle" both contain it, as do "Kugelautomat", "Musikautomatenmuseum" and
  //    "Alte Autobahn". Hence the two literal compound heads instead.
  //  - `motorrad`: 0 true, 1 false — the region's only match is "Grillhütte Motorradfreunde
  //    Schechingen", a barbecue hut belonging to a bike club. The Zündapp-Museum comes in on
  //    `museum=motorcycle` instead, which is the mapper's assertion rather than ours.
  //  - `flug`: "Pflugfelder Torhaus" and "Alter Flugplatz" (a nature reserve on a former
  //    airfield, no aircraft) against one archaeological "Flugzeughalle". `luftfahrt` names
  //    the two real aircraft museums with nothing else attached.
  //  - `dampf` on its own: "Dampfloch" is a cave and
  //    "Magellan-Dampfschiffahrtsente" is a duck. `dampflok` is the household's own "steam
  //    machines" and catches neither.
  // `landmaschinen`, `lokomotive`, `dampfmaschine`, `bulldog`, `schlepper`, `automobil`,
  // `museumsbahn` and `lokschuppen` all have zero hits in range and are left out rather than
  // written on spec — the same rule the selector list follows.
  [
    /traktor|oldtimer|eisenbahn|strassenbahn|dampflok|automuseum|autosammlung|fahrzeug|feuerwehr|luftfahrt|technik|\bmuehlenmuseum|museumsmuehle/,
    "technik",
  ],
];

/**
 * Museum subtypes that name the machines, and are therefore evidence for `technik`.
 *
 * A substring test rather than equality, because the tag is genuinely multi-valued in this
 * region: "history;technology", "transport;technology", "motorcycle;technology". See the
 * long note on `payoffFromTags` for what is in here, and for why `technology` is not.
 */
const MACHINE_SUBTYPE_RE =
  /railway|transport|oldtimer|motorcycle|bicycle|aerospace|aviation/;

/**
 * Payoff asserted by the upstream tags themselves, for the cases a single selector cannot
 * express because one OSM kind covers wildly different places.
 *
 * `tourism=museum` is the whole reason this exists. Nine hundred of them stand in range and
 * the tag says nothing about whether a child does anything; only the subtype does, and only
 * sometimes. What the region actually offers, counted: `museum=open_air` 7, `museum=children`
 * 2, `museum=history` 64, `museum=local` 30, `museum=art` 20 — and `hands_on`, which is the
 * tag purpose-built for this question, is used **zero** times. So the tags settle it for nine
 * museums out of nine hundred, the names settle a couple of dozen more (see NAME_PAYOFF), and
 * the remaining eight hundred and something honestly have no payoff we can demonstrate.
 * Those become `look_at_only`, which is the correct answer and not a gap.
 *
 * `hands_on` is checked anyway despite being unused locally: it costs one comparison, it is
 * the tag that directly answers the question, and the day a mapper adds it we want it read
 * rather than a rule written to work around its absence.
 *
 * What is deliberately NOT derived here: `hoehle` from `museum=mining`. Both local mining
 * museums are walk-in show mines, but the tag does not say so — a Bergbaumuseum can equally
 * be a building full of helmets and lamps — and what actually establishes it is the NAME
 * ("Besucherbergwerk", "Silberbergwerk … Stollen"), which `payoffFromName` already reads on
 * better evidence. Two rules for one fact, one of which is guessing, is worse than one.
 *
 * ---------------------------------------------------------------------- machines, 2026-09-01
 *
 * The household: "museums with cars/tractor etc is something a kid would be interested in as
 * well. same for steam machines etc." So the subtype is read a second time, for `technik`.
 *
 * The values below are the ones the corpus actually carries. Counted as museum-ish outings
 * in range on 2026-09-01: `railway` 6, `transport` 5, `technology` 8, `open_air` 6,
 * `oldtimer` 1, `motorcycle` 1, `bicycle` 1, `aerospace` 1, `aviation` 1, `children` 2 — and
 * 405 of the 526 whose museum POI carries no subtype at all. `automobile`, `car` and
 * `agriculture` were on the shortlist and appear nowhere in range, so they are not written
 * on spec, exactly as the selector list refuses to name a kind nothing harvests.
 *
 * `technology` IS IN THE CORPUS AND IS STILL REFUSED, which is the one judgement here worth
 * arguing with. Its eight local rows are Porsche, Mercedes and Zündapp — all three of which
 * carry `transport` or `motorcycle` as well, so nothing is lost — the Oldtimermuseum
 * Zollernalb, whose NAME says oldtimer, and then the Industriemagazin behind the
 * Antoniterhaus Reutlingen, the Obstbaumuseum in Glems, RetroGames Karlsruhe and the
 * Computermuseum der Informatik. `technology` is OSM's word for "somebody made something
 * here", and it cannot tell a hall of locomotives from a fruit-growing collection or a rack
 * of home computers. ADR 0002: a rule that cannot tell two cases apart declines both. It
 * buys us nothing and costs us four wrong cards, so it is out; every machine museum it would
 * have caught is caught by a subtype or a name that says WHICH machines.
 *
 * `mining` stays out for its old reason, unchanged.
 */
export function payoffFromTags(tags: OsmTags): string[] {
  const out = new Set<string>();

  // The mapper stating outright that visitors may touch and operate the exhibits.
  const handsOn = tags["hands_on"];
  if (handsOn === "yes" || handsOn === "only") out.add("spielen");

  // `museum` is occasionally multi-valued ("history;technology"), so substrings, not equality.
  const subtype = `${tags["museum"] ?? ""};${tags["museum:type"] ?? ""}`.toLowerCase();
  if (subtype.includes("open_air")) out.add("verstecken");
  if (subtype.includes("children")) out.add("spielen");
  if (MACHINE_SUBTYPE_RE.test(subtype)) out.add("technik");

  return [...out];
}


/**
 * Kinds whose definition is a building, and kinds that cannot be inside one.
 *
 * This is the evidence behind `outing_facts.indoor` (migration 0009) and it is the same
 * move `KIND_PAYOFF` makes: our own taxonomy name is itself a source assertion, because a
 * selector only ever applies it when an upstream tag matched. `tourism=museum` means the
 * mapper called this place a museum, and a museum is a building unless something says
 * otherwise — which `museum=open_air` and a Freilicht- name both do, and both outrank this.
 *
 * The open-air list is short and closed on purpose. It holds only kinds that cannot be under
 * a roof by their own definition; everything not named in either list stays NULL, because
 * "probably outdoors, nobody checked" is not a fact.
 */
export const INDOOR_KINDS: ReadonlySet<string> = new Set([
  "museum",
  "aquarium",
  "planetarium",
  "trampoline",
]);

export const OPEN_AIR_KINDS: ReadonlySet<string> = new Set([
  "cave",
  "waterfall",
  "playground",
  "viewpoint",
  "peak",
  "spring",
  "disc_golf",
  "toboggan",
  "swimming",
  "nature_res",
  "maze",
  "climb_park",
]);

/** Names that say the museum is out of doors, and therefore not a wet-Saturday answer. */
export const OPEN_AIR_NAME_RE =
  /(freilicht|freiland|museumsdorf|bauernhausmuseum|bauernhofmuseum|freilichtanlage|geschichtsgarten|schaugarten)/;

/**
 * Names that say, in German, "there is nothing here any more".
 *
 * A German heritage register records where a castle *stood*. "Abgegangene Burg X",
 * "Burgstall Y", "Wüstung Z" are sites where nothing is visible above ground — often a
 * bump in a field on private land. They are real historical records and useless family
 * outings, and inferring `klettern` from kind=castle for one is exactly the fabrication
 * ADR 0002 forbids: the evidence says the castle is gone.
 *
 * `geschlossen` joins them for the same reason one step removed: the building is still
 * standing, but the mapper has put "shut" in the name, and a family that drives there cannot
 * go in. It is exact rather than `geschlossen\w*` and word-bounded on both sides on purpose,
 * because "Schloss" is a castle: across the whole corpus on 2026-09-01 exactly two names
 * contain the substring "geschloss", and one of them is the ruin "Längeschloss". Bounded, it
 * matches one POI and one outing — "Automuseum (geschlossen)", 18 minutes away, which
 * `technik` would otherwise have published.
 *
 * `^ehem` is the ABBREVIATION, and the anchor is the entire rule. `ehemalig\w*` never
 * matched "ehem.", which is how three published cards inside the hour survived a gate meant
 * to stop exactly them: "Ehem. Schloss Hagelloch" (27 min), "ehem. Burg Baldelau" (32 min)
 * and "ehem. Schloß Ehestetten" (33 min). This rule reaches two of the three. The third,
 * outing 1749, is a row `cluster` can no longer see: its anchor POI 164 was claimed as a
 * payoff member of the `Eichholz` cluster, so it is never re-seeded and never re-derived —
 * the orphaning hazard `primacy` in `cluster.ts` warns about, 184 rows region-wide and 51 of
 * them still in the deck. Fixing that is not this rule's job and is not in this change.
 * Counted over every POI and outing name on
 * 2026-09-01, the bare token appears 71 times and nothing else in the corpus begins "ehem" —
 * only "ehemalige" 96, "ehemaliger" 21, "ehemaliges" 21, "ehemaligen" 7 and "ehemals" 2.
 *
 * 61 of those 71 LEAD the name and 10 do not, and the split is the meaning. Leading, it says
 * the thing itself is former: "ehem. Burg Baldelau", "Ehem. Erlebnistierpark Jägerhof".
 * Trailing or parenthetical, it almost always names a PREVIOUS IDENTITY of something that is
 * still standing, and four of the six non-leading anchors are a thing you can still walk to:
 * "Württembergisches Psychiatriemuseum (ehem. Friedhofskapelle)" is an open museum in a
 * former chapel, "Tor und Reste der Ummauerung des ehem. Schlossgartens" is a gate that is
 * there, "Teilstück der ehem. Kapuzinerklostermauer" is a wall, and "Holzstele zur ehem.
 * Wasserburg Rohr" is a marker post donating `verstecken` to a published card at 34 minutes.
 * Unanchored, this token would have refused all four. The anchor costs two genuinely vanished
 * sites — "Altenberg (ehem. Burg)" and "Adelssitz Illerbachen (ehem.)" — both beyond the hour.
 *
 * "ehemals" is deliberately absent, and it is why this is `^ehem` and not `ehemal\w*`. Its
 * single bearer is "Ferdinandstollen (ehemals Grube Straßburgerin)": the adit is real and
 * "ehemals" introduces the name it used to have.
 */
export const VANISHED_RE =
  /\b(abgegangen\w*|burgstall|burgrest|wuestung|ehemalig\w*|^ehem\b|verschwunden\w*|nicht erhalten|geschlossen)\b/;

export const isVanished = (normalisedName: string): boolean => VANISHED_RE.test(normalisedName);

/**
 * The same claim in the tags rather than in the name: shut, with nothing said about opening.
 *
 * This is deliberately NOT a general "is it open today" rule — that is a real feature, it
 * belongs in `facts` next to `opening_hours`, and it would have to reason about far more
 * than a regex. All this does is let `payoffFor` treat a place whose own mapper says the
 * doors are shut indefinitely the way it already treats a vanished one: it donates no
 * payoff, so it cannot publish. It is read there rather than in `payoffFromTags` because
 * the row that forced it — the Eisenbahn-Erlebniswelt Horb, "Museum bis auf weiteres
 * Geschlossen", 51 minutes away — earns its payoff from its NAME, not from its subtype, and
 * a gate on one of the two evidence paths would have let it through the other.
 *
 * A PERMANENCE word is required within 60 characters, and that requirement is the whole
 * rule. Bare "geschlossen" is worthless: of the 31 places in the corpus that write it into a
 * `note`, `description` or `opening_hours`, 16 mean "im Winter", "montags", "an Regentagen"
 * or "während der Sommerferien" — a place that is open, just not now. Requiring the
 * permanence word separates them cleanly: 15 matches on 2026-09-01, all of them genuinely
 * shut with no reopening stated, and no seasonal one among them. Nine are anchors: Museum
 * Ulm, Badisches Landesmuseum, Glockenmuseum Herrenberg, Museum Anthon, Hermann-Hesse-Museum,
 * Heimatmuseum Tuningen, Eisenbahn-Erlebniswelt Horb, the Himmelsstürmer tower and the
 * Ehemaliges Hallenbad. Only the Horb one has a payoff to lose.
 *
 * "vorübergehend" was in the list and was measured out again: it is the one permanence word
 * German also uses for a weekday, and "vorübergehend Dienstag geschlossen" (Gasthaus Linde)
 * is a restaurant that opens on Wednesday. It cost two rows, neither an anchor.
 */
const SHUT_INDEFINITELY_RE =
  /(dauerhaft|bis auf weiteres|auf unbestimmte zeit|voraussichtlich|temporaer|momentan|derzeit|zurzeit|wegen (umbau|renovierung|sanierung|baumassnahmen|reparatur))[a-z0-9 ]{0,60}geschlossen/;

/** The tags a mapper writes prose into. `opening_hours` because four of the nine use it. */
const CLOSURE_FIELDS = ["note", "description", "description:de", "opening_hours"] as const;

export function saysShutIndefinitely(tags: OsmTags): boolean {
  return CLOSURE_FIELDS.some((f) => {
    const value = tags[f];
    return typeof value === "string" && SHUT_INDEFINITELY_RE.test(normalizeName(value));
  });
}

export function payoffFromName(normalisedName: string): string[] {
  const out = new Set<string>();
  for (const [re, tag] of NAME_PAYOFF) if (re.test(normalisedName)) out.add(tag);
  return [...out];
}

/**
 * Is this playground worth a drive, or is it the swing set behind the village church?
 *
 * Evidence, not guesswork: a name that says "Wald"/"Wasser"/"Abenteuer", or enough tagged
 * play equipment that somebody clearly cared. Everything else stays supporting and is only
 * ever seen attached to a real anchor.
 */
export function playgroundIsAnchor(tags: OsmTags, normalisedName: string): boolean {
  if (NAME_ANCHOR_RE.test(normalisedName)) return true;
  if (/wald|wasser|abenteuer|natur/.test(normalisedName)) return true;
  const equipment = Object.keys(tags).filter((k) => k.startsWith("playground:")).length;
  return equipment >= 4;
}
