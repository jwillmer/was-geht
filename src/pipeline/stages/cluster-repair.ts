import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { discard } from "../exclusions.ts";
import { NAME_CREDENTIALLED_KINDS, notADestination, type OsmTags } from "../taxonomy.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Retire the outings the name sweep anchored on something that is not a place you can go.
 *
 * Fixing `cluster.ts` stops the next run making more of them; it does nothing about the
 * rows already on the site. 45 published outings are anchored on a POI whose own tags say
 * it is a road, a Kita, a bus stop or a shop — `Nebelhöhlestraße` (a residential street ten
 * minutes away), `Zwergenwäldchen` (a second-hand children's clothes shop),
 * `Kindergruppen Zwergenreich e.V.` (a private Kita). 7% of the published corpus, which
 * sounds survivable and is not: none of them can ever earn an endorsement, and "Entdecken"
 * shows least-endorsed FIRST, so they are five of the first twenty cards the family sees
 * and the first thing every photo stage spends its budget on.
 *
 * A COMMAND RATHER THAN A MIGRATION, for the reason `photos:repair` is one: the rule is
 * TypeScript. `notADestination` reads a JSON tag blob against three closed sets and two
 * presence tests, which SQLite's SQL cannot express, so a migration could only carry
 * hardcoded outing ids — and
 * those denote different places in a database rebuilt with `db:reset`.
 *
 * IT REJECTS, IT NEVER DELETES. A rejected outing is the record that we looked at this and
 * refused it; deleting one loses that and invites the next `cluster` run to propose it
 * again. `publish` only ever promotes `status = 'candidate'`, so a rejection sticks, and the
 * `not_an_outing` exclusion this writes is hard (ADR 0004) so clustering skips the anchor
 * for good even if the gate above it is ever loosened.
 *
 * IT SWEEPS CANDIDATES TOO. 75 of them are the same thing, and it is worth being exact
 * about how much that matters: today every one is beyond the hour, so `publish` at its
 * default would leave them where they are. But `--max-drive` is a flag, and every one of
 * those 75 is a row a human curating through the MCP server is otherwise offered. The named
 * streets ten minutes from home are already in the published half of this list; these are
 * the same names further out.
 *
 * WHAT IT REFUSES TO TOUCH. Anything the family has decided about: a `human` entry in
 * `field_layers`, a visit, a snooze, a hand-set payoff tag, a place in a collection. Those
 * are counted and printed separately rather than skipped silently — if the family has been
 * to the Kita playground and rated it, the pipeline is wrong and their answer stands
 * (CONTEXT.md, "field layer"). Today the count is zero; the guard is for the run after the
 * next one.
 */

export type RetiredRow = {
  outingId: number;
  name: string;
  status: string;
  endorsement: number;
  driveMinutes: number | null;
  /** The tag that refused it, printed as the evidence rather than as a verdict. */
  refusal: string;
  /** Left alone because a human has decided something about this outing. */
  protectedBy: string | null;
};

export type RetireStats = {
  considered: number;
  publishedRetired: number;
  candidatesRetired: number;
  /** Left alone because the family had already said something about them. */
  humanProtected: number;
  applied: boolean;
};

type Row = {
  id: number;
  name: string;
  status: string;
  endorsement: number;
  drive_minutes: number | null;
  field_layers: string;
  poi_id: number;
  external_id: string;
  source_kind: string;
  kind: string;
  tags: string;
  poi_name: string | null;
  poi_lat: number;
  poi_lon: number;
};

/**
 * Why this outing is a human's business and not the pipeline's, or null if it is not.
 *
 * Exported because every stage that RETIRES a row owes the family the same guard, and a
 * second copy of it would be a second chance to forget one of the five tables. `outings:dedupe`
 * is the other caller.
 */
export function humanClaim(db: Db, row: { id: number; field_layers: string }): string | null {
  try {
    const layers = JSON.parse(row.field_layers) as Record<string, string>;
    const fields = Object.entries(layers)
      .filter(([, v]) => v === "human")
      .map(([k]) => k);
    if (fields.length > 0) return `human field: ${fields.join(", ")}`;
  } catch {
    // Unparseable layers are treated as "nothing is human". Same direction `facts` takes:
    // it may cost a refusal we should have made, never a human answer we overwrote.
  }

  const one = (sql: string): boolean =>
    (db.prepare(sql).get(row.id) as { n: number }).n > 0;

  if (one("SELECT count(*) AS n FROM visit WHERE outing_id = ?")) return "visited";
  if (one("SELECT count(*) AS n FROM snooze WHERE outing_id = ?")) return "snoozed";
  if (one("SELECT count(*) AS n FROM collection_item WHERE outing_id = ?")) return "in a collection";
  // An answer somebody typed standing in front of the place. Since migration 0023 those live
  // in a per-user overlay rather than stamping `field_layers`, so without this line the check
  // above would stop seeing them and the stage would retire rows a person had claimed.
  // Deliberately not scoped to one account: ANY person's answer is a human claim.
  if (one("SELECT count(*) AS n FROM user_outing_facts WHERE outing_id = ?")) {
    return "a person answered a fact";
  }
  // Both shapes, because only one of them can occur today and it is not the obvious one.
  // Nothing in the repo writes a `human:` evidence prefix — `cluster.ts` is the only writer
  // of `outing_tag` and it always writes "kind/name evidence at clustering". What
  // `cluster.ts` actually PRESERVES across a re-run is `evidence IS NULL` (its DELETE is
  // gated on `evidence IS NOT NULL`), so a NULL is the shape a hand-set tag takes in this
  // schema. Matching only the prefix made this guard dead code.
  if (
    one(
      `SELECT count(*) AS n FROM outing_tag
        WHERE outing_id = ? AND (evidence IS NULL OR evidence LIKE 'human:%')`,
    )
  ) {
    return "hand-tagged";
  }
  return null;
}

export function retireNonDestinations(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: RetireStats; doomed: RetiredRow[]; spared: RetiredRow[] } {
  // Only the anchor. A road or a Kita attached to a real outing as a companion is context
  // and harmless; it is being the NAMED thing that makes it a dud.
  //
  // The kind filter is `NAME_CREDENTIALLED_KINDS`, the same list `cluster` drops on, read
  // from the same constant so the two cannot drift: fixing `cluster` stops the next run
  // making more of these, and only this command clears the ones already on the site.
  const kinds = [...NAME_CREDENTIALLED_KINDS];
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.status, o.endorsement, o.drive_minutes,
              o.field_layers, p.id AS poi_id, p.external_id, p.source_kind, p.kind, p.tags,
              p.name AS poi_name, p.lat AS poi_lat, p.lon AS poi_lon
         FROM outing o
         JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
         JOIN poi p         ON p.id = op.poi_id
        WHERE o.status IN ('candidate', 'published', 'stale')
          AND p.kind IN (${kinds.map(() => "?").join(", ")})
        ORDER BY o.status DESC, o.endorsement, o.drive_minutes, o.id`,
    )
    .all(...kinds) as Row[];

  const doomed: RetiredRow[] = [];
  const spared: RetiredRow[] = [];

  for (const r of rows) {
    let tags: OsmTags;
    try {
      const parsed = JSON.parse(r.tags) as unknown;
      // `null` parses without throwing, and `notADestination` indexes straight into this.
      if (typeof parsed !== "object" || parsed === null) continue;
      tags = parsed as OsmTags;
    } catch {
      continue;
    }
    const refusal = notADestination(tags);
    if (!refusal) continue;

    const protectedBy = humanClaim(db, r);
    const entry: RetiredRow = {
      outingId: r.id,
      name: r.name,
      status: r.status,
      endorsement: r.endorsement,
      driveMinutes: r.drive_minutes,
      refusal,
      protectedBy,
    };
    if (protectedBy) spared.push(entry);
    else doomed.push(entry);
  }

  const stats: RetireStats = {
    considered: rows.length,
    publishedRetired: doomed.filter((d) => d.status !== "candidate").length,
    candidatesRetired: doomed.filter((d) => d.status === "candidate").length,
    humanProtected: spared.length,
    applied: opts.apply === true,
  };

  if (opts.apply === true && doomed.length > 0) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const runId = startRun(db, "cluster-repair");
    try {
      tx(db, () => {
        const reject = db.prepare(
          "UPDATE outing SET status = 'rejected', updated_at = ? WHERE id = ?",
        );
        for (const d of doomed) {
          const r = byId.get(d.outingId)!;
          // Every key this thing can come back under, so a re-harvest under a fresh OSM id
          // still matches on geohash+name (ADR 0004). `anchor_poi` and `osm_id` are the two
          // `cluster` checks by name; `facts` reaches for `tags._osm_id`, which no harvest
          // has ever written, so its no-access discards carry the geohash key alone.
          //
          // The geohash key is built from the POI, not from the outing, because the POI is
          // what `cluster` looks the key up with. The two agree only while the outing still
          // carries its anchor's name, and it need not: the name can come from a member
          // fallback, or a human can rename the outing. Keying on the outing would then
          // write a key nothing ever queries.
          discard(
            db,
            {
              anchorPoiId: r.poi_id,
              lat: r.poi_lat,
              lon: r.poi_lon,
              name: r.poi_name,
              ...(r.source_kind === "wikidata"
                ? { wikidataId: r.external_id }
                : { osmId: r.external_id }),
            },
            "not_an_outing",
            { note: `anchor tagged ${d.refusal}`, decidedBy: "pipeline" },
          );
          reject.run(nowIso(), d.outingId);
        }
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, doomed, spared };
}
