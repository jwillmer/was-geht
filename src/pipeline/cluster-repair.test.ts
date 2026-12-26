import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { geohash, geohashNameKey } from "../lib/geo.ts";
import { clusterAnchors, standsOnlyAsEarthwork, summarySaysGone } from "./stages/cluster.ts";
import { retireNonDestinations } from "./stages/cluster-repair.ts";
import { isExcluded } from "./exclusions.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

let db: Db;
let nextId = 1;

beforeEach(() => {
  db = freshDb();
  nextId = 1;
});

/**
 * A published outing anchored on one name-swept POI, which is the shape every row this
 * command touches actually has.
 */
function makeOuting(
  name: string,
  tags: Record<string, string>,
  opts: { status?: string; kind?: string; fieldLayers?: string } = {},
): { outingId: number; poiId: number } {
  const outingId = nextId++;
  const poiId = nextId++;
  db.prepare(
    `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery,
                         drive_minutes, field_layers, created_at, updated_at)
     VALUES (?, ?, ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 'anchor', 20, ?,
             '2026-01-01', '2026-01-01')`,
  ).run(
    outingId,
    `outing-${outingId}`,
    name,
    name.toLowerCase(),
    opts.status ?? "published",
    opts.fieldLayers ?? "{}",
  );
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, lat, lon, geohash7, kind, is_anchor,
                      tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, 48.47, 9.23, 'u0v9xyz', ?, 1, ?, 'ODbL', 'OSM',
             '2026-01-01', '2026-01-01')`,
  ).run(poiId, `way/${poiId}`, name, opts.kind ?? "named_feature", JSON.stringify(tags));
  db.prepare(
    "INSERT INTO outing_poi (outing_id, poi_id, role, distance_m) VALUES (?, ?, 'anchor', 0)",
  ).run(outingId, poiId);
  return { outingId, poiId };
}

const status = (id: number): string =>
  (db.prepare("SELECT status FROM outing WHERE id = ?").get(id) as { status: string }).status;

test("a street named after a Kneipp trail is rejected, the trail itself is not", () => {
  const street = makeOuting("Sebastian-Kneipp-Weg", { highway: "residential" });
  const trail = makeOuting("Barfußpfad", { highway: "path", leisure: "barefoot" });

  const dry = retireNonDestinations(db);
  assert.deepEqual(
    dry.doomed.map((d) => d.name),
    ["Sebastian-Kneipp-Weg"],
  );
  assert.equal(dry.doomed[0]!.refusal, "highway=residential");
  // A dry run is a dry run.
  assert.equal(status(street.outingId), "published");

  retireNonDestinations(db, { apply: true });
  assert.equal(status(street.outingId), "rejected");
  assert.equal(status(trail.outingId), "published");
});

test("rejecting is not deleting, and it does not come undone", () => {
  const { outingId, poiId } = makeOuting("Zwergenwäldchen", { shop: "clothes" });
  retireNonDestinations(db, { apply: true });

  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM outing WHERE id = ?").get(outingId) as { n: number }).n,
    1,
    "the row is the record that we considered it",
  );
  // Every key clustering checks, so a re-harvest under a fresh OSM id still matches.
  assert.ok(isExcluded(db, [{ kind: "anchor_poi", key: String(poiId) }]));
  assert.ok(isExcluded(db, [{ kind: "osm_id", key: `way/${poiId}` }]));
  const row = db
    .prepare("SELECT reason, permanent FROM exclusion WHERE key_kind = 'anchor_poi'")
    .get() as { reason: string; permanent: number };
  assert.equal(row.reason, "not_an_outing");
  assert.equal(row.permanent, 1, "a hard reason never reopens");

  // Re-running finds nothing left to do, and does not re-reject what is already rejected.
  assert.equal(retireNonDestinations(db, { apply: true }).doomed.length, 0);
});

test("candidates go too: they are the same rows one publish flag away", () => {
  const cand = makeOuting("Kindergarten Waldwichtel", { amenity: "kindergarten" }, {
    status: "candidate",
  });
  const { stats } = retireNonDestinations(db, { apply: true });
  assert.equal(stats.candidatesRetired, 1);
  assert.equal(status(cand.outingId), "rejected");
});

test("a POI a real selector vouched for is left alone", () => {
  // The Siebenstern-Imkerei is `tourism=museum` AND `shop=farm`. The museum is why it is
  // here, and the shop tag read in isolation would throw it away.
  const museum = makeOuting("Siebenstern-Imkerei", { tourism: "museum", shop: "farm" }, {
    kind: "museum",
  });
  assert.equal(retireNonDestinations(db).doomed.length, 0);
  assert.equal(status(museum.outingId), "published");
});

test("nothing the family has decided about is touched", () => {
  const visited = makeOuting("Kinderhaus Zwerge", { amenity: "kindergarten" });
  db.prepare(
    "INSERT INTO visit (household_id, outing_id, visited_on, rating, created_at) VALUES (1, ?, '2026-05-01', 5, '2026-05-01')",
  ).run(visited.outingId);

  const answered = makeOuting("Wichtelweg", { highway: "residential" }, {
    fieldLayers: JSON.stringify({ name: "harvested", stroller_ok: "human" }),
  });
  const snoozed = makeOuting("Höhleweg", { highway: "unclassified" });
  db.prepare(
    "INSERT INTO snooze (household_id, outing_id, until, created_at) VALUES (1, ?, '2027-01-01', '2026-05-01')",
  ).run(snoozed.outingId);

  const { stats, doomed, spared } = retireNonDestinations(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.equal(stats.humanProtected, 3);
  assert.deepEqual(
    spared.map((s) => s.protectedBy),
    ["visited", "human field: stroller_ok", "snoozed"],
  );
  for (const o of [visited, answered, snoozed]) assert.equal(status(o.outingId), "published");
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM exclusion").get() as { n: number }).n,
    0,
    "a protected outing must not leave an exclusion behind either",
  );
});

/**
 * The gate itself, tested here rather than in a file of its own because it is the same rule:
 * `cluster` refuses these on the way in, `cluster:repair` retires the ones it already let
 * through, and they must never disagree about a row.
 */

/** A standalone anchor POI far enough from the others to seed its own cluster. */
function makeAnchor(
  name: string,
  tags: Record<string, string>,
  lat: number,
  kind = "named_feature",
): number {
  const poiId = nextId++;
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, ?, ?, ?, 9.23, ?, ?, 1, ?, 'ODbL', 'OSM', '2026-01-01', '2026-01-01')`,
  ).run(
    poiId,
    `way/${poiId}`,
    name,
    name.toLowerCase(),
    lat,
    geohash(lat, 9.23),
    kind,
    JSON.stringify(tags),
  );
  return poiId;
}

