import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { haversineM, normalizeName } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";
import { humanClaim } from "./cluster-repair.ts";

/**
 * One place, one card: retire the rows that are a second record of an outing already on the
 * deck, after moving their evidence onto the row that stays.
 *
 * WHAT THE PROBLEM IS. `cluster` merges two POIs into one outing when they are close enough
 * and named alike; where either half of that fails — a Wikidata record 39 m from its OSM
 * twin but outside the grid cell, a trail mapped as three separate anchors, a name that
 * differs by a leading article — it makes two. The deck then offers `Pfullinger Sagenweg`,
 * `Pfullinger Sagenweg` and `Der Pfullinger Sagenweg` as three afternoons, and the family
 * reads that as three places. Measured over the 1 069 published rows on 2026-09-04:
 * **16 groups, 19 surplus rows**, of which `Brillenhöhle` (17 m), `Burg Frauenberg` (22 m)
 * and `Grillplatz (Stuttgart)` (30 m) are the extreme cases and `Römerstraße (Heimsheim)`
 * ×4 the largest.
 *
 * THE PREDICATE, and it is `names:qualify`'s own argument read backwards. That stage
 * declines to qualify a group whose members all sit in ONE municipality, on the ground that
 * "the qualifier distinguishes nothing" — `Pfullinger Sagenweg` twice in Pfullingen,
 * `Brillenhöhle` twice in Blaubeuren. The reason it distinguishes nothing is that the two
 * rows are the same place. So: **same base name, same municipality, and close enough that
 * the coordinates do not contradict it.**
 *
 * HOW CLOSE IS CLOSE ENOUGH depends on how much the name is worth as evidence, which is a
 * thing the corpus itself can answer rather than a number picked to make the answer come out
 * right:
 *
 *  - **A linear feature — `…weg`, `…pfad`, `…steig`, `…straße` — gets 3 500 m.** A named path
 *    has one name per town and is mapped as several anchors strung along it. This is what
 *    reaches `Römerstraße (Heimsheim)` ×4 across 3.2 km and the Sagenweg's three across 892 m.
 *  - **A name unique to its municipality gets 2 000 m.** Nobody else in this town is called
 *    `Burg Göffingen`, so the name identifies the place and the distance is only a sanity
 *    check against a geocode that went wrong.
 *  - **A name shared with another municipality gets 500 m.** `Grillplatz`, `Grabhügel`,
 *    `Waldspielplatz` are kinds, not names; the name is worth nothing here and the
 *    coordinates have to carry the whole claim. This is what keeps the two `Grabhügel
 *    (Steinenbronn)` 1 078 m apart as two burial grounds, which they may well be, and still
 *    merges the two `Grillplatz (Stuttgart)` 30 m apart.
 *
 * ADR 0002 in its usual clothes: where the rule cannot tell "one place mapped twice" from
 * "two places named the same", it declines and both rows stay. `Heidengraben (Grabenstetten)`
 * ×4 is the visible cost — a rampart whose name is shared with Hülben and Erkenbrechtsweiler,
 * so it is judged on coordinates alone and its sections are 1.6 km apart. Four cards stay.
 *
 * IT MERGES BEFORE IT RETIRES. A duplicate is not junk: it is a second, independent harvest
 * of a real place, and it routinely holds the photograph or the summary the survivor lacks —
 * `Eisenbahnlehrpfad (Neufra)` #4651 carries a summary and #4614 does not. So every doomed
 * row's images, source references, payoff tags and (where the survivor has none) its summary
 * move across first. What does NOT move is `outing_poi`: the losing row's membership is the
 * record of what was clustered and why it was refused, and re-pointing an anchor would give
 * the survivor two.
 *
 * IT REJECTS, IT NEVER DELETES, for `cluster:repair`'s reason — and it writes the survivor's
 * id into the loser's `extras` as `duplicate_of`, so the merge can be read back and undone.
 * No exclusion row is written: the two rows have different anchors, and an anchor exclusion
 * would stop `cluster` ever proposing that POI again even if the merge turns out to be wrong.
 * `publish` only promotes `candidate`, so the rejection sticks on its own.
 *
 * WHAT IT REFUSES TO TOUCH. Anything the family has decided about — a `human` field layer, a
 * visit, a snooze, a collection, an answered fact, a hand-set tag — via the same `humanClaim`
 * `cluster:repair` uses. A claimed row is never the loser; if that leaves fewer than two rows
 * in the group, the group is left whole and printed as spared.
 */

