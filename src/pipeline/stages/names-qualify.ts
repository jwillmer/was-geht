import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { normalizeName } from "../../lib/geo.ts";
import { finishRun, startRun } from "../run.ts";

/**
 * Qualify an outing's name with its municipality where the corpus cannot tell two places
 * apart — `Grabhügel` becomes `Grabhügel (Neustetten)`.
 *
 * WHAT THE PROBLEM IS, MEASURED. Of the 1 150 published outings on 2026-09-02, **132 carry a
 * name that is not unique among published rows** and 165 among the rows the app actually
 * shows (`status IN ('candidate','published')` — `buildWhere` in `core/outings.ts`):
 * `Waldspielplatz` on 27 outings, `Grillplatz` on 17, `Grillhütte` on 16, `Wasserspielplatz`
 * on 15, `Wildgehege` on 13, `Keltische Viereckschanze` on 10, `Burgstall` on 10. Those rows
 * are measurably the worst-served in the corpus: **64% of them hold no image (85 of 132)
 * against 34% (343 of 1 018) of the uniquely named ones**, because every downstream search —
 * Commons, the open web, Google Maps — keys on the name and a name shared by 27 places
 * cannot be searched with.
 *
 * THE PREDICATE, AND WHY IT IS THIS ONE. A qualifier is appended **only where the corpus
 * itself is the evidence that the name is ambiguous**: another outing the app shows carries
 * the same base name, and that namesake is somewhere else. So:
 *
 *  1. **Another visible outing shares the base name.** Grouping is on the base name — the
 *     name with a trailing `(…)` removed — rather than on the stored name, so that the group
 *     stays whole across runs. Without it the pass would be unstable: once 26 of 27
 *     `Waldspielplatz` rows are qualified, the 27th looks unique and a newly clustered 28th
 *     would keep a bare name while its namesakes carry one.
 *  2. **The municipality separates it from at least one namesake.** Where every member of a
 *     group sits in the same municipality — `Pfullinger Sagenweg` twice in Pfullingen,
 *     `Brillenhöhle` twice in Blaubeuren — the qualifier distinguishes nothing and the name
 *     is a proper one already. 40 rows (24 published) decline here. This is the hard half of
 *     the brief: qualification has to actually qualify.
 *
 * And three declines that are the ADR 0002 answer rather than a fallback:
 *
 *  - **No municipality, no qualifier.** 575 rows, every one a candidate that `geocode` has
 *    not reached; NULL is the correct value and inventing a district or a nearest town is
 *    exactly the invention that ADR forbids.
 *  - **A name that already ends in `(…)` is already qualified** — `Ruine Limburg (Schwäbische
 *    Alb)`, `Weilerburg (Rottenburg)`, 47 rows of them, mostly German Wikipedia's own
 *    disambiguation reaching us through the harvest. It is also what makes this pass
 *    idempotent: a second run sees its own work and declines it, so `Grabhügel (Neustetten)
 *    (Neustetten)` cannot happen.
 *  - **A name that already names its municipality** says where it is without help;
 *    `Waldspielplatz Grafenberg (Grafenberg)` is noise. That gate fires on 0 rows today, the
 *    three `Naturlehrpfad Jettingen-…` rows it was built for being declined one rule earlier.
 *
 * WHAT IS DELIBERATELY NOT QUALIFIED. A name that is unique in the corpus, single word or
 * not. 177 of the 311 single-word published names are unique, and reading them is the whole
 * argument: `Nebelhöhle`, `Schönbergturm`, `Ödenburg`, `Sibyllenloch`, `Aileswasensee` are
 * proper names of one place each, and `Nebelhöhle (Sonnenbühl)` adds a word and no
 * information. Word count is not the signal; ambiguity is.
 *
 * A SECOND EVIDENCE CHANNEL WAS MEASURED AND DECLINED. `poi` holds 38 551 raw records, so a
 * name carried by two POIs far apart is evidence that the name denotes more than one thing in
 * the region even when only one of them became an outing. At a 2 km spread it reaches 20
 * further published rows and it is genuinely tempting — `Wehrturm` (two, 56 km apart),
 * `Grotte` (99 km), `Waldheim` (84 km), `Naturkundemuseum` (35 km), `Spielplatz Bahnhofstraße`
 * (73 km). It was refused because it cannot tell those from ONE thing mapped in several
 * places: `Traufgang Felsenmeersteig` is four trailhead nodes and a relation strung along
 * 4.2 km of one hiking trail, `Geologischer Erlebnispfad Rotmurg` two nodes on 5.7 km of
 * another. The node/way split does not separate them (the trail is nodes, `Wehrturm` is a way
 * and a node), and raising the threshold until the trails fall out is choosing a number to
 * make the answer come out right. ADR 0002: a rule that cannot tell two cases apart declines
 * both.
 *
 * WHAT IT KEEPS CONSISTENT. `name_norm` is rewritten through `normalizeName`, the same
 * function every other writer uses; `q=` search is `name_norm LIKE %…%`, so appending can
 * only widen what matches. **`slug` is never touched** — it is in the URLs the family has
 * bookmarked (`#/ort/pfullinger-sagenweg`). `outing_fts` needs nothing: it is `content=''`,
 * holds 0 rows and no code in this repo reads or writes it. `outing_embedding` needs nothing
 * either, but does need a run: `buildIndex` hashes name and municipality into `source_hash`,
 * so the next `index` re-embeds exactly the renamed rows and nothing else.
 *
 * WHAT IT REFUSES TO TOUCH. A `human` name layer, and an outing whose `field_layers` will not
 * parse — for a field a person may have set, an unreadable provenance blob is not permission.
 * Today both counts are zero and both are printed anyway. `rejected` rows are outside the
 * population as well, and that one is not squeamishness: `facts` writes its `no_public_access`
 * exclusion under `geohashNameKey(outing.lat, outing.lon, outing.name)`, and `listRejected`
 * and `facts:repair` both look the reason back up by that key. Renaming a rejected row would
 * silently orphan the record of why it was refused.
 */