test("cluster never creates the outing in the first place", () => {
  makeAnchor("Sebastian-Kneipp-Weg", { highway: "residential" }, 48.4);
  makeAnchor("Barfußpfad", { highway: "path", leisure: "barefoot" }, 48.6);

  const stats = clusterAnchors(db);
  assert.equal(stats.skippedNotADestination, 1);
  assert.deepEqual(
    (db.prepare("SELECT name FROM outing ORDER BY name").all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
    ["Barfußpfad"],
  );
});

test("a refused anchor cannot donate its name to the outing next door", () => {
  // The one the review caught, and the expensive one. `writeOuting` names an outing
  // `primary.name ?? members.find(m => m.name)?.name`, so an UNNAMED anchor that keeps a
  // refused named neighbour in its cluster inherits the refused name — and the resulting
  // outing is anchored on a POI whose kind is no longer `named_feature`, which puts it
  // beyond `cluster:repair` for good. 112 of the 372 refused anchors have an unnamed anchor
  // within the 800 m radius, so this is the common case.
  makeAnchor("Sebastian-Kneipp-Strasse", { highway: "residential" }, 48.4);
  const unnamedId = nextId++;
  db.prepare(
    `INSERT INTO poi (id, source_kind, external_id, name, name_norm, lat, lon, geohash7, kind,
                      is_anchor, tags, licence, attribution, first_seen_at, last_seen_at)
     VALUES (?, 'osm', ?, NULL, NULL, 48.4, 9.23, ?, 'minigolf', 1, ?, 'ODbL', 'OSM',
             '2026-01-01', '2026-01-01')`,
  ).run(unnamedId, `way/${unnamedId}`, geohash(48.4, 9.23), JSON.stringify({ leisure: "miniature_golf" }));

  clusterAnchors(db);
  // An unnamed cluster is not something we can present, so the correct outcome is no outing
  // at all — never one called Sebastian-Kneipp-Strasse.
  assert.deepEqual(db.prepare("SELECT name FROM outing").all(), []);
});

test("a refused anchor donates no payoff either", () => {
  // `payoffFromName` reads every member, and "Nebelhoehlenstrasse" asserts `hoehle` exactly
  // as loudly as a cave does. This is how outing 4609 claimed a cave payoff from two road
  // segments.
  makeAnchor("Nebelhoehlenstrasse", { highway: "unclassified" }, 48.4);
  makeAnchor("Spielplatz Lehlewald", { leisure: "playground" }, 48.4, "playground");

  clusterAnchors(db);
  const tags = db
    .prepare(
      `SELECT t.key FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id ORDER BY t.key`,
    )
    .all() as Array<{ key: string }>;
  assert.ok(!tags.some((t) => t.key === "hoehle"), "a street name is not a cave");
});

test("a refused seed hands its cluster to the anchor next door", () => {
  // The car park "Oberholz / Trimm-Dich-Pfad" outranks the Barfußpfad 158 m away on primacy
  // and took the whole cluster with it. Refusing a seed must not claim its neighbours, or the
  // real anchor never gets a turn. (Parking is not refused today; a Kita at the same spot is
  // the same shape and does happen.)
  //
  // Both sit on the same coordinate, which is not a contrivance — the Kita and the forest
  // playground it borders are frequently one point apart — and it also keeps this test off
  // `neighbours()`, whose latitude probe steps two geohash6 rows at a time and misses the
  // adjacent one. That is a separate, pre-existing defect; see the report.
  makeAnchor("Kindergarten Waldwichtel", { amenity: "kindergarten" }, 48.4);
  makeAnchor("Waldspielplatz", { leisure: "playground" }, 48.4, "playground");

  clusterAnchors(db);
  const outings = db.prepare("SELECT name FROM outing").all() as Array<{ name: string }>;
  assert.deepEqual(outings.map((o) => o.name), ["Waldspielplatz"]);
  // ...and the refused POI is not attached at all. It is dropped rather than claimed: the
  // playground still gets its turn as a seed, but a street contributes no name, no payoff
  // and no photograph to the outing it stands next to.
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM outing_poi").get() as { n: number }).n,
    1,
  );
});

