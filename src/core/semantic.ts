import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { embed, ollamaAvailable, TEXT_EMBED_MODEL } from "../lib/ollama.ts";

/**
 * Semantic search over the outings, using the local embedder.
 *
 * The problem this solves is a vocabulary mismatch, not a ranking one. The family asks for
 * "eine Höhle wo die Kinder klettern können"; the row says "Bazlenhöhle" with the payoff tag
 * `klettern` and no description at all. No amount of LIKE will connect those two, and a
 * keyword index would not either — the words are simply not the same words.
 *
 * Tier 1 of the cost policy: the vectors are computed once by Ollama on this machine, and a
 * query costs one local embedding call and 642 dot products. Nothing leaves the house and
 * nothing is billed.
 *
 * When Ollama is not running, `semanticSearch` returns null rather than throwing, and the
 * caller falls back to the substring match. Degraded search is a much better failure than no
 * search.
 */

const FLOAT_BYTES = 4;

export const embeddingText = (o: {
  name: string;
  summary: string | null;
  municipality: string | null;
  payoff: string[];
  kinds?: string[];
}): string =>
  [
    o.name,
    o.municipality ? `in ${o.municipality}` : "",
    // Payoff carries most of the signal for a corpus that is three-quarters summary-less:
    // it is the only field that says what a child can actually *do* there. These must be the
    // German labels, not the tag slugs — the slugs are ASCII-folded ("hoehle"), and an
    // embedder asked about "Höhle" does not recognise them.
    o.payoff.length > 0 ? `Fuer Kinder: ${o.payoff.join(", ")}` : "",
    (o.kinds ?? []).join(", "),
    o.summary ?? "",
  ]
    .filter(Boolean)
    .join(". ");

const hash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

const toBlob = (v: number[]): Buffer => {
  const buf = Buffer.allocUnsafe(v.length * FLOAT_BYTES);
  for (let i = 0; i < v.length; i++) buf.writeFloatLE(v[i]!, i * FLOAT_BYTES);
  return buf;
};

/**
 * `node:sqlite` hands back a BLOB as a Uint8Array, not a Buffer, so this reads through a
 * DataView rather than Buffer's helpers. Going via the underlying ArrayBuffer also has to
 * respect byteOffset: a view into a larger buffer would otherwise decode the wrong bytes.
 */
const fromBlob = (b: Uint8Array, dims: number): Float32Array => {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = new Float32Array(dims);
  for (let i = 0; i < dims; i++) out[i] = view.getFloat32(i * FLOAT_BYTES, true);
  return out;
};

/** Cosine on a pre-normalised stored vector and a freshly normalised query. */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

function normalise(v: number[]): Float32Array {
  const out = new Float32Array(v.length);
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm;
  return out;
}

export type IndexStats = { considered: number; embedded: number; unchanged: number; failed: number };

/**
 * Embed every outing whose text has changed since it was last embedded.
 *
 * Re-runnable at any cost: the source hash means a second run right after the first does no
 * model work at all, and a run after `summarise` re-embeds exactly the rows that gained a
 * summary.
 */