/** A named path has one name per town, and is mapped as anchors strung along it. */
const LINEAR_SUFFIX = /(weg|pfad|steig|strasse|straessle|route|allee|gasse|trail|steige)$/u;

const CEILING_LINEAR_M = 3500;
/** The name is this town's alone, so it identifies the place and distance only sanity-checks. */
const CEILING_UNIQUE_M = 2000;
/** The name is a kind word another town uses too, so the coordinates carry the whole claim. */
const CEILING_SHARED_M = 500;

/** The name with a trailing `(…)` removed — `names:qualify` groups on the same shape. */
const TRAILING_QUALIFIER = /\s*\([^()]*\)\s*$/u;

/** Leading articles German names carry and OSM records inconsistently. */
const LEADING_ARTICLE = /^(der|die|das|dem|den|des|zum|zur|beim|bei|am|im|in) /u;

/**
 * The key two rows have to share to be candidates for the same place: the stored name with
 * its qualifier and any leading article removed, normalised the way every other name
 * comparison in this repo is.
 */
export function baseKey(name: string): string {
  return normalizeName(name.replace(TRAILING_QUALIFIER, "")).replace(LEADING_ARTICLE, "").trim();
}

export type DuplicateRow = {
  outingId: number;
  name: string;
  status: string;
  endorsement: number;
  hasSummary: boolean;
  images: number;
  /** Metres from the row that survives; 0 on the survivor itself. */
  distanceM: number;
  /** Set on a row left alone because a human has decided something about it. */
  protectedBy: string | null;
};

export type DuplicateGroup = {
  key: string;
  municipality: string;
  /** How far apart two rows of this name may be and still be one place. */
  ceilingM: number;
  /** Which of the three arguments above set that ceiling. */
  ceilingReason: "linear" | "unique name" | "shared name";
  spanM: number;
  survivor: DuplicateRow;
  doomed: DuplicateRow[];
  spared: DuplicateRow[];
};

export type DedupeStats = {
  considered: number;
  groups: number;
  publishedRetired: number;
  candidatesRetired: number;
  imagesMoved: number;
  sourcesMoved: number;
  tagsMoved: number;
  summariesMoved: number;
  /** Walking distance, ascent or a car park the survivor had no value for. */
  factsMoved: number;
  humanProtected: number;
  applied: boolean;
};

type Row = {
  id: number;
  name: string;
  lat: number;
  lon: number;
  status: string;
  municipality: string | null;
  summary: string | null;
  endorsement: number;
  field_layers: string;
  images: number;
  sources: number;
};