test("the shapes a hand-set tag can actually take are both protected", () => {
  // Nothing writes a `human:` evidence prefix today; what `cluster.ts` preserves across a
  // re-run is NULL evidence. Matching only the prefix made this guard dead code.
  const nullEvidence = makeOuting("Kneippweg", { highway: "residential" });
  db.prepare(
    "INSERT INTO outing_tag (outing_id, tag_id, evidence) SELECT ?, id, NULL FROM tag LIMIT 1",
  ).run(nullEvidence.outingId);

  const prefixed = makeOuting("Zwergenstueble", { amenity: "kindergarten" });
  db.prepare(
    "INSERT INTO outing_tag (outing_id, tag_id, evidence) SELECT ?, id, 'human:asked' FROM tag LIMIT 1",
  ).run(prefixed.outingId);

  const { doomed, spared } = retireNonDestinations(db, { apply: true });
  assert.equal(doomed.length, 0);
  assert.deepEqual(spared.map((s) => s.protectedBy), ["hand-tagged", "hand-tagged"]);
  assert.equal(status(nullEvidence.outingId), "published");
  assert.equal(status(prefixed.outingId), "published");
});

test("the exclusion is keyed on the POI, which is what cluster looks up", () => {
  // The outing's name and its anchor's diverge whenever the name came from a member
  // fallback or a human renamed the outing; keying the geohash on the outing would write a
  // key nothing ever queries.
  const { outingId, poiId } = makeOuting("Kindergarten Waldwichtel", { amenity: "kindergarten" });
  db.prepare("UPDATE outing SET name = 'Renamed by a human' WHERE id = ?").run(outingId);
  db.prepare("UPDATE poi SET name = 'Kindergarten Waldwichtel' WHERE id = ?").run(poiId);

  retireNonDestinations(db, { apply: true });
  const poi = db.prepare("SELECT lat, lon, name FROM poi WHERE id = ?").get(poiId) as {
    lat: number;
    lon: number;
    name: string;
  };
  assert.ok(
    isExcluded(db, [
      { kind: "geohash_name", key: geohashNameKey(poi.lat, poi.lon, poi.name) },
    ]),
    "the key clustering would look up must be the key that was written",
  );
});

