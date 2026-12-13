import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_SELECTORS,
  CONSIDERED_AND_REJECTED,
  DEFAULT_HARVEST,
  INDOOR_KINDS,
  NAME_CREDENTIALLED_KINDS,
  isVanished,
  notADestination,
  OPEN_AIR_KINDS,
  OPEN_AIR_NAME_RE,
  type OsmTags,
  payoffFromName,
  payoffFromTags,
  saysShutIndefinitely,
  SUPPORTING,
} from "./taxonomy.ts";

/**
 * The museum rules, which exist to be conservative and are therefore mostly tested by what
 * they refuse.
 *
 * Nine hundred museums stand in the harvest box and the great majority of them are, for a
 * one-, three- and six-year-old, a room of vitrines. Marking those `look_at_only` is the
 * point rather than a shortfall, so most of what follows asserts that nothing was invented.
 */

test("payoffFromTags reads the tags that actually assert doing", () => {
  assert.deepEqual(payoffFromTags({ hands_on: "yes" }), ["spielen"]);
  assert.deepEqual(payoffFromTags({ museum: "children" }), ["spielen"]);
  assert.deepEqual(payoffFromTags({ museum: "open_air" }), ["verstecken"]);
  // Multi-valued subtypes are real in this region ("history;technology"), so it is a
  // substring test rather than equality.
  assert.deepEqual(payoffFromTags({ museum: "open_air;history" }), ["verstecken"]);
  assert.deepEqual(payoffFromTags({ "museum:type": "open_air" }), ["verstecken"]);
});

test("payoffFromTags asserts nothing about an ordinary museum", () => {
  // These five subtypes cover 121 of the 200-odd museums here that carry one at all, and
  // none of them says a child does anything. NULL — no payoff, hence look-at-only — is the
  // correct answer, not a gap to be filled by a rule that sounds plausible (ADR 0002).
  for (const museum of ["history", "local", "art", "person", "nature"]) {
    assert.deepEqual(payoffFromTags({ museum }), [], `museum=${museum} asserts no payoff`);
  }
  assert.deepEqual(payoffFromTags({}), []);
  assert.deepEqual(payoffFromTags({ tourism: "museum", building: "yes" }), []);
});

test("a mining museum gets no cave payoff from its subtype", () => {
  // Both local ones happen to be walk-in show mines, but `museum=mining` does not say so —
  // a Bergbaumuseum is as often a building full of helmets. What establishes it is the name,
  // and payoffFromName reads that on better evidence.
  assert.deepEqual(payoffFromTags({ museum: "mining" }), []);
  assert.ok(payoffFromName("besucherbergwerk tiefer stollen").includes("hoehle"));
});

test("museum names that announce what happens inside", () => {
  assert.ok(payoffFromName("freilichtmuseum beuren").includes("verstecken"));
  assert.ok(payoffFromName("hohenloher freilandmuseum").includes("verstecken"));
  assert.ok(payoffFromName("oberschwaebisches museumsdorf kuernbach").includes("verstecken"));
  assert.ok(payoffFromName("mitmachmuseum").includes("spielen"));
  assert.ok(payoffFromName("kindermuseum junges schloss").includes("spielen"));

  // A brand name is not evidence. Both of these are real hands-on science centres in range
  // and both are tagged museum=children, which is what we read instead — deriving a fact
  // from a proper noun is the mistake the "Waldsee" rule was rewritten to avoid.
  assert.deepEqual(payoffFromName("forscherfabrik schorndorf"), []);
  assert.deepEqual(payoffFromName("experimenta"), []);
  // An ordinary local museum stays silent.
  assert.deepEqual(payoffFromName("stadtmuseum"), []);
});

test("indoor and open-air kind lists do not overlap and stay closed", () => {
  for (const kind of INDOOR_KINDS) {
    assert.ok(!OPEN_AIR_KINDS.has(kind), `${kind} cannot be both`);
  }
  // Every kind named in either list must be a kind something actually harvests, or the rule
  // silently applies to nothing.
  const harvested = new Set(ALL_SELECTORS.map((s) => s.kind));
  for (const kind of [...INDOOR_KINDS, ...OPEN_AIR_KINDS]) {
    assert.ok(harvested.has(kind), `${kind} is not a kind any selector produces`);
  }
});

