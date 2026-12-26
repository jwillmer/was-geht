import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso, tx } from "../db/index.ts";
import { geohashNameKey } from "../lib/geo.ts";
import { HOUSEHOLD_OF } from "../core/household.ts";

/** See ADR 0004. Hard reasons never reopen; soft ones may, when new evidence arrives. */
export const HARD_REASONS = ["not_an_outing", "dull_for_kids", "no_public_access"] as const;
export const SOFT_REASONS = ["gone", "too_far", "unverifiable", "junk_source"] as const;

export type Reason = (typeof HARD_REASONS)[number] | (typeof SOFT_REASONS)[number];

/**
 * The reasons an owner-household discard retires a place for EVERYBODY (the discard route in
 * `src/api/app.ts`); any other reason of theirs is a private household exclusion.
 *
 * The hard reasons, plus `gone` and `junk_source`: a place that no longer exists, or that only
 * a junk source ever claimed, is a fact about the place, not one family's taste or distance.
 * Both stay SOFT (they may reopen on new evidence, ADR 0004), which is why this is its own list
 * rather than a move into `HARD_REASONS`: permanence and reach are different questions.
 */
export const OWNER_CORPUS_REASONS: readonly Reason[] = [...HARD_REASONS, "gone", "junk_source"];

/**
 * WHOSE EXCLUSION THIS IS.
 *
 * `null` is the corpus's own — everything the pipeline decided, and every human decision made
 * before accounts existed, when the household's judgement WAS the corpus. A number is one
 * account's private "never show me this", shared with its household (migration 0028).
 *
 * The pipeline reads the corpus's and only the corpus's. That is the whole rule, and it is
 * deliberate in both directions: a test account must not be able to make the next harvest
 * skip a place, and a second account must not be shown 3863 duds the pipeline already killed
 * (nor pay to re-find them).
 */
export type ExclusionOwner = number | null;

export type KeyKind =
  | "osm_id"
  | "wikidata_id"
  | "geotop_id"
  | "url"
  | "search_query"
  | "anchor_poi"
  | "geohash_name"
  /**
   * A row we already have, rather than something upstream.
   *
   * Every other kind exists so a place re-harvested under a fresh id still matches (ADR
   * 0004). This one exists for the opposite reason: a viewer's own discard has to be filtered
   * out of the deck in SQL, and the deck cannot rebuild a geohash-plus-normalised-name key.
   * It is written alongside the durable keys, never instead of them.
   */
  | "outing_id";

export type ExclusionKey = { kind: KeyKind; key: string };

export const isHard = (reason: Reason): boolean =>
  (HARD_REASONS as readonly string[]).includes(reason);

/**
 * Has any of these keys been discarded, as far as the corpus is concerned?
 *
 * Called at the top of every pipeline stage, before geocoding, fetching or summarising —
 * the point is to spend nothing on something already rejected. One statement, one round
 * trip, regardless of how many keys are offered.
 *
 * DELIBERATELY NOT USER-AWARE. This decides what the pipeline harvests for everybody, so it
 * sees the corpus's exclusions and nothing else. An account's private discard is a display
 * decision and answers a different question; see `core/outings.ts`.
 */
export function isExcluded(db: Db, keys: ExclusionKey[]): boolean {
  if (keys.length === 0) return false;
  const clause = keys.map(() => "(key_kind = ? AND key = ?)").join(" OR ");
  const params = keys.flatMap((k) => [k.kind, k.key]);
  const row = db
    .prepare(`SELECT 1 AS hit FROM exclusion WHERE user_id IS NULL AND (${clause}) LIMIT 1`)
    .get(...params) as { hit: number } | undefined;
  return row !== undefined;
}

/**
 * Batch form for pruning a list before investigating it: returns only the keys that are
 * excluded, so the caller keeps the rest.
 */
export function filterExcluded(db: Db, keys: ExclusionKey[]): Set<string> {
  const hits = new Set<string>();
  if (keys.length === 0) return hits;

  const CHUNK = 200;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    const clause = chunk.map(() => "(key_kind = ? AND key = ?)").join(" OR ");
    const params = chunk.flatMap((k) => [k.kind, k.key]);
    const rows = db
      .prepare(`SELECT key_kind, key FROM exclusion WHERE user_id IS NULL AND (${clause})`)
      .all(...params) as Array<{ key_kind: string; key: string }>;
    for (const r of rows) hits.add(`${r.key_kind}:${r.key}`);
  }
  return hits;
}