test("a tags column holding the literal null does not abort the scan", () => {
  const { poiId } = makeOuting("Zwergenweg", { highway: "residential" });
  db.prepare("UPDATE poi SET tags = 'null' WHERE id = ?").run(poiId);
  const survivor = makeOuting("Kneippstrasse", { highway: "residential" });

  const { doomed } = retireNonDestinations(db);
  assert.deepEqual(doomed.map((d) => d.outingId), [survivor.outingId]);
});

test("shop=no and office=no assert the opposite and are not refused", () => {
  const hut = makeOuting("Grillhuette am Eckberg", { shop: "no", building: "hut" });
  assert.equal(retireNonDestinations(db).doomed.length, 0);
  assert.equal(status(hut.outingId), "published");
});

/**
 * The playground half of `NAME_CREDENTIALLED_KINDS`, from both ends.
 *
 * `leisure=playground` looks tag-vouched and is not: the selector is SUPPORTING and
 * `anchor: false`, and what promoted these rows is `playgroundIsAnchor`, a name regex plus
 * an equipment count. So a Kita's own garden reaches the anchor set with `kind='playground'`
 * — which is how `Waldkindergarten Deizisau`, a nursery 38 minutes away, was sitting in the
 * curation queue while the public forest playground 60 m from it had no outing of its own.
 */
test("a Kita's garden is refused even though a selector named its kind", () => {
  const kita = makeOuting(
    "Waldkindergarten Deizisau",
    { leisure: "playground", amenity: "kindergarten" },
    { kind: "playground" },
  );

  const { doomed } = retireNonDestinations(db, { apply: true });
  assert.deepEqual(doomed.map((d) => d.name), ["Waldkindergarten Deizisau"]);
  assert.equal(doomed[0]!.refusal, "amenity=kindergarten");
  assert.equal(status(kita.outingId), "rejected");
});

test("an ordinary playground is not refused with it", () => {
  const real = makeOuting(
    "Waldspielplatz Klingenhoelzle",
    { leisure: "playground", access: "yes" },
    { kind: "playground" },
  );
  assert.equal(retireNonDestinations(db).doomed.length, 0);
  assert.equal(status(real.outingId), "published");
});

test("the Kita hands its cluster to the playground it borders", () => {
  makeAnchor("Waldkindergarten Deizisau", { leisure: "playground", amenity: "kindergarten" }, 48.4, "playground");
  makeAnchor("Waldspielplatz Klingenhoelzle", { leisure: "playground" }, 48.4, "playground");

  const stats = clusterAnchors(db);
  assert.equal(stats.skippedNotADestination, 1);
  assert.deepEqual(
    (db.prepare("SELECT name FROM outing").all() as Array<{ name: string }>).map((o) => o.name),
    ["Waldspielplatz Klingenhoelzle"],
  );
});

/**
 * The `look_at_only` defect this file's `KIND_PAYOFF` change fixes.
 *
 * `SUPPORTING` already asserts `playground -> rutschen` and `bbq -> feuer`; building
 * `KIND_PAYOFF` from `ANCHORS` alone threw both away, so a playground was publishable only
 * where its NAME carried a payoff word. `Waldspielplatz` passed and `Tannenwald` did not,
 * for the same kind of place, and every English destination.one title failed with it.
 */