test("a Freilichtmuseum name is recognised as open air", () => {
  assert.ok(OPEN_AIR_NAME_RE.test("freilichtmuseum beuren"));
  assert.ok(OPEN_AIR_NAME_RE.test("bauernhausmuseum wolfegg"));
  assert.ok(!OPEN_AIR_NAME_RE.test("stadtmuseum"));
  assert.ok(!OPEN_AIR_NAME_RE.test("naturkundemuseum"));
});

test("the indoor kinds are harvested by default, or none of this runs", () => {
  const defaults = new Set(DEFAULT_HARVEST.map((s) => s.kind));
  for (const kind of INDOOR_KINDS) {
    assert.ok(defaults.has(kind), `${kind} is not in DEFAULT_HARVEST and would never arrive`);
  }
});

/**
 * A tripwire for the selectors that were measured and refused.
 *
 * Each of these looks like an obvious omission — `tourism=attraction` most of all, since the
 * name promises exactly what this app is for — and the counts that justify refusing them
 * cost an afternoon of Overpass queries to establish. The reasoning is in the comment beside
 * CONSIDERED_AND_REJECTED; this stops one being added back without reading it.
 */
test("the measured-and-refused selectors stay out of the taxonomy", () => {
  const filters = ALL_SELECTORS.map((s) => s.filter).join(" ");
  for (const rejected of CONSIDERED_AND_REJECTED) {
    const [key, value] = rejected.split("=");
    assert.ok(
      !filters.includes(`["${key}"="${value}"]`),
      `${rejected} was measured and refused — see CONSIDERED_AND_REJECTED before re-adding it`,
    );
  }
});

/**
 * `notADestination`, tested from both directions with the rows that provoked it.
 *
 * The name sweep is the only route to anchorhood no tag vouches for, so the tag has to be
 * allowed to overrule the name — and the whole difficulty is that half these names are
 * genuinely this project's subject matter under a different `highway` value. A Kneipp trail
 * and a street called Sebastian-Kneipp-Weg are the same eleven letters.
 *
 * The KEEP half matters more than the refuse half. A wrongly refused outing becomes a HARD
 * exclusion (ADR 0004) that never reopens, so a false positive here is permanent and a false
 * negative is one dull card.
 */

/** Real published anchors, with the tags the harvest actually stored. */
const REFUSED_ANCHORS: ReadonlyArray<readonly [string, OsmTags, string]> = [
  // `Weg` in a German street name is just a street. This one is asphalt, lit, 30 km/h.
  ["Sebastian-Kneipp-Weg", { highway: "residential", name: "Sebastian-Kneipp-Weg" }, "highway=residential"],
  ["Nebelhöhlestraße", { highway: "residential", maxspeed: "30" }, "highway=residential"],
  ["Nebelhöhlenstraße", { highway: "unclassified", maxspeed: "100" }, "highway=unclassified"],
  ["Wildparkstraße", { highway: "trunk", motorroad: "yes" }, "highway=trunk"],
  ["Kneippweg", { highway: "living_street", oneway: "yes" }, "highway=living_street"],
  ["Heroldstatt, Sontheimer Höhle", { highway: "bus_stop", public_transport: "platform" }, "highway=bus_stop"],
  ["Kindergruppen Zwergenreich e.V.", { amenity: "childcare" }, "amenity=childcare"],
  ["Waldkindergarten Wurzelzwerge", { amenity: "kindergarten", education: "kindergarten" }, "amenity=kindergarten"],
  ["Zwergenwäldchen", { shop: "clothes", second_hand: "yes" }, "shop=clothes"],
  ["Kneipp-Verein Schorndorf e. V.", { office: "association" }, "office=association"],
];

test("notADestination refuses a road, a Kita, a bus stop and a shop", () => {
  for (const [name, tags, expected] of REFUSED_ANCHORS) {
    assert.equal(notADestination(tags), expected, `${name} should be refused`);
  }
});

/**
 * Every one of these is a real published outing that a coarser suspect-by-tag list flagged
 * and would have thrown away. They are the reason the path family is not in CARRIAGEWAY.
 */