export function mergeDuplicateOutings(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: DedupeStats; groups: DuplicateGroup[] } {
  // The population is what the app shows (`buildWhere` in core/outings.ts), not just the
  // published half: a duplicate candidate is a duplicate on every surface that lists
  // candidates, and it is the one `publish` would promote next.
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.lat, o.lon, o.status, o.municipality, o.summary,
              o.endorsement, o.field_layers,
              (SELECT count(*) FROM image i      WHERE i.outing_id = o.id) AS images,
              (SELECT count(*) FROM source_ref s WHERE s.subject_kind = 'outing'
                                                   AND s.subject_id = o.id) AS sources
         FROM outing o
        WHERE o.status IN ('candidate', 'published')
        ORDER BY o.id`,
    )
    .all() as Row[];

  // Is this name this municipality's alone? Counted over the same population, because a
  // namesake the app never shows is not a name the family can confuse this one with.
  const townsPerKey = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.municipality) continue;
    const key = baseKey(r.name);
    if (!key) continue;
    if (!townsPerKey.has(key)) townsPerKey.set(key, new Set());
    townsPerKey.get(key)!.add(r.municipality);
  }

  const ceilingFor = (key: string): { m: number; reason: DuplicateGroup["ceilingReason"] } => {
    const lastWord = key.split(" ").pop() ?? "";
    if (LINEAR_SUFFIX.test(lastWord)) return { m: CEILING_LINEAR_M, reason: "linear" };
    if ((townsPerKey.get(key)?.size ?? 0) > 1) return { m: CEILING_SHARED_M, reason: "shared name" };
    return { m: CEILING_UNIQUE_M, reason: "unique name" };
  };

  // A row with no municipality cannot be grouped: NULL is not "the same place as the other
  // NULL" (575 candidates `geocode` has not reached), and pretending otherwise is the
  // invention ADR 0002 forbids.
  const buckets = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.municipality) continue;
    const key = baseKey(r.name);
    if (!key) continue;
    const bucket = `${key} ${r.municipality}`;
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket)!.push(r);
  }

  const groups: DuplicateGroup[] = [];

  for (const members of buckets.values()) {
    if (members.length < 2) continue;
    const key = baseKey(members[0]!.name);
    const { m: ceilingM, reason: ceilingReason } = ceilingFor(key);

    // Single-link: three anchors along one trail chain even where the ends are further
    // apart than the ceiling, which is the shape a mapped path actually has.
    const placed = new Set<number>();
    for (const seed of members) {
      if (placed.has(seed.id)) continue;
      const comp = [seed];
      placed.add(seed.id);
      for (let i = 0; i < comp.length; i += 1) {
        for (const other of members) {
          if (placed.has(other.id)) continue;
          if (haversineM(comp[i]!, other) <= ceilingM) {
            comp.push(other);
            placed.add(other.id);
          }
        }
      }
      if (comp.length < 2) continue;

      const claims = new Map(comp.map((r) => [r.id, humanClaim(db, r)]));
      // WHICH ROW STAYS: already on the deck, then how strongly the sources vouch for it,
      // then the OLDEST id.
      //
      // `published` leads for a reason that is not tidiness. A `candidate` can outrank its
      // published twin on endorsement, and 575 candidates have no `drive_minutes` at all —
      // so letting one win would reject the row that IS on the deck in favour of one that
      // `publish` cannot promote, and the place would leave the app until a later
      // `drive-times` and `publish`. Merging must never cost a card.
      //
      // Neither photographs nor a summary enter into it, and that is the point of merging
      // before retiring — the survivor inherits both either way, so ranking on them would
      // only trade away the one thing that CANNOT be moved: the slug. `names:qualify` makes
      // the same argument about `#/ort/pfullinger-sagenweg`; a slug is in the family's
      // bookmarks, and the oldest row is the one holding the unsuffixed one.
      const rank = (r: Row): number[] => [
        r.status === "published" ? 1 : 0,
        r.endorsement,
        -r.id,
      ];
      const survivor = [...comp].sort((a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        for (let i = 0; i < ra.length; i += 1) if (rb[i]! !== ra[i]!) return rb[i]! - ra[i]!;
        return 0;
      })[0]!;

      const asRow = (r: Row): DuplicateRow => ({
        outingId: r.id,
        name: r.name,
        status: r.status,
        endorsement: r.endorsement,
        hasSummary: Boolean(r.summary && r.summary.trim()),
        images: r.images,
        distanceM: Math.round(haversineM(survivor, r)),
        protectedBy: claims.get(r.id) ?? null,
      });

      const doomed: DuplicateRow[] = [];
      const spared: DuplicateRow[] = [];
      for (const r of comp) {
        if (r.id === survivor.id) continue;
        (claims.get(r.id) ? spared : doomed).push(asRow(r));
      }
      if (doomed.length === 0) {
        // Every loser is somebody's. Nothing to do, but say so rather than vanish it.
        if (spared.length > 0) {
          groups.push({
            key,
            municipality: survivor.municipality!,
            ceilingM,
            ceilingReason,
            spanM: Math.max(...spared.map((s) => s.distanceM)),
            survivor: asRow(survivor),
            doomed,
            spared,
          });
        }
        continue;
      }

      groups.push({
        key,
        municipality: survivor.municipality!,
        ceilingM,
        ceilingReason,
        spanM: Math.max(...[...doomed, ...spared].map((s) => s.distanceM), 0),
        survivor: asRow(survivor),
        doomed,
        spared,
      });
    }
  }

  const allDoomed = groups.flatMap((g) => g.doomed);
  const stats: DedupeStats = {
    considered: rows.length,
    groups: groups.filter((g) => g.doomed.length > 0).length,
    publishedRetired: allDoomed.filter((d) => d.status === "published").length,
    candidatesRetired: allDoomed.filter((d) => d.status === "candidate").length,
    imagesMoved: 0,
    sourcesMoved: 0,
    tagsMoved: 0,
    summariesMoved: 0,
    factsMoved: 0,
    humanProtected: groups.reduce((n, g) => n + g.spared.length, 0),
    applied: opts.apply === true,
  };

  if (opts.apply !== true || allDoomed.length === 0) return { stats, groups };

  const runId = startRun(db, "outings-dedupe");
  try {
    tx(db, () => {
      for (const g of groups) {
        if (g.doomed.length === 0) continue;
        for (const loser of g.doomed) {
          moveEvidence(db, loser.outingId, g.survivor.outingId, stats);
          db.prepare(
            `UPDATE outing
                SET status = 'rejected',
                    -- CAST, because node:sqlite binds every JS number as a double and
                    -- json_set would write 4596.0 where every reader wants an id.
                    extras = json_set(extras, '$.duplicate_of', CAST(? AS INTEGER)),
                    updated_at = ?
              WHERE id = ?`,
          ).run(g.survivor.outingId, nowIso(), loser.outingId);
        }
      }
    });
    finishRun(db, runId, "ok", stats);
  } catch (err) {
    finishRun(db, runId, "failed", stats, (err as Error).message);
    throw err;
  }

  return { stats, groups };
}