test("a playground with nothing in its name is still somewhere to slide", () => {
  makeAnchor("Tannenwald", { leisure: "playground", access: "yes" }, 48.4, "playground");
  makeAnchor("water playground Hoerschwag", { leisure: "playground" }, 48.6, "playground");
  makeAnchor("Barbecue area in Laiz", { amenity: "bbq" }, 48.8, "bbq");

  clusterAnchors(db);
  const rows = db
    .prepare(
      `SELECT o.name, o.look_at_only, t.key
         FROM outing o
         LEFT JOIN outing_tag ot ON ot.outing_id = o.id
         LEFT JOIN tag t         ON t.id = ot.tag_id
        ORDER BY o.name`,
    )
    .all() as Array<{ name: string; look_at_only: number; key: string | null }>;
  assert.deepEqual(
    rows.map((r) => ({ name: r.name, look_at_only: r.look_at_only, key: r.key })),
    [
      { name: "Barbecue area in Laiz", look_at_only: 0, key: "feuer" },
      { name: "Tannenwald", look_at_only: 0, key: "rutschen" },
      { name: "water playground Hoerschwag", look_at_only: 0, key: "rutschen" },
    ],
  );
});

test("an abgegangene site still asserts nothing, kind or no kind", () => {
  // The vanished rule outranks the selector's payoff, and must keep doing so now that a
  // SUPPORTING selector can donate one: `Spielplatz am ehemaligen Kindergarten` is a record
  // of a playground that was there.
  makeAnchor("Spielplatz am ehemaligen Kindergarten", { leisure: "playground" }, 48.4, "playground");

  clusterAnchors(db);
  const row = db.prepare("SELECT look_at_only FROM outing").get() as { look_at_only: number };
  assert.equal(row.look_at_only, 1);
});

/**
 * The museum half of the `technik` payoff, tested by what it refuses.
 *
 * Every one of these rows is a real POI in range. The two closed ones are the expensive
 * direction: `technik` is the first payoff strong enough to publish a museum on, so before
 * it existed a shut museum was harmless — it had no payoff and could never leave
 * `look_at_only`. Now it can, and the only thing between it and a wasted Saturday is these
 * two gates.
 */
test("a machine museum gets a payoff, a plain one does not", () => {
  makeAnchor("Eisenbahnmuseum", { tourism: "museum", museum: "railway" }, 48.4, "museum");
  makeAnchor("Radstall", { tourism: "museum", museum: "bicycle" }, 48.6, "museum");
  makeAnchor("Feuerwehrmuseum", { tourism: "museum", museum: "history" }, 48.8, "museum");
  makeAnchor("Stadtmuseum", { tourism: "museum" }, 49.0, "museum");
  makeAnchor("Obstbaumuseum", { tourism: "museum", museum: "history;technology" }, 49.2, "museum");

  clusterAnchors(db);
  const rows = db
    .prepare(
      `SELECT o.name, o.look_at_only, t.key
         FROM outing o
         LEFT JOIN outing_tag ot ON ot.outing_id = o.id
         LEFT JOIN tag t         ON t.id = ot.tag_id
        ORDER BY o.name`,
    )
    .all() as Array<{ name: string; look_at_only: number; key: string | null }>;
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    // The subtype says railway; the name says it too.
    { name: "Eisenbahnmuseum", look_at_only: 0, key: "technik" },
    // The NAME carries this one — `museum=history` says nothing about fire engines.
    { name: "Feuerwehrmuseum", look_at_only: 0, key: "technik" },
    // A fruit-growing collection. `technology` is refused precisely so this stays refused.
    { name: "Obstbaumuseum", look_at_only: 1, key: null },
    // The subtype alone, with a name that gives nothing away.
    { name: "Radstall", look_at_only: 0, key: "technik" },
    // Two rooms above the Rathaus, and correctly still nothing to do.
    { name: "Stadtmuseum", look_at_only: 1, key: null },
  ]);
});