const KEPT_ANCHORS: ReadonlyArray<readonly [string, OsmTags]> = [
  ["Barfußpfad", { highway: "path", leisure: "barefoot", surface: "ground" }],
  ["Märchenpfad", { highway: "path" }],
  ["Bacherlebnispfad", { highway: "path" }],
  ["Nebelhöhlenweg", { highway: "footway" }],
  ["Nebelhöhlenweg (die Treppe)", { highway: "steps" }],
  ["Dachshöhlerweg", { highway: "track" }],
  ["Zwergweg", { highway: "track" }],
  // A forestry rescue point named after what it stands next to. Five of the six published
  // sit on a real Grillstelle with firepits and picnic sites 20-60 m away.
  ["Grillstelle Jungviehweide West", { highway: "emergency_access_point", emergency: "access_point" }],
  // A Lehrpfad drivable enough to be mapped as a service road; `service=alley` does not
  // separate it from an actual alley either.
  ["Obstlehrpfad", { highway: "service", service: "alley", surface: "asphalt" }],
  ["Walderlebnispfad", { highway: "service", surface: "fine_gravel", tracktype: "grade2" }],
  // Frequently our only pointer to the thing it serves.
  ["Parkplatz Naturerlebnispfad Häulesrain", { amenity: "parking", parking: "surface" }],
  // "There is a shop" says nothing about what the place is. Both local rows are a
  // Wildgehege and a one-man museum.
  ["Wildgehege Siegle", { shop: "yes" }],
  // `no` is the mapper saying there is NO shop here, which is the opposite of what a shop
  // tag is read to mean; a Grillhuette carrying it must not be refused.
  ["Grillhuette with shop=no", { shop: "no", building: "hut" }],
  ["a former office", { office: "no" }],
  // Whether you may enter is `facts`'s question, not this one's.
  ["a fenced private meadow", { access: "private" }],
  ["a Grillstelle", { amenity: "bbq", fireplace: "yes" }],
  ["a cave mouth", { natural: "cave_entrance" }],
];

test("notADestination keeps a way you walk for its own sake", () => {
  for (const [name, tags] of KEPT_ANCHORS) {
    assert.equal(notADestination(tags), null, `${name} should be kept`);
  }
  assert.equal(notADestination({}), null);
});

/**
 * The list that decides where `notADestination` is allowed to overrule a selector.
 *
 * It is short because it was measured: across the 10 693 anchors held on 2026-09-01,
 * widening it beyond these two kinds refuses nothing but places a family actually goes —
 * `Schloss Wurmlingen` (a Schloss housing a school), `Traktor Willi` (a theme park with a
 * miniature shop), `Kiosk am Itzelberger See` (a minigolf course), the `Siebenstern-Imkerei`
 * (a museum with a farm shop). Adding a kind here is a decision to throw those away.
 */
test("only the kinds whose anchorhood rests on the name may be overruled by a tag", () => {
  assert.deepEqual([...NAME_CREDENTIALLED_KINDS].sort(), ["named_feature", "playground"]);
  // `playground` is the non-obvious member and the whole reason the list exists: the
  // selector says `anchor: false`, so a name and an equipment count are what promoted it.
  const playground = SUPPORTING.find((s) => s.kind === "playground")!;
  assert.equal(playground.anchor, false);
  // Every kind here except the name sweep's placeholder must be a kind a selector produces,
  // or the guard silently applies to nothing.
  const harvested = new Set(ALL_SELECTORS.map((s) => s.kind));
  for (const kind of NAME_CREDENTIALLED_KINDS) {
    if (kind === "named_feature") continue;
    assert.ok(harvested.has(kind), `${kind} is not a kind any selector produces`);
  }
});

/**
 * The `look_at_only` half of the same defect: `SUPPORTING` states these payoffs and
 * `cluster` reads the table, so removing one here silently un-publishes a corpus of
 * playgrounds. See `KIND_PAYOFF` in `cluster.ts`.
 */
test("the supporting kinds that state a payoff keep stating it", () => {
  const payoffOf = (kind: string): readonly string[] =>
    SUPPORTING.find((s) => s.kind === kind)?.payoff ?? [];
  assert.deepEqual(payoffOf("playground"), ["rutschen"]);
  assert.deepEqual(payoffOf("bbq"), ["feuer"]);
});

/**
 * `technik`, and mostly what it refuses.
 *
 * The household asked for "museums with cars/tractor etc … same for steam machines etc.",
 * which is a statement of taste and not a licence to guess. Every assertion below was
 * measured against the live corpus on 2026-09-01 before it was written; the refusals are
 * the half that keeps a wrong card off a Saturday.
 */