/**
 * A trailing parenthesis — how German place names and this stage both carry a qualifier.
 * Anchored at the end, so `Kneipp- Gesundheitsanlage (Bad Urach)` loses only the last group
 * and a mid-name bracket is left alone.
 */
const TRAILING_QUALIFIER = /\s*\([^()]*\)\s*$/u;

/** The name with any trailing qualifier removed. What namesakes are grouped on. */
export function baseOutingName(name: string): string {
  return name.replace(TRAILING_QUALIFIER, "").trim();
}

/**
 * The name this outing should carry once its municipality is taken into account, or `null`
 * where qualifying it would add nothing.
 *
 * Pure, and exported, because `cluster` has to be able to recognise a qualified name it did
 * not write — see the comment on its `UPDATE` — and a second copy of these four rules would
 * drift from these ones.
 */
export function qualifiedOutingName(name: string, municipality: string | null): string | null {
  const muni = municipality?.trim() ?? "";
  if (!muni) return null; // ADR 0002: no municipality is a correct value, not a gap to fill
  if (TRAILING_QUALIFIER.test(name)) return null; // already qualified, by us or by upstream

  // Already says where it is. Two forms, because the whole municipality can be one short
  // word (`Tiergarten Ulm` in Ulm) that the token test below drops as noise, while the
  // distinctive word of a long one is what a name actually repeats (`Freibad Kirchheim` in
  // Kirchheim unter Teck). Four characters is the floor because it is what keeps the
  // administrative filler out: `an`, `am`, `ob`, `im`, `bei`, `bad`, `der`, `dem`, `auf`.
  const nameNorm = normalizeName(name);
  const muniNorm = normalizeName(muni);
  if (` ${nameNorm} `.includes(` ${muniNorm} `)) return null;
  const nameTokens = new Set(nameNorm.split(" "));
  if (
    muniNorm
      .split(" ")
      .filter((t) => t.length >= 4)
      .some((t) => nameTokens.has(t))
  ) {
    return null;
  }

  return `${name} (${muni})`;
}

export type DeclineReason =
  | "a human set this name"
  | "field_layers will not parse"
  | "no municipality"
  | "already carries a qualifier"
  | "the name already names its municipality"
  | "every namesake is in the same municipality";

export type QualifiedRow = {
  outingId: number;
  slug: string;
  status: string;
  from: string;
  to: string;
  municipality: string;
  /** How many outings the app shows under this base name, this one included. */
  namesakes: number;
};

export type DeclinedRow = {
  outingId: number;
  name: string;
  status: string;
  municipality: string | null;
  namesakes: number;
  because: DeclineReason;
};

export type QualifyStats = {
  /** Rows the app shows, and therefore rows this pass looks at. */
  considered: number;
  /** Of those, rows sharing a base name with another. */
  ambiguous: number;
  renamed: number;
  renamedPublished: number;
  declined: Record<DeclineReason, number>;
  /**
   * Renamed rows whose new name is STILL shared with another renamed row, because the group
   * spans several municipalities and more than one of them holds two. Reported rather than
   * resolved: a second qualifier would be a guess about which of the two a family means.
   */
  stillSharingAName: number;
  applied: boolean;
};

type Row = {
  id: number;
  slug: string;
  name: string;
  municipality: string | null;
  status: string;
  field_layers: string;
};

/**
 * Who set this outing's name, read from its `field_layers`.
 *
 * `unreadable` is its own answer rather than being folded into `pipeline`, and both callers
 * treat it as off-limits: for a field a person may have set, a provenance blob that will not
 * parse is not permission. `cluster:repair` takes the opposite side on a REJECTION, where a
 * wrong guess costs a refusal we should have made; here it would cost the family's own words.
 */