test("a museum that is shut cannot publish, however good it would otherwise be", () => {
  // Said in the name: "Automuseum (geschlossen)", 18 minutes away, `museum=transport`.
  makeAnchor("automuseum geschlossen", { tourism: "museum", museum: "transport" }, 48.4, "museum");
  // Said in the tags instead, and this is the one the name gate cannot reach: the
  // Eisenbahn-Erlebniswelt Horb earns `technik` from its NAME, so a gate on the subtype
  // alone would have let it through.
  makeAnchor(
    "eisenbahn erlebniswelt horb",
    { tourism: "museum", museum: "railway", note: "Museum bis auf weiteres Geschlossen" },
    48.6,
    "museum",
  );
  // Shut on Mondays is not shut. This one must still publish.
  makeAnchor(
    "fahrzeugmuseum marxzell",
    { tourism: "museum", description: "Montags geschlossen, außer an Feiertagen" },
    48.8,
    "museum",
  );

  clusterAnchors(db);
  assert.deepEqual(
    db
      .prepare("SELECT name, look_at_only FROM outing ORDER BY name")
      .all()
      .map((r) => ({ ...r })) as Array<{ name: string; look_at_only: number }>,
    [
      { name: "automuseum geschlossen", look_at_only: 1 },
      { name: "eisenbahn erlebniswelt horb", look_at_only: 1 },
      { name: "fahrzeugmuseum marxzell", look_at_only: 0 },
    ],
  );
});

test("a human payoff on a shut museum survives the re-cluster that refuses it", () => {
  // The oldest rule in the project: re-syncing overwrites harvested and computed fields and
  // never a human one. A payoff somebody set by hand outranks every gate above it — they
  // have been there and we have not.
  const poiId = makeAnchor(
    "eisenbahn erlebniswelt horb",
    { tourism: "museum", museum: "railway", note: "Museum bis auf weiteres Geschlossen" },
    48.4,
    "museum",
  );
  clusterAnchors(db);
  const outingId = (
    db.prepare("SELECT outing_id FROM outing_poi WHERE poi_id = ?").get(poiId) as {
      outing_id: number;
    }
  ).outing_id;
  db.prepare(
    `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
     SELECT ?, id, 100, 'human:wir waren da, es hat wieder auf' FROM tag WHERE key = 'technik'`,
  ).run(outingId);

  clusterAnchors(db);
  assert.deepEqual(
    db
      .prepare(
        `SELECT t.key, ot.evidence FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
          WHERE ot.outing_id = ?`,
      )
      .all(outingId)
      .map((r) => ({ ...r })),
    [{ key: "technik", evidence: "human:wir waren da, es hat wieder auf" }],
  );
});

/**
 * What a Wikipedia article says about the ground, and what it does not.
 *
 * The stakes are asymmetric in a way worth writing down. Reading "gone" into an article that
 * describes a building still standing costs a real Saturday outing; failing to read it costs
 * a card that says `look_at_only` instead of `aussicht`, which is a label on a walk we can
 * still take. So every one of these decides in favour of keeping the card when the sentence
 * is ambiguous.
 */
test("a summary about a predecessor is not a summary about this building", () => {
  assert.ok(summarySaysGone("Die Burg Zillenhart ist eine abgegangene Höhenburg bei Schlat."));
  assert.ok(summarySaysGone("Von der Anlage sind nur noch Grundmauern erhalten."));

  // The Jagdschloss stands; the Wasserburg under it does not.
  assert.ok(
    !summarySaysGone(
      "Das Jagdschloss Pfullingen wurde auf den Resten der abgegangenen Wasserburg Rempenburg " +
        "errichtet; von dem ursprünglichen Gebäude ist heute nur noch der südöstliche Flügel erhalten.",
    ),
  );
  // "Built over" is a building on top, not an empty field.
  assert.ok(!summarySaysGone("Jahrhundert mit Dreiflügelanlage überbaut, Stützmauern"));
  assert.ok(!summarySaysGone(null));
});