test("a museum subtype that names the machines asserts technik", () => {
  for (const museum of ["railway", "transport", "oldtimer", "motorcycle", "bicycle", "aerospace", "aviation"]) {
    assert.deepEqual(payoffFromTags({ museum }), ["technik"], `museum=${museum}`);
  }
  // Multi-valued and `museum:type` are both real here: Porsche is "transport"+"technology",
  // Zündapp is "motorcycle"+"technology".
  assert.deepEqual(payoffFromTags({ museum: "transport", "museum:type": "technology" }), ["technik"]);
  assert.deepEqual(payoffFromTags({ "museum:type": "railway" }), ["technik"]);
});

test("museum=technology is in the corpus and is still refused", () => {
  // Its six local rows are Porsche, Mercedes and Zündapp — all of which carry `transport` or
  // `motorcycle` as well, so nothing is lost — the Oldtimermuseum Zollernalb, whose NAME says
  // so, and then the Industriemagazin Reutlingen, the Obstbaumuseum Glems, RetroGames
  // Karlsruhe and the Computermuseum der Informatik. The tag cannot tell a hall of
  // locomotives from a fruit-growing collection, so under ADR 0002 it declines both.
  assert.deepEqual(payoffFromTags({ museum: "technology" }), []);
  assert.deepEqual(payoffFromTags({ museum: "history;technology" }), []);
  // And the subtypes that were on the shortlist but appear nowhere in range are not written
  // on spec, so they must keep asserting nothing.
  for (const museum of ["automobile", "car", "agriculture"]) {
    assert.deepEqual(payoffFromTags({ museum }), [], `museum=${museum} is not in the corpus`);
  }
  // An ordinary museum is unaffected by any of this.
  for (const museum of ["history", "local", "art", "person", "nature", "toys"]) {
    assert.deepEqual(payoffFromTags({ museum }), [], `museum=${museum}`);
  }
});

test("museum names that announce the machines, and the compounds that only look like it", () => {
  for (const name of [
    "traktor willi",
    "oldtimermuseum zollernalb",
    "eisenbahnmuseum",
    "modelleisenbahn",
    "eisenbahnlehrpfad",
    "strassenbahnmuseum stuttgart",
    "deutsches dampflok und modelleisenbahnmuseum",
    "automuseum",
    "autosammlung steim",
    "fahrzeugmuseum marxzell",
    "feuerwehrmuseum",
    "internationales luftfahrtmuseum",
    "technikmuseum alte saege",
    "landtechnik museum",
    "muehlenmuseum",
    "museumsmuehle",
  ]) {
    assert.ok(payoffFromName(name).includes("technik"), `${name} asserts technik`);
  }

  // The mill boundary, which is the only `` in NAME_PAYOFF and earns it twice over.
  // Unbounded, `muehlenmuseum` also takes a museum of coffee GRINDERS at 54 minutes and a
  // half-carnival collection; and `muehle` on its own is 75 names in this corpus, nearly all
  // of them a farmhouse, a hamlet or a Grillplatz named after one.
  assert.ok(!payoffFromName("kaffeemuehlenmuseum").includes("technik"));
  assert.ok(!payoffFromName("fasnet und oelmuehlenmuseum").includes("technik"));
  for (const name of ["stadtmuehle", "lochmuehle", "teufelsmuehle", "siebenmuehlental", "grillplatz muehle"]) {
    assert.ok(!payoffFromName(name).includes("technik"), `${name} is a place name, not a machine`);
  }

  // The four tokens measured out again, each with the real corpus name that killed it.
  // `auto`: 6 true against 5 false, two of them caves.
  for (const name of ["blautopf", "blautopfhoehle", "kugelautomat walderlebnispfad gingen", "alte autobahn"]) {
    assert.ok(!payoffFromName(name).includes("technik"), `${name} is not about cars`);
  }
  // `motorrad`: the region's only match is a barbecue hut belonging to a bike club.
  assert.ok(!payoffFromName("grillhuette motorradfreunde schechingen").includes("technik"));
  // `flug`: a torhaus and a nature reserve on a former airfield.
  assert.ok(!payoffFromName("pflugfelder torhaus").includes("technik"));
  assert.ok(!payoffFromName("alter flugplatz").includes("technik"));
  // `dampf` on its own: a cave and a duck.
  assert.ok(!payoffFromName("dampfloch").includes("technik"));
  // And an ordinary museum still says nothing at all.
  assert.deepEqual(payoffFromName("stadtmuseum"), []);
});