export type DiscardSubject = {
  osmId?: string;
  wikidataId?: string;
  geotopId?: string;
  url?: string;
  searchQuery?: string;
  anchorPoiId?: number;
  /** The row in hand, when there is one. Only the app has it; a harvest does not. */
  outingId?: number;
  lat?: number;
  lon?: number;
  name?: string | null;
};

/**
 * Every key a subject could come back under.
 *
 * Shared by `discard` and by anything that needs to undo one: an undiscard that derived its
 * keys differently from the discard would silently fail to find the rows it wrote, so there
 * is exactly one derivation and both directions use it.
 */
export function subjectKeys(subject: DiscardSubject): ExclusionKey[] {
  const keys: ExclusionKey[] = [];
  if (subject.osmId) keys.push({ kind: "osm_id", key: subject.osmId });
  if (subject.wikidataId) keys.push({ kind: "wikidata_id", key: subject.wikidataId });
  if (subject.geotopId) keys.push({ kind: "geotop_id", key: subject.geotopId });
  if (subject.url) keys.push({ kind: "url", key: subject.url });
  if (subject.searchQuery) keys.push({ kind: "search_query", key: subject.searchQuery });
  if (subject.anchorPoiId !== undefined) {
    keys.push({ kind: "anchor_poi", key: String(subject.anchorPoiId) });
  }
  if (subject.outingId !== undefined) {
    keys.push({ kind: "outing_id", key: String(subject.outingId) });
  }
  if (subject.lat !== undefined && subject.lon !== undefined) {
    keys.push({
      kind: "geohash_name",
      key: geohashNameKey(subject.lat, subject.lon, subject.name ?? null),
    });
  }
  return keys;
}

/**
 * Record a discard, deriving every key the thing could come back under.
 *
 * This is the whole point of the design: the caller states *what was rejected*, not *how
 * to recognise it again*. A place re-harvested next month under a fresh OSM id still
 * matches on geohash+name and never reaches a human twice.
 */
export function discard(
  db: Db,
  subject: DiscardSubject,
  reason: Reason,
  opts: {
    note?: string;
    decidedBy?: "human" | "pipeline";
    groupId?: string;
    /**
     * Whose decision this is. Omitted means the corpus's, which is what every pipeline stage
     * wants and what the household's owner writes; a number confines it to that account.
     */
    userId?: ExclusionOwner;
  } = {},
): { groupId: string; keysWritten: number } {
  // One decision can cover several subjects, and then it is one `group_id`, not one each.
  // `cluster-repair` discards a whole sweep row by row and each row is its own judgement, so
  // it lets this default; a curator retiring a named handful of places in a single sitting
  // passes the id in, and `whyExcluded` can then show the rest of that decision.
  const groupId = opts.groupId ?? randomUUID();
  const permanent = isHard(reason) ? 1 : 0;
  const decidedBy = opts.decidedBy ?? "human";
  const userId = opts.userId ?? null;
  const at = nowIso();

  // The pipeline's notes stay open: a push carries them to a server with another key. Everybody
  // else's are sealed. A kept note takes the form that fits whoever decides now.
  const sealed = decidedBy === "pipeline" ? (value: string): string => value : (value: string): string => `seal(${value})`;

  const keys = subjectKeys(subject);
  if (keys.length === 0) {
    throw new Error("discard() needs at least one identifying key");
  }

  tx(db, () => {
    // The conflict target names one of the two partial unique indexes (0023, 0028),
    // and which one depends on whether this decision has an owner. A corpus row and an
    // account's row for the same key are different rows and must not overwrite each other.
    const stmt = db.prepare(
      `INSERT INTO exclusion (user_id, household_id, key_kind, key, reason, permanent, note,
                              group_id, decided_at, decided_by)
       VALUES (?, ${HOUSEHOLD_OF}, ?, ?, ?, ?, ${sealed("?")}, ?, ?, ?)
       ON CONFLICT(${userId === null ? "key_kind, key) WHERE user_id IS NULL" : "key_kind, key, household_id) WHERE household_id IS NOT NULL"}
       DO UPDATE SET
         reason     = excluded.reason,
         permanent  = excluded.permanent,
         note       = coalesce(excluded.note, ${sealed("unseal(exclusion.note)")}),
         group_id   = excluded.group_id,
         decided_at = excluded.decided_at,
         decided_by = excluded.decided_by`,
    );
    for (const k of keys) {
      stmt.run(userId, userId, k.kind, k.key, reason, permanent, opts.note ?? null, groupId, at, decidedBy);
    }
  });

  return { groupId, keysWritten: keys.length };
}