/** Give the outing cluster already made a summary, then let cluster read it back. */
const setSummary = (outingId: number, summary: string): void => {
  db.prepare("UPDATE outing SET summary = ? WHERE id = ?").run(summary, outingId);
};

const payoffOf = (outingId: number): string[] =>
  (
    db
      .prepare(
        `SELECT t.key FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
          WHERE ot.outing_id = ? AND t.kind = 'payoff' ORDER BY t.key`,
      )
      .all(outingId) as Array<{ key: string }>
  ).map((r) => r.key);

test("a castle its own article says is gone stops claiming a view", () => {
  makeAnchor("Burg Testberg", { historic: "castle" }, 48.4, "castle");
  clusterAnchors(db);
  const o = db.prepare("SELECT id FROM outing").get() as { id: number };
  assert.deepEqual(payoffOf(o.id), ["aussicht", "klettern"]);

  setSummary(o.id, "Die Burg Testberg ist eine abgegangene Höhenburg im Landkreis Reutlingen.");
  clusterAnchors(db);
  assert.deepEqual(payoffOf(o.id), []);
  assert.equal(
    (db.prepare("SELECT look_at_only FROM outing WHERE id = ?").get(o.id) as { look_at_only: number })
      .look_at_only,
    1,
  );
});

test("the same gone castle harvested twice does not vouch for itself", () => {
  // `Burgruine Wildenau` sits 22 m from `Burg Wildenau` and is the same heap of stones. Its
  // `historic=ruins` is the same inference from the same premise the article just denied, so
  // letting it carry `klettern` would launder the fabrication rather than remove it.
  makeAnchor("Burg Doppelstein", { historic: "castle" }, 48.4, "castle");
  makeAnchor("Burgruine Doppelstein", { historic: "ruins" }, 48.4, "ruin");
  clusterAnchors(db);
  const o = db.prepare("SELECT id FROM outing").get() as { id: number };
  assert.deepEqual(payoffOf(o.id), ["aussicht", "klettern", "verstecken"]);

  setSummary(o.id, "Die Burg Doppelstein ist eine abgegangene Spornburg.");
  clusterAnchors(db);
  // Both of the castle's own claims are gone, and the duplicate's `historic=ruins` rescues
  // neither. `verstecken` is not one of them and stays: that tag is not an inference from
  // `historic=castle`, it is a mapper standing in front of a heap of stones saying there is
  // a heap of stones. The limit is that the vanished anchor's OWN kind stops being evidence,
  // not that everything near it does.
  assert.deepEqual(payoffOf(o.id), ["verstecken"]);
});

test("a real neighbour keeps the card, which is the whole point of the limit", () => {
  // The Freibad at Burg Graneck and the Wasserspielplatz at Burg Aufhofen are both this row.
  makeAnchor("Burg Nachbar", { historic: "castle" }, 48.4, "castle");
  makeAnchor("Wasserspielplatz Nachbar", { leisure: "playground" }, 48.4, "playground");
  clusterAnchors(db);
  const o = db.prepare("SELECT id FROM outing WHERE name = 'Burg Nachbar'").get() as { id: number };

  setSummary(o.id, "Die Burg Nachbar ist eine abgegangene Höhenburg.");
  clusterAnchors(db);
  // The castle's own claims are gone; what the playground earns is not.
  assert.deepEqual(payoffOf(o.id), ["rutschen", "wasser"]);
  assert.equal(
    (db.prepare("SELECT look_at_only FROM outing WHERE id = ?").get(o.id) as { look_at_only: number })
      .look_at_only,
    0,
  );
});

/**
 * The Denkmalpflege register, which describes the ground rather than the century.
 *
 * Every string in these three tests is verbatim from a live summary. The register replaced 28
 * Wikipedia stubs while this rule was being written, and its vocabulary is not the stubs':
 * where Wikipedia says *"ist eine abgegangene Höhenburg"* and stops, the register says what
 * is left, and what is left is either masonry or a shape in a field.
 */