/**
 * Everything the losing row holds that the survivor does not, moved rather than dropped.
 *
 * A duplicate is a second independent harvest, so it is routinely the half that has the
 * photograph. Each move is guarded on the survivor not already holding the same thing, so a
 * re-run is a no-op and the unique indexes are never fought.
 */
function moveEvidence(db: Db, loserId: number, survivorId: number, stats: DedupeStats): void {
  // --- the facts the survivor is missing and the losing row happens to hold. A duplicate is
  // a second independent harvest, so this is routinely the half that got a summary out of
  // Wikipedia or a car park out of the OSM companions. Only ever onto a NULL, and never over
  // a `human` layer — which `humanClaim` has already made unreachable on both sides, and
  // which is checked here anyway because a guard for a family answer is not the place to
  // rely on a caller.
  const carried = `summary, walk_km, ascent_m, drive_minutes, drive_km, proximity_ring,
                   parking_lat, parking_lon, parking_distance_m, parking_note, field_layers`;
  const survivor = db
    .prepare(`SELECT ${carried} FROM outing WHERE id = ?`)
    .get(survivorId) as Record<string, unknown> & { field_layers: string };
  const donor = db
    .prepare(`SELECT ${carried} FROM outing WHERE id = ?`)
    .get(loserId) as Record<string, unknown> & { field_layers: string };

  let survivorLayers: Record<string, string> = {};
  let donorLayers: Record<string, string> = {};
  try {
    survivorLayers = JSON.parse(survivor.field_layers) as Record<string, string>;
    donorLayers = JSON.parse(donor.field_layers) as Record<string, string>;
  } catch {
    // Unparseable provenance is treated as "everything might be human": nothing moves.
    return;
  }

  const empty = (v: unknown): boolean =>
    v === null || v === undefined || (typeof v === "string" && v.trim() === "");

  // The car park is a point, so its four columns move together or not at all — half a car
  // park is a coordinate with no distance beside it, which is worse than none. The drive
  // travels as a group too, and it has to travel at all: a survivor `drive-times` has not
  // reached is one `publish` cannot promote, so a merge that dropped it would take the place
  // off the deck.
  const groupsOfFields: string[][] = [
    ["summary"],
    ["walk_km"],
    ["ascent_m"],
    ["drive_minutes", "drive_km", "proximity_ring"],
    ["parking_lat", "parking_lon", "parking_distance_m", "parking_note"],
  ];
  for (const fields of groupsOfFields) {
    const lead = fields[0]!;
    // EVERY column of the group has to be empty on the survivor, not just the one that leads
    // it. Gating on the lead alone let a survivor holding `parking_note` and no coordinates
    // have its note overwritten — with the donor's NULL, on a path whose whole rule is "only
    // ever onto a NULL".
    if (fields.some((f) => !empty(survivor[f]) || survivorLayers[f] === "human")) continue;
    if (empty(donor[lead])) continue;
    const sets = fields.map((f) => `${f} = ?`).join(", ");
    // NESTED, not one assignment per field. SQLite evaluates every right-hand side in a SET
    // list against the ORIGINAL row, so `field_layers = json_set(field_layers, …)` written
    // four times keeps only the last one and silently drops the other three.
    const layerSets = fields.reduce((expr) => `json_set(${expr}, ?, ?)`, "field_layers");
    db.prepare(
      `UPDATE outing SET ${sets}, field_layers = ${layerSets}, updated_at = ? WHERE id = ?`,
    ).run(
      ...fields.map((f) => donor[f] as never),
      ...fields.flatMap((f) => [`$.${f}`, donorLayers[f] ?? "harvested"] as never[]),
      nowIso(),
      survivorId,
    );
    if (lead === "summary") stats.summariesMoved += 1;
    else stats.factsMoved += 1;
  }

  // --- photographs, re-pointed and OTHERWISE UNTOUCHED.
  //
  // `is_primary` in particular is carried across exactly as it stands. It is the top key of
  // `IMAGE_ORDER` in core/outings.ts, so writing one decides which picture leads the card —
  // and only 4 of the corpus's 3 960 image rows carry it, none of them set by a pipeline
  // stage. An earlier draft promoted a moved picture to primary when the survivor had none,
  // which sounds tidy and is an assertion nobody made: it silently reordered Brillenhöhle's
  // gallery. Duplicate URLs are skipped rather than re-pointed, so the same photograph
  // reaching both rows does not become two.
  const held = new Set(
    (db.prepare("SELECT url FROM image WHERE outing_id = ?").all(survivorId) as Array<{
      url: string | null;
    }>).map((r) => r.url ?? ""),
  );
  for (const img of db
    .prepare("SELECT id, url FROM image WHERE outing_id = ?")
    .all(loserId) as Array<{ id: number; url: string | null }>) {
    if (held.has(img.url ?? "")) continue;
    db.prepare("UPDATE image SET outing_id = ? WHERE id = ?").run(survivorId, img.id);
    held.add(img.url ?? "");
    stats.imagesMoved += 1;
  }

  // --- source references. UNIQUE (subject_kind, subject_id, source_kind, external_id), so
  // the same article reaching both rows is skipped rather than re-pointed.
  for (const ref of db
    .prepare(
      `SELECT id, source_kind, external_id FROM source_ref
        WHERE subject_kind = 'outing' AND subject_id = ?`,
    )
    .all(loserId) as Array<{ id: number; source_kind: string; external_id: string | null }>) {
    const clash = db
      .prepare(
        `SELECT count(*) AS n FROM source_ref
          WHERE subject_kind = 'outing' AND subject_id = ? AND source_kind = ?
            AND external_id IS ?`,
      )
      .get(survivorId, ref.source_kind, ref.external_id) as { n: number };
    if (clash.n > 0) continue;
    db.prepare("UPDATE source_ref SET subject_id = ? WHERE id = ?").run(survivorId, ref.id);
    stats.sourcesMoved += 1;
  }

  // --- the answered facts. Every outing has an `outing_facts` row (`cluster` inserts one),
  // and `facts`, `nearby`, `approach` and `towers` fill it column by column from whatever
  // each row's own members happened to carry. Rejecting the loser without this drops all of
  // it, which is the opposite of "moving their evidence onto the row that stays" — and
  // `shade` in particular feeds the `cool` filter in `buildWhere`, so the merge could cost a
  // card its "Kühle Orte" qualification.
  //
  // Column by column, only onto a NULL, so nothing the survivor already answers is touched.
  // A per-user answer is not here at all: since migration 0023 those live in
  // `user_outing_facts`, and `humanClaim` has already spared any row carrying one.
  const factColumns = (
    db.prepare("SELECT name FROM pragma_table_info('outing_facts')").all() as Array<{
      name: string;
    }>
  ).map((c) => c.name).filter((c) => c !== "outing_id");
  const survivorFacts = db
    .prepare("SELECT * FROM outing_facts WHERE outing_id = ?")
    .get(survivorId) as Record<string, unknown> | undefined;
  const donorFacts = db
    .prepare("SELECT * FROM outing_facts WHERE outing_id = ?")
    .get(loserId) as Record<string, unknown> | undefined;
  if (survivorFacts && donorFacts) {
    const fill = factColumns.filter((c) => empty(survivorFacts[c]) && !empty(donorFacts[c]));
    if (fill.length > 0) {
      db.prepare(
        `UPDATE outing_facts SET ${fill.map((c) => `${c} = ?`).join(", ")} WHERE outing_id = ?`,
      ).run(...fill.map((c) => donorFacts[c] as never), survivorId);
      stats.factsMoved += fill.length;
    }
  }

  // --- payoff tags. A card that loses its twin must not lose the payoff the twin carried:
  // "Rutschen" on the losing row is why the family would have gone.
  for (const tag of db
    .prepare("SELECT tag_id, confidence, evidence FROM outing_tag WHERE outing_id = ?")
    .all(loserId) as Array<{ tag_id: number; confidence: number | null; evidence: string | null }>) {
    const res = db
      .prepare(
        `INSERT INTO outing_tag (outing_id, tag_id, confidence, evidence)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(outing_id, tag_id) DO NOTHING`,
      )
      .run(survivorId, tag.tag_id, tag.confidence, tag.evidence);
    if (Number(res.changes) > 0) stats.tagsMoved += 1;
  }
}