test("a museum that says in its own name that it is shut is treated as vanished", () => {
  assert.ok(isVanished("automuseum geschlossen"));
  // Word-bounded on purpose: "Schloss" is a castle. This is the one name in the corpus that
  // contains the substring and is not shut.
  assert.ok(!isVanished("laengeschloss"));
  assert.ok(!isVanished("schloss herrenberg"));
  // The rules that were already there still hold.
  assert.ok(isVanished("ehemaliges schloss"));
  assert.ok(isVanished("burgstall schlossbuckel"));
});

/**
 * `ehemalig\w*` never matched the abbreviation, and mappers write the abbreviation.
 *
 * Measured over all 9 509 named anchors: `^ehem` matches 43 names and no others, and all
 * 43 are a mapper writing "ehem." as the first word of a record of something that used to be
 * there — 30 vanished castles, but also `ehem. A81 bzw. RAB 39`, `Ehem. Steinbruch`,
 * `Ehem. Erlebnistierpark Jägerhof` and `ehem. Aussichtsturm`, the last two of which were
 * claiming `tiere` and `aussicht` at a closed animal park and a tower that is not there.
 *
 * Unanchored `ehem` was rejected on the same measurement. Six anchors carry the token
 * somewhere other than the front and four of them are things that still stand: the
 * `Holzstele zur ehem. Wasserburg Rohr` is a wooden marker post you can walk to, `Tor und
 * Reste der Ummauerung des ehem. Schlossgartens` is a gate, and the `Württembergisches
 * Psychiatriemuseum (ehem. Friedhofskapelle)` is an open museum. Mid-string, the word
 * describes what the thing used to be, not whether it is there.
 */
test("the abbreviation mappers actually write is read the same as the word", () => {
  assert.ok(isVanished("ehem schloss hagelloch")); // "Ehem. Schloss Hagelloch"
  assert.ok(isVanished("ehem burg utkoven")); // "ehem. Burg Utkoven"
  assert.ok(isVanished("ehem")); // the whole name, and there is one
  // Leading only. A name that merely begins "ehem" mid-string is not a claim about the site.
  assert.ok(!isVanished("gasthaus zum ehem posthalter"));
  // And nothing that merely starts with those four letters.
  assert.ok(!isVanished("ehemann denkmal"));
  assert.ok(!isVanished("ehemet hof"));
});

test("shut indefinitely is separated from shut on Mondays", () => {
  // Every string here is verbatim from a POI in range.
  for (const tags of [
    { note: "Museum bis auf weiteres Geschlossen" },
    { note: "Museum aufgrund von Umbau temporär geschlossen." },
    { note: "Wegen Sanierungsarbeiten voraussichtlich bis 2031/32 geschlossen." },
    { description: "Evtl. dauerhaft geschlossen" },
    { opening_hours: '"Das Museum ist momentan geschlossen."' },
    { opening_hours: '"Wegen Renovierung geschlossen"' },
  ]) {
    assert.ok(saysShutIndefinitely(tags), JSON.stringify(tags));
  }

  // A place that is open, just not now — which is 16 of the 31 rows that write the word at
  // all, and the reason a bare "geschlossen" test would have been worthless.
  for (const tags of [
    { note: "Im Winter und bei schlechten Wetter geschlossen." },
    { description: "An Regentagen geschlossen" },
    { description: "Montags geschlossen, außer an Feiertagen" },
    { opening_hours: 'Su[1] 14:00-16:00 "Während der Sommerferien geschlossen"' },
    { note: "Bei schlechtem Wetter kann das Wildparkstüble unter der Woche geschlossen haben" },
    // "vorübergehend Dienstag geschlossen" is why that word is not a permanence word here.
    { note: "Montag: Tagesessen auch zur Abholung vorübergehend Dienstag geschlossen" },
    // And the two that mean the opposite of closed.
    { opening_hours: '"Nur für geschlossene Gesellschaften"' },
    { note: "Bei Reservierung kann auch der Grill aufgeschlossen werden." },
    {},
  ]) {
    assert.ok(!saysShutIndefinitely(tags), JSON.stringify(tags));
  }
});
