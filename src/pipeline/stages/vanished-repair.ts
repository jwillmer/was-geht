import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { discard } from "../exclusions.ts";
import { summarySaysGone } from "./cluster.ts";
import { remainsMentions } from "./denkmal.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Retire the cards that promise a castle, stand where it was, and have nothing else.
 *
 * WHAT THIS IS NOT. It is not "retire the vanished castles". 97 published summaries carry
 * `abgegangen` and most of them are perfectly good afternoons: `Burg Hustneck` has a cave
 * 21 m from the anchor and a Kneippbecken, a bbq and toilets around it; `Burg Schorren` is
 * two cave mouths in a cliff above the Emstal; `Burgstelle Isenburg` has a `Hütte ehem. Burg`
 * with a fireplace at 69 m and a register record naming the Ringgraben. A walk to a hilltop
 * where a castle stood is a real outing, and `look_at_only` is already the honest label for
 * the quieter ones — a label, not a deletion.
 *
 * WHAT IT IS. The intersection of three absences, every one of them a statement some source
 * actually made rather than a gap in our own coverage:
 *
 *  1. **A source says the named thing is not there** — `summarySaysGone`, the same predicate
 *     `cluster` uses to refuse a vanished anchor its kind-derived payoff.
 *  2. **Neither the name nor the summary names anything physically on the ground** — no
 *     Mauer, Rest, Graben, Wall, Fundament, Gewölbe, Bergfried, Turmhügel, Ruine, Schutt,
 *     Quader, Erdwerk or Steinhaufen, through `remainsMentions`.
 *  3. **The outing holds nothing else at all**: no companion POI of any role — not a bench,
 *     not a bus shelter, not a waymark, not a playground four hundred metres off — no
 *     picture, and no payoff tag.
 *
 * THE ONE INVERSION OF `remainsMentions`, AND IT MATTERS. `denkmal:vanished` calls it with
 * the outing's NAME so that `Ruine Lichteneck` cannot vouch for itself; there the scrub makes
 * the rule more conservative, because a hit means "leave this card alone". Here a hit means
 * "keep this card", so scrubbing the name would make the rule more AGGRESSIVE — and it
 * measurably does: with the name scrubbed the sweep condemns `Burgrest Fischburg`, whose
 * article title is Wikipedia asserting that a Burgrest is what is there. So this pass reads
 * name and summary together, unscrubbed. That is the whole of the difference between the two
 * call sites and it is worth one sentence in any future edit.
 *
 * MEASURED ON THE LIVE CORPUS, 2026-09-02. 1 073 published outings; 103 whose summary says
 * the thing is gone; 70 of those name nothing on the ground; **6 of those hold no companion,
 * no picture and no payoff; 4 survive gate 2 and are retired.** The two spared are the
 * measurement's own evidence that gate 2 is load-bearing rather than decorative:
 * `Burgruine Döffingen` (*"Wall- und Grabenbefunde"* still readable in the relief) and
 * `Burg Dietenburg` (*"die Überreste der mittelalterlichen Dietenburg"*) are empty by every
 * other test and are kept because the register says something is there.
 *
 * FALSE-CONDEMN RATE: 0 of 4, hand-audited, and n = 4 is a thin measurement that should be
 * said out loud. The four are `Burg Weiler (Bechingen)` (60 min, a Flurbereich called
 * Weilerstock), `Burg Hohloch` (49 min; the register's own record reads *"Spuren der
 * Befestigung … sind heute im Gelände nicht mehr sichtbar"*), `Ranzenburg` (57 min) and
 * `Wasserburg Asenheim` (59 min, and `approach` could not even find it a car park).
 *
 * WHAT WAS MEASURED AND KILLED. Dropping gate 3 from "no companion at all" to "no companion
 * that earns a payoff" reaches 19 published rows instead of 4 and is wrong about 8 of them —
 * a **42% false-condemn rate**, worse than the 28% that killed the last rule of this shape.
 * It retires `Burg Steinhilben`, whose playground is 29 m from the car; `Burg Mündelstein`,
 * which has a viewpoint at 16 m; `Burg Mähringen`, fourteen minutes away with an Einkehr, a
 * toilet and two playgrounds. The lesson is that the family does not drive to a name, and a
 * bench, a Wasserspielplatz or a bus shelter is evidence that somebody thought this spot was
 * worth putting something on. See `docs/findings.md`.
 *
 * THE EXCLUSION IS SOFT (`gone`, ADR 0004). Every gate here is an absence, and absences are
 * exactly what a later harvest can fill: one OSM bench, one Commons photograph or one
 * register record describing a Graben makes the row admissible again, and `reopen()` can lift
 * a soft exclusion when it does. Contrast `cluster:repair`, which writes `not_an_outing` —
 * a residential street will never stop being a residential street.
 *
 * IT REJECTS, IT NEVER DELETES, for the reason `cluster:repair` gives: a rejected outing is
 * the record that we looked at this and refused it, and `publish` only ever promotes a
 * `candidate`, so the rejection sticks.
 *
 * WHAT IT REFUSES TO TOUCH. Anything the family has decided about — a `human` entry in
 * `field_layers`, a visit, a snooze, a collection, a hand-set payoff tag — counted and
 * printed rather than skipped in silence.
 */

export type VanishedRow = {
  outingId: number;
  name: string;
  status: string;
  endorsement: number;
  driveMinutes: number | null;
  summary: string;
  /** Left alone because a human has decided something about this outing. */
  protectedBy: string | null;
};

/** A row that says the thing is gone but keeps its card, and the gate that kept it. */
export type SparedRow = {
  outingId: number;
  name: string;
  status: string;
  because: KeepReason;
  /** The evidence itself — the remains word, or what is standing nearby. */
  evidence: string;
};

export type KeepReason =
  | "names something on the ground"
  | "has a companion nearby"
  | "has a picture"
  | "has a payoff"
  | "the family has decided about it";

export type VanishedStats = {
  /** Rows whose summary says the named thing is not there. */
  saysGone: number;
  /** Of those, rows naming nothing physically on the ground, in name or summary. */
  namesNothing: number;
  publishedRetired: number;
  candidatesRetired: number;
  humanProtected: number;
  /**
   * Rejected with no exclusion written, because the row carries no anchor POI to key one off.
   * Zero on 2026-09-02 — every published and candidate outing has exactly one anchor — and
   * counted anyway, because a rejection with no key is one `cluster` can propose again and
   * the silence would look identical to a clean run.
   */
  rejectedWithoutAKey: number;
  applied: boolean;
};

type Row = {
  id: number;
  name: string;
  summary: string | null;
  status: string;
  endorsement: number;
  drive_minutes: number | null;
  field_layers: string;
  companions: number;
  images: number;
  payoffs: number;
  poi_id: number | null;
  external_id: string | null;
  source_kind: string | null;
  poi_name: string | null;
  poi_lat: number | null;
  poi_lon: number | null;
};

/**
 * Why this outing is a human's business and not the pipeline's, or null if it is not.
 *
 * Deliberately the same five questions `cluster:repair` asks, and the same answer to an
 * unparseable `field_layers`: treated as "nothing is human". That costs a refusal we should
 * have made, never a human answer we overwrote — and on a REJECTION that is the right side to
 * be wrong on, which is the opposite of the call `names:qualify` makes about a rename.
 */
function humanClaim(db: Db, outingId: number, fieldLayers: string): string | null {
  try {
    const layers = JSON.parse(fieldLayers) as Record<string, string>;
    const fields = Object.entries(layers)
      .filter(([, v]) => v === "human")
      .map(([k]) => k);
    if (fields.length > 0) return `human field: ${fields.join(", ")}`;
  } catch {
    // see the note above
  }

  const one = (sql: string): boolean => (db.prepare(sql).get(outingId) as { n: number }).n > 0;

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
  // `evidence IS NULL` is the shape a hand-set payoff tag takes in this schema; see the same
  // guard in `cluster-repair.ts` for why matching only a `human:` prefix was dead code.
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

/**
 * Does anything at all say there is something here?
 *
 * Pure and exported so a test can state the rule without a database. The name and the summary
 * are read TOGETHER and unscrubbed — see the note on the inversion above.
 */
export function namesSomethingOnTheGround(name: string, summary: string): boolean {
  return remainsMentions("", `${name} ${summary}`).length > 0;
}

export function retireVanishedEmpty(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: VanishedStats; doomed: VanishedRow[]; spared: SparedRow[] } {
  // The population is every row the app can show. `rejected` is left out on purpose: it is
  // already refused, and re-deciding it would rewrite the record of why.
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.summary, o.status, o.endorsement, o.drive_minutes, o.field_layers,
              (SELECT count(*) FROM outing_poi op
                WHERE op.outing_id = o.id AND op.role <> 'anchor')          AS companions,
              (SELECT count(*) FROM image i WHERE i.outing_id = o.id)        AS images,
              (SELECT count(*) FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
                WHERE ot.outing_id = o.id AND t.kind = 'payoff')             AS payoffs,
              p.id AS poi_id, p.external_id, p.source_kind,
              p.name AS poi_name, p.lat AS poi_lat, p.lon AS poi_lon
         FROM outing o
         LEFT JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
         LEFT JOIN poi p         ON p.id = op.poi_id
        WHERE o.status IN ('candidate', 'published', 'stale')
        ORDER BY o.status DESC, o.drive_minutes, o.id`,
    )
    .all() as Row[];

  const stats: VanishedStats = {
    saysGone: 0,
    namesNothing: 0,
    publishedRetired: 0,
    candidatesRetired: 0,
    humanProtected: 0,
    rejectedWithoutAKey: 0,
    applied: opts.apply === true,
  };

  const doomed: VanishedRow[] = [];
  const spared: SparedRow[] = [];
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const r of rows) {
    if (!summarySaysGone(r.summary)) continue;
    const summary = r.summary!; // summarySaysGone rejects null
    stats.saysGone++;

    const remains = remainsMentions("", `${r.name} ${summary}`);
    if (remains.length > 0) {
      spared.push({
        outingId: r.id,
        name: r.name,
        status: r.status,
        because: "names something on the ground",
        evidence: [...new Set(remains.map((m) => m.toLowerCase()))].join(", "),
      });
      continue;
    }
    stats.namesNothing++;

    // Three absences, reported apart so the output says which one saved a card. The order is
    // cheapest-signal-first only for the reader; all three are already in the row.
    if (r.companions > 0) {
      spared.push({
        outingId: r.id,
        name: r.name,
        status: r.status,
        because: "has a companion nearby",
        evidence: `${r.companions} POI${r.companions === 1 ? "" : "s"} attached`,
      });
      continue;
    }
    if (r.images > 0) {
      spared.push({
        outingId: r.id,
        name: r.name,
        status: r.status,
        because: "has a picture",
        evidence: `${r.images} image${r.images === 1 ? "" : "s"}`,
      });
      continue;
    }
    if (r.payoffs > 0) {
      spared.push({
        outingId: r.id,
        name: r.name,
        status: r.status,
        because: "has a payoff",
        evidence: `${r.payoffs} payoff tag${r.payoffs === 1 ? "" : "s"}`,
      });
      continue;
    }

    const protectedBy = humanClaim(db, r.id, r.field_layers);
    const entry: VanishedRow = {
      outingId: r.id,
      name: r.name,
      status: r.status,
      endorsement: r.endorsement,
      driveMinutes: r.drive_minutes,
      summary,
      protectedBy,
    };
    if (protectedBy) {
      stats.humanProtected++;
      spared.push({
        outingId: r.id,
        name: r.name,
        status: r.status,
        because: "the family has decided about it",
        evidence: protectedBy,
      });
      continue;
    }
    doomed.push(entry);
    if (r.status === "candidate") stats.candidatesRetired++;
    else stats.publishedRetired++;
  }

  if (opts.apply === true && doomed.length > 0) {
    const runId = startRun(db, "vanished-repair");
    try {
      tx(db, () => {
        const reject = db.prepare(
          "UPDATE outing SET status = 'rejected', updated_at = ? WHERE id = ?",
        );
        const now = nowIso();
        for (const d of doomed) {
          const r = byId.get(d.outingId)!;
          // Keyed off the ANCHOR POI, not the outing, for the reason `cluster:repair` gives:
          // the POI is what `cluster` looks the geohash+name key up with, and the two agree
          // only while the outing still carries its anchor's name.
          if (r.poi_id !== null && r.poi_lat !== null && r.poi_lon !== null) {
            discard(
              db,
              {
                anchorPoiId: r.poi_id,
                lat: r.poi_lat,
                lon: r.poi_lon,
                name: r.poi_name,
                ...(r.source_kind === "wikidata"
                  ? { wikidataId: r.external_id! }
                  : { osmId: r.external_id! }),
              },
              "gone",
              {
                note: "a source says it is gone; nothing on the ground, no companion, no picture",
                decidedBy: "pipeline",
              },
            );
          } else {
            stats.rejectedWithoutAKey++;
          }
          reject.run(now, d.outingId);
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