test("a word about the 13th century is not a word about the ground", () => {
  // Both of these were triggers and both were wrong. Every castle was destroyed or abandoned.
  assert.ok(!summarySaysGone("Die Anlage wurde 1406 im Zusammenhang mit Familienstreitigkeiten zerstört."));
  assert.ok(!summarySaysGone("Die Burg wurde vermutlich im 11. Jahrhundert angelegt und später aufgegeben."));
  // What the register says about the ground still counts.
  assert.ok(summarySaysGone("Bodendenkmal, nicht sichtbar, teilweise überbaut."));
  assert.ok(summarySaysGone("Ringwallanlage aus dem 12. Jahrhundert, heute ist nichts mehr vorhanden."));
  assert.ok(summarySaysGone("Die Burg Sonderbuch ist eine abgegangene Höhenburg."));
});

test("masonry that stands outranks a sentence about what was pulled down", () => {
  // Burg Hofen: the tower came down for the Barbarakirche, and the shield wall did not.
  assert.ok(
    !summarySaysGone(
      "Während des Dreißigjährigen Krieges wird die Burg bis auf den Turm zerstört, dieser wird " +
        "im Zuge der Errichtung der Barbarakirche abgetragen. Von der ehemaligen Burganlage stehen " +
        "noch heute imposante Reste wie die neckarabgewandte Schildmauer, Kellergewölbe und weitere Mauerzüge.",
    ),
  );
  // Preserved is not the same word as standing: a line of stones in the grass stays gone.
  assert.ok(
    summarySaysGone(
      "Die abgegangene Höhenburg Neckarhausen liegt im Wald. Von der Burg sind lediglich ein " +
        "Graben und Mauerreste erhalten.",
    ),
  );
});

test("a mound in a field is not a castle, and a rampart is not a wrecked one", () => {
  // Wasserburg Rohr, verbatim. A Burgstall is the site, preserved; the castle is not.
  assert.ok(
    standsOnlyAsEarthwork(
      "Die vermutlich Mitte des 13. Jahrhunderts errichtete Burg Rohr ist heute als Burgstall " +
        "erhalten. Der einstige Burghügel im historischen Dorfkern ist noch von einem " +
        "wasserführenden Graben umgeben.",
      "castle",
    ),
  );
  // Burg Hohengenkingen: masonry is named, so the kind keeps its claim.
  assert.ok(
    !standsOnlyAsEarthwork(
      "Erhalten sind Mauerreste des Vorwerks, der Zwingermauern sowie des Bergfrieds.",
      "castle",
    ),
  );
  // A Viereckschanze a mapper tagged `historic=ruins`. The rampart IS the monument.
  assert.ok(
    !standsOnlyAsEarthwork(
      "Im ausgewiesenen Areal befindet sich eine von Wall und Graben umgebene Hofanlage der " +
        "jüngeren Latènezeit. Die Viereckschanze ist besonders auf der Süd- und Nordseite gut erhalten.",
      "ruin",
    ),
  );
  // And the same words under a kind that never implied a building assert nothing at all.
  assert.ok(!standsOnlyAsEarthwork("Wall und Graben zeichnen sich deutlich ab.", "archaeology"));
  assert.ok(!standsOnlyAsEarthwork("Wall und Graben zeichnen sich deutlich ab.", "playground"));
});

test("a castle the register describes as a mound falls to look-at-only", () => {
  makeAnchor("Burg Erdwerk", { historic: "castle" }, 48.4, "castle");
  clusterAnchors(db);
  const o = db.prepare("SELECT id FROM outing").get() as { id: number };
  assert.deepEqual(payoffOf(o.id), ["aussicht", "klettern"]);

  setSummary(o.id, "Der quadratische Burghügel ist von einem Graben umgeben.");
  clusterAnchors(db);
  assert.deepEqual(payoffOf(o.id), []);

  // ...and gets them back when the register names masonry instead.
  setSummary(o.id, "Erhalten sind Mauerreste des Bergfrieds sowie ein Halsgraben.");
  clusterAnchors(db);
  assert.deepEqual(payoffOf(o.id), ["aussicht", "klettern"]);
});