export async function buildIndex(
  db: Db,
  opts: { force?: boolean; limit?: number } = {},
): Promise<IndexStats> {
  const stats: IndexStats = { considered: 0, embedded: 0, unchanged: 0, failed: 0 };
  if (!(await ollamaAvailable())) return stats;

  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.summary, o.municipality,
              (SELECT group_concat(t.label) FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
                WHERE ot.outing_id = o.id AND t.kind = 'payoff')   AS payoff_csv,
              (SELECT group_concat(DISTINCT p.kind) FROM outing_poi op JOIN poi p ON p.id = op.poi_id
                WHERE op.outing_id = o.id)                          AS kinds_csv,
              e.source_hash AS existing_hash, e.model AS existing_model
         FROM outing o
         LEFT JOIN outing_embedding e ON e.outing_id = o.id
        WHERE o.status IN ('candidate','published')
        ORDER BY o.status = 'published' DESC, o.endorsement DESC
        ${opts.limit ? `LIMIT ${Number(opts.limit)}` : ""}`,
    )
    .all() as Array<{
    id: number;
    name: string;
    summary: string | null;
    municipality: string | null;
    payoff_csv: string | null;
    kinds_csv: string | null;
    existing_hash: string | null;
    existing_model: string | null;
  }>;

  const insert = db.prepare(
    `INSERT INTO outing_embedding (outing_id, model, dims, source_hash, vector, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(outing_id) DO UPDATE SET
       model = excluded.model, dims = excluded.dims,
       source_hash = excluded.source_hash, vector = excluded.vector,
       created_at = excluded.created_at`,
  );

  // Ollama embeds a whole batch in one call, and at this text length the per-call overhead
  // dominates. Thirty-two at a time turns minutes of work into seconds.
  const BATCH = 32;
  const pending: Array<{ id: number; text: string; h: string }> = [];

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const batch = pending.splice(0, pending.length);
    const vectors = await embed(
      batch.map((b) => b.text),
      TEXT_EMBED_MODEL,
    );
    if (vectors.length !== batch.length) {
      // A short batch means we cannot tell which text produced which vector. Lining them up
      // by position anyway would silently mis-index the corpus — every search wrong, nothing
      // visibly broken — so the batch is dropped and the next run retries it. The source
      // hash makes that retry free.
      stats.failed += batch.length;
      return;
    }
    for (let i = 0; i < batch.length; i++) {
      // Stored normalised, so a query is a dot product rather than a cosine.
      const unit = normalise(vectors[i]!);
      const b = batch[i]!;
      insert.run(b.id, TEXT_EMBED_MODEL, unit.length, b.h, toBlob(Array.from(unit)), nowIso());
      stats.embedded++;
    }
    process.stdout.write(`  ${stats.embedded}/${rows.length} embedded\n`);
  };

  for (const r of rows) {
    stats.considered++;
    const text = embeddingText({
      name: r.name,
      summary: r.summary,
      municipality: r.municipality,
      payoff: r.payoff_csv ? r.payoff_csv.split(",") : [],
      kinds: r.kinds_csv ? r.kinds_csv.split(",") : [],
    });
    const h = hash(text);
    if (!opts.force && r.existing_hash === h && r.existing_model === TEXT_EMBED_MODEL) {
      stats.unchanged++;
      continue;
    }
    pending.push({ id: r.id, text, h });
    if (pending.length >= BATCH) await flush();
  }
  await flush();

  return stats;
}

export type Scored = { outing_id: number; score: number };

/**
 * Rank outings against a natural-language query.
 *
 * Returns null — not an empty list — when semantic search is unavailable, so the caller can
 * tell "nothing matched" apart from "the local model is not running" and degrade honestly.
 */
export async function semanticSearch(
  db: Db,
  query: string,
  opts: { limit?: number; minScore?: number; margin?: number; maxDriveMinutes?: number } = {},
): Promise<Scored[] | null> {
  const text = query.trim();
  if (!text) return null;
  if (!(await ollamaAvailable())) return null;

  const [raw] = await embed([text], TEXT_EMBED_MODEL);
  if (!raw || raw.length === 0) return null;
  const q = normalise(raw);

  /**
   * Rank only what the family could actually be shown.
   *
   * The index covers every candidate, including the 1750 beyond an hour's drive, because
   * re-embedding on every publish would be wasteful. But ranking over all of them and
   * filtering afterwards silently destroys the result: the relative cutoff is computed
   * against a best match the family will never see, and a genuinely good publishable hit
   * falls below it. Scoping here means the cutoff is measured against the real candidates.
   */
  const rows = db
    .prepare(
      `SELECT e.outing_id, e.dims, e.vector
         FROM outing_embedding e
         JOIN outing o ON o.id = e.outing_id
        WHERE e.model = ? AND e.dims = ?
          -- The same state the list shows, and it has to STAY the same state.
          --
          -- This read candidate OR published while buildWhere did, for a measured reason:
          -- ranking only published rows silently removed 468 of the 1 541 places the family
          -- had just been browsing. buildWhere narrowed to published alone on 2026-09-04, and
          -- leaving this wide would have inverted that finding into its own failure. The
          -- relative cutoff (best - 0.05) and the 120-id cap are computed HERE, so a top hit
          -- that listOutings then drops raises the floor over rows the family can actually be
          -- shown, and the search comes back near-empty while still reporting semantic. The
          -- ~445 rows publish demotes for having no summary all sit inside the hour, so they
          -- are exactly what would have scored.
          AND o.status = 'published'
          AND o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?`,
    )
    .all(TEXT_EMBED_MODEL, q.length, opts.maxDriveMinutes ?? 60) as Array<{
    outing_id: number;
    dims: number;
    vector: Uint8Array;
  }>;
  if (rows.length === 0) return null;

  const scored: Scored[] = [];
  for (const r of rows) {
    scored.push({ outing_id: r.outing_id, score: dot(q, fromBlob(r.vector, r.dims)) });
  }
  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) return [];

  /**
   * The cutoff is relative to the best hit, not absolute.
   *
   * Cosine scores from this embedder are not comparable between queries: "Höhle wo die
   * Kinder klettern können" tops out around 0.78 and "Wasser zum Planschen im Sommer" around
   * 0.64, against the same corpus. Any fixed threshold is therefore simultaneously too
   * strict for one query and too loose for another — at 0.35 both return the whole database,
   * and at 0.7 the second returns nothing at all. What is stable across queries is the shape
   * of the falloff below the best match, so that is what we cut on.
   *
   * `minScore` still overrides, for callers that want an absolute floor.
   */
  const best = scored[0]!.score;
  const floor = opts.minScore ?? best - (opts.margin ?? 0.05);
  const kept = scored.filter((s) => s.score >= floor);

  return kept.slice(0, opts.limit ?? 60);
}