export function fieldProvenance(
  fieldLayers: string,
  field: string,
): "human" | "unreadable" | "pipeline" {
  try {
    const layers = JSON.parse(fieldLayers) as unknown;
    if (typeof layers !== "object" || layers === null) return "unreadable";
    return (layers as Record<string, unknown>)[field] === "human" ? "human" : "pipeline";
  } catch {
    return "unreadable";
  }
}

export function nameProvenance(fieldLayers: string): "human" | "unreadable" | "pipeline" {
  return fieldProvenance(fieldLayers, "name");
}

export function qualifyOutingNames(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: QualifyStats; renamed: QualifiedRow[]; declined: DeclinedRow[] } {
  // The population is what the app shows — `buildWhere` in `core/outings.ts` selects exactly
  // this — because two cards a family cannot tell apart are two cards a family cannot tell
  // apart whatever their status.
  const rows = db
    .prepare(
      `SELECT id, slug, name, municipality, status, field_layers
         FROM outing
        WHERE status IN ('candidate','published')
        ORDER BY name, id`,
    )
    .all() as Row[];

  type Group = { rows: Row[]; municipalities: Set<string>; anyUnknown: boolean };
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const key = normalizeName(baseOutingName(r.name));
    if (!key) continue; // a name that normalises to nothing groups with nothing
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { rows: [], municipalities: new Set(), anyUnknown: false }));
    g.rows.push(r);
    const muni = r.municipality?.trim() ?? "";
    if (muni) g.municipalities.add(normalizeName(muni));
    else g.anyUnknown = true;
  }

  const stats: QualifyStats = {
    considered: rows.length,
    ambiguous: 0,
    renamed: 0,
    renamedPublished: 0,
    declined: {
      "a human set this name": 0,
      "field_layers will not parse": 0,
      "no municipality": 0,
      "already carries a qualifier": 0,
      "the name already names its municipality": 0,
      "every namesake is in the same municipality": 0,
    },
    stillSharingAName: 0,
    applied: opts.apply === true,
  };

  const renamed: QualifiedRow[] = [];
  const declined: DeclinedRow[] = [];

  for (const r of rows) {
    const key = normalizeName(baseOutingName(r.name));
    const group = groups.get(key);
    if (!group || group.rows.length < 2) continue;
    stats.ambiguous++;

    const namesakes = group.rows.length;
    const refuse = (because: DeclineReason): void => {
      stats.declined[because]++;
      declined.push({
        outingId: r.id,
        name: r.name,
        status: r.status,
        municipality: r.municipality,
        namesakes,
        because,
      });
    };

    const provenance = nameProvenance(r.field_layers);
    if (provenance === "unreadable") {
      refuse("field_layers will not parse");
      continue;
    }
    if (provenance === "human") {
      refuse("a human set this name");
      continue;
    }

    // A qualifier only qualifies if it separates this row from a namesake. An unknown
    // municipality inside the group counts as "somewhere else" — the evidence does not say
    // the two are in the same place, and the row it protects is the published one.
    if (!group.anyUnknown && group.municipalities.size <= 1) {
      refuse("every namesake is in the same municipality");
      continue;
    }

    const to = qualifiedOutingName(r.name, r.municipality);
    if (to === null) {
      const muni = r.municipality?.trim() ?? "";
      if (!muni) refuse("no municipality");
      else if (TRAILING_QUALIFIER.test(r.name)) refuse("already carries a qualifier");
      else refuse("the name already names its municipality");
      continue;
    }

    stats.renamed++;
    if (r.status === "published") stats.renamedPublished++;
    renamed.push({
      outingId: r.id,
      slug: r.slug,
      status: r.status,
      from: r.name,
      to,
      municipality: r.municipality!.trim(),
      namesakes,
    });
  }

  // Counted over the corpus AS IT WOULD STAND, not over the rename list alone: a renamed row
  // can just as easily collide with one this pass declined — the namesake that already
  // carried a qualifier, or the one it shares a municipality with.
  const finalName = new Map(rows.map((r) => [r.id, normalizeName(r.name)]));
  for (const w of renamed) finalName.set(w.outingId, normalizeName(w.to));
  const tally = new Map<string, number>();
  for (const n of finalName.values()) tally.set(n, (tally.get(n) ?? 0) + 1);
  stats.stillSharingAName = renamed.filter(
    (w) => (tally.get(normalizeName(w.to)) ?? 0) > 1,
  ).length;

  if (opts.apply === true && renamed.length > 0) {
    const runId = startRun(db, "names-qualify");
    try {
      tx(db, () => {
        // `slug` is deliberately absent from this statement. `field_layers.name` moves to
        // `computed`: the words still come from a source, but the stored value is now this
        // stage's composition of a harvested name and a computed municipality, and that is
        // what the layer records.
        const rename = db.prepare(
          `UPDATE outing
              SET name = ?, name_norm = ?,
                  field_layers = json_set(field_layers, '$.name', 'computed'),
                  updated_at = ?
            WHERE id = ?`,
        );
        const now = nowIso();
        for (const w of renamed) rename.run(w.to, normalizeName(w.to), now, w.outingId);
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, renamed, declined };
}