export type ExclusionRecord = {
  key_kind: string;
  key: string;
  reason: string;
  permanent: number;
  note: string | null;
  decided_at: string;
  decided_by: string;
};

/**
 * "Wasn't there a ruin near here?" — answers why something never shows up, without
 * putting the discard list into anyone's context.
 *
 * The corpus's answer. The only caller is the MCP curation server, which acts for the
 * household and is asking why the PIPELINE never brings a thing back.
 */
export function whyExcluded(db: Db, keys: ExclusionKey[]): ExclusionRecord[] {
  if (keys.length === 0) return [];
  const clause = keys.map(() => "(key_kind = ? AND key = ?)").join(" OR ");
  const params = keys.flatMap((k) => [k.kind, k.key]);
  return db
    .prepare(
      `SELECT key_kind, key, reason, permanent, unseal(note) AS note, decided_at, decided_by
         FROM exclusion WHERE user_id IS NULL AND (${clause})`,
    )
    .all(...params) as ExclusionRecord[];
}

/**
 * Lifts an exclusion. In the corpus a hard one never lifts: no new evidence reopens it (ADR 0004).
 * What a person hid for their own household is theirs to take back, whatever the reason was.
 *
 * Scoped to one owner, and it has to be: undoing a discard must never reach across
 * households. A number lifts that account's HOUSEHOLD's discards (migration 0028), whichever
 * member made them; `userId` null means the corpus's rows, which is what the owner's undo
 * works on.
 *
 * `byHand` is the corpus's row that a person of the owner's household wrote from the app
 * (`hiddenByHand`): their own tap, so it lifts like any household's.
 *
 * The permanence count is asked of the SAME rows that would be deleted, so "that one cannot
 * be undone" is a statement about this caller's own decision rather than somebody else's.
 */
export function reopen(
  db: Db,
  keys: ExclusionKey[],
  userId: ExclusionOwner = null,
  byHand = false,
): { removed: number; permanent: number } {
  if (keys.length === 0) return { removed: 0, permanent: 0 };
  const clause = keys.map(() => "(key_kind = ? AND key = ?)").join(" OR ");
  const owner = userId === null ? "user_id IS NULL" : `household_id = ${HOUSEHOLD_OF}`;
  const params = [...(userId === null ? [] : [userId]), ...keys.flatMap((k) => [k.kind, k.key])];

  const lifts = userId !== null ? "1" : byHand ? "(permanent = 0 OR decided_by = 'human')" : "permanent = 0";

  // A hard reason is permanent by construction (ADR 0004). Counting what we refused to
  // remove lets the caller say "that one cannot be undone" instead of reporting a silent
  // no-op that looks like success.
  const { permanent } = db
    .prepare(
      `SELECT count(*) AS permanent FROM exclusion
        WHERE NOT ${lifts} AND ${owner} AND (${clause})`,
    )
    .get(...params) as { permanent: number };

  const res = db
    .prepare(`DELETE FROM exclusion WHERE ${lifts} AND ${owner} AND (${clause})`)
    .run(...params);
  return { removed: Number(res.changes), permanent };
}

/**
 * SQL for whether the owner's household hid the place `idColumn` names for everybody, from the app.
 * Only the app keys a discard by the outing's id; the pipeline and the curation server do not.
 */
export const hiddenByHand = (idColumn: string): string =>
  `EXISTS (SELECT 1 FROM exclusion h
            WHERE h.user_id IS NULL AND h.key_kind = 'outing_id' AND h.decided_by = 'human'
              AND h.key = CAST(${idColumn} AS TEXT))`;
