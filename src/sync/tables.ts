import type { Db } from "../db/index.ts";

/**
 * Which tables a push may touch, as an explicit allowlist, and which it must never see.
 *
 * THIS FILE IS THE WHOLE SAFETY ARGUMENT. The sync endpoint can rewrite everything the family
 * looks at, so the question "may this table be written from the network" is answered here, once,
 * by name, and nowhere else. Nothing downstream takes a table name from a request: the request
 * names a spec, the spec supplies every identifier that reaches SQL, and a name that is not in
 * `SYNC_TABLES` is a 400 before any statement is prepared.
 *
 * THE SPLIT IS BY AUTHORSHIP, not by usefulness. The laptop authors the corpus; the container
 * authors what the family writes. A table belongs to exactly one of them, and the push only
 * ever carries the laptop's half. The lists below were checked against the live schema at
 * `user_version` 23 rather than against anybody's memory, and `unaccountedTables` makes the next
 * migration say so out loud instead of letting a new table default into either camp.
 *
 * THE THREE PLACES WHERE AUTHORSHIP IS SHARED, and how each is settled:
 *
 *   `outing.status` — the pipeline sets it, and so does the family: `/api/outings/:id/discard`
 *     writes `status = 'rejected'` on the container, where the laptop cannot see it. A plain
 *     upsert would resurrect, on the next push, every card the family threw away. So `rejected`
 *     is STICKY against a push: the row updates normally and its status does not. Undoing a
 *     discard stays what it already is — a human act on the phone.
 *
 *   `image` — a place's picture is the laptop's, an event's is the deployment's (since protocol
 *     3, when the deployment started harvesting its own events). The push carries
 *     `event_id IS NULL` only, for copying and for removal alike.
 *
 *   `exclusion` — the pipeline's rows are corpus curation (3 863 of them, and re-finding the
 *     places they kill costs real money), while a human's are a judgement and a signed-in
 *     viewer's are private. So the push carries `user_id IS NULL AND decided_by = 'pipeline'`
 *     and nothing else, keyed on the natural key rather than on `id` — the container mints its
 *     own ids for the family's discards, and those ids collide with the laptop's.
 */

/** What a push does with a row the client no longer has. */
export type Removal =
  /** Gone from the corpus; nothing user-written points at it. */
  | "delete"
  /** Kept, and marked so the app stops offering it. Visits and lists still resolve. */
  | "retire"
  /** Left alone. Removal is not expressible without breaking something. */
  | "keep";

export type TableSpec = {
  readonly name: string;
  /** The columns that travel, in a fixed order. Also the digest input, so both ends must agree. */
  readonly columns: readonly string[];
  /** What identifies a row across the two databases. */
  readonly key: readonly string[];
  /** Limits which rows of the table are corpus at all. Applied on read, upsert and removal. */
  readonly corpusFilter?: string;
  /** The `ON CONFLICT` target, spelled out because a partial index needs its own WHERE. */
  readonly conflict: string;
  /** An extra condition on the `DO UPDATE`, so a conflicting row can decline to be updated. */
  readonly updateWhere?: string;
  /**
   * A statement run before each incoming row is written, bound to that row's key values in
   * `key` order. For a row of the deployment's own that sits under a key the push now wants.
   */
  readonly makeRoom?: string;
  /** Column assignments that are not the plain `= excluded.<col>`. */
  readonly set?: Readonly<Record<string, string>>;
  readonly removal: Removal;
  /**
   * For `removal: "retire"`: the SET clause, which must contain exactly one `?`, bound to the
   * timestamp of the push, and a WHERE that keeps the statement idempotent.
   */
  readonly retire?: { readonly set: string; readonly where: string };
};

/**
 * The corpus, in the order a push must walk it: parents before children.
 *
 * Order is load-bearing twice. Foreign keys are on, so an `outing_poi` whose `poi` has not
 * arrived yet fails the whole batch; and a removal cascades downwards, so pruning `poi` before
 * `outing_poi` is pushed is correct while the reverse would delete rows that were about to be
 * replaced.
 */
export const SYNC_TABLES: readonly TableSpec[] = [
  {
    name: "tag",
    columns: ["id", "key", "label", "kind"],
    key: ["id"],
    conflict: "(id)",
    removal: "delete",
  },
  {
    name: "poi",
    columns: [
      "id", "source_kind", "external_id", "name", "name_norm", "lat", "lon", "geohash7",
      "kind", "is_anchor", "tags", "licence", "attribution", "first_seen_at", "last_seen_at",
    ],
    key: ["id"],
    conflict: "(id)",
    removal: "delete",
  },
  {
    name: "outing",
    columns: [
      "id", "slug", "name", "name_norm", "summary", "lat", "lon", "geohash7",
      "parking_lat", "parking_lon", "parking_distance_m", "parking_note",
      "drive_minutes", "drive_km", "proximity_ring", "municipality", "district",
      "walk_km", "ascent_m", "endorsement", "look_at_only", "gem_candidate",
      "seasonal", "weather_dependent", "status", "discovery", "field_layers", "extras",
      "created_at", "updated_at",
    ],
    key: ["id"],
    conflict: "(id)",
    set: {
      /**
       * The family's own decision outranks the pipeline, in both directions.
       *
       * FIRST, "weg damit". `/api/outings/:id/discard` sets this to 'rejected' on the
       * container and writes an unowned exclusion beside it; the laptop never learns either,
       * because nothing travels back. Without that line every push would republish the whole
       * discard pile, and the family would throw the same card away every week.
       *
       * SECOND, and this half exists since `publish` learned to DEMOTE (2026-09-04). The
       * pipeline's own guard against taking back a card somebody has visited, snoozed,
       * collected or answered reads `visit`, `snooze`, `collection_item` and
       * `user_outing_facts` — none of which is in this list, because the family's rows are
       * neither read nor written by a push. So on a laptop that pushes to a separate
       * deployment those tables are EMPTY, the guard passes vacuously, and a
       * published→candidate demotion would arrive and take a card off the phone that
       * somebody had put on a list. The container is the only machine that can answer that
       * question, so it answers it here: a demotion is refused where the row is claimed.
       * Anything else — a promotion, or a demotion of a card nobody has touched — applies
       * normally.
       *
       * The cost of both halves is that such a row never matches its digest again, so each
       * push re-sends it. That is a handful of rows and a few kilobytes, and it is the honest
       * way round: the alternative is a digest that lies about what the container holds.
       */
      status: `CASE
        WHEN "outing"."status" = 'rejected' THEN "outing"."status"
        WHEN "outing"."status" = 'published' AND excluded."status" = 'candidate'
             AND (EXISTS (SELECT 1 FROM visit v             WHERE v.outing_id = "outing"."id")
               OR EXISTS (SELECT 1 FROM snooze s            WHERE s.outing_id = "outing"."id")
               OR EXISTS (SELECT 1 FROM collection_item c   WHERE c.outing_id = "outing"."id")
               OR EXISTS (SELECT 1 FROM user_outing_facts f WHERE f.outing_id = "outing"."id"))
        THEN "outing"."status"
        ELSE excluded."status" END`,
    },
    /**
     * An outing is never deleted, because `visit`, `snooze`, `collection_item`, a viewer's own
     * discard and `user_outing_facts` all point at its id, and a visit is the one thing in this
     * database nothing can rebuild. Retirement is the same act the pipeline's own repair stages
     * perform — `cluster:repair` and `vanished-repair` both set 'rejected' and delete nothing —
     * so a retired outing keeps its id, keeps its history, and stops being dealt into the deck.
     */
    removal: "retire",
    retire: { set: "\"status\" = 'rejected', \"updated_at\" = ?", where: "\"status\" <> 'rejected'" },
  },
  {
    name: "outing_facts",
    /**
     * The pipeline's facts, which are global (ADR 0002: derived from geometry or asserted by a
     * source). What a PERSON answered lives in `user_outing_facts`, which this push never
     * touches and which the app reads as an overlay on top of these — see migration 0023.
     */
    columns: [
      "outing_id", "age_min", "age_max", "duration_minutes", "stroller_ok", "carrier_needed",
      "toilets", "changing_table", "food_onsite", "picnic_ok", "bbq_ok", "shade",
      "cost_adult_cents", "cost_child_cents", "cost_note", "opening_hours", "season_mask",
      "weather", "indoor",
    ],
    key: ["outing_id"],
    conflict: "(outing_id)",
    removal: "delete",
  },
  {
    name: "outing_embedding",
    /**
     * 23 MB of float32, and worth carrying: without it search silently degrades to substring
     * matching, because the container has no Ollama to rebuild it with. The census means the
     * 23 MB crosses once and then only for outings whose text actually changed.
     */
    columns: ["outing_id", "model", "dims", "source_hash", "vector", "created_at"],
    key: ["outing_id"],
    conflict: "(outing_id)",
    removal: "delete",
  },
  {
    name: "outing_poi",
    columns: ["outing_id", "poi_id", "role", "distance_m"],
    key: ["outing_id", "poi_id"],
    conflict: "(outing_id, poi_id)",
    removal: "delete",
  },
  {
    name: "outing_tag",
    columns: ["outing_id", "tag_id", "confidence", "evidence"],
    key: ["outing_id", "tag_id"],
    conflict: "(outing_id, tag_id)",
    removal: "delete",
  },
  {
    name: "image",
    columns: [
      "id", "outing_id", "event_id", "host_key", "tier", "url", "local_path", "width", "height",
      "licence", "attribution", "author", "source_url", "distance_m", "is_primary", "rights",
      "created_at",
    ],
    key: ["id"],
    /**
     * A place's or a host's picture, never an event's. Since protocol 3 the deployment harvests
     * its own Termine and `events:detail` writes their pictures there, so an event's picture is
     * the deployment's: the laptop does not send its own, and a push neither overwrites nor
     * deletes one the deployment holds.
     *
     * Nor a `community` picture (0032): an upload the owner approved exists only on the
     * deployment, under a negative id `core/submissions.ts` mints, so the laptop has no copy to
     * send and its census must not read as a removal.
     */
    corpusFilter: "\"event_id\" IS NULL AND \"tier\" <> 'community'",
    conflict: "(id)",
    /**
     * Since migration 0025 the deployment numbers its event pictures from 1 000 000 000 up, so a
     * laptop's place picture no longer lands on one. An event picture stored BEFORE that still
     * holds a low id; when a place picture arrives under it, the event picture moves to the next
     * free high id first, in the same transaction, and keeps its event. Nothing references
     * `image.id`, and its file is named after its source URL, so the move loses nothing.
     */
    makeRoom: `UPDATE "image"
                  SET "id" = (SELECT COALESCE(MAX("id"), 999999999) + 1 FROM "image"
                               WHERE "id" >= 1000000000)
                WHERE "id" = ? AND "event_id" IS NOT NULL`,
    /** Belt and braces behind `makeRoom`: an event's picture is never overwritten by a push. */
    updateWhere: "\"image\".\"event_id\" IS NULL AND \"image\".\"tier\" <> 'community'",
    /**
     * Deleted, and this is the one removal that genuinely matters. `DELETE FROM image WHERE
     * rights = 'unverified'` is the rights purge photos-store documents; if a push could not
     * carry it through, the container would keep serving pictures the household had decided it
     * has no licence for. Nothing user-written references an image row.
     */
    removal: "delete",
  },
  {
    name: "source_ref",
    columns: [
      "id", "subject_kind", "subject_id", "source_kind", "external_id", "url", "title",
      "licence", "attribution", "fetched_at", "raw",
    ],
    key: ["id"],
    conflict: "(id)",
    removal: "delete",
  },
  {
    name: "exclusion",
    /**
     * `id` is deliberately absent, and `user_id` with it.
     *
     * The container mints its own `exclusion.id` every time somebody discards a card, out of the
     * same autoincrement the laptop uses — so the two id spaces overlap, and an upsert keyed on
     * `id` would land a pipeline exclusion on top of a family member's private one. The natural
     * key is what the partial index `exclusion_corpus_key` already enforces, and it means the
     * container assigns the id.
     */
    columns: ["key_kind", "key", "reason", "permanent", "note", "group_id", "decided_at", "decided_by"],
    key: ["key_kind", "key"],
    corpusFilter: "\"user_id\" IS NULL AND \"decided_by\" = 'pipeline'",
    conflict: "(key_kind, key) WHERE user_id IS NULL",
    /**
     * The conflict target covers every unowned row, human ones included — 212 of them, made
     * before accounts existed, when the household's judgement WAS the corpus. This clause is
     * what stops a pipeline row overwriting one of those: the conflict is detected, the update
     * declines, and the human decision stands.
     */
    updateWhere: "\"exclusion\".\"decided_by\" = 'pipeline'",
    removal: "delete",
  },
];

const BY_NAME = new Map(SYNC_TABLES.map((t) => [t.name, t]));

/** The spec for a name from a request, or null. The only route from a request to an identifier. */
export const specFor = (name: unknown): TableSpec | null =>
  (typeof name === "string" ? BY_NAME.get(name) : undefined) ?? null;

/**
 * The family's own writing. A push never reads, writes, prunes or locks any of these.
 *
 * `visit` is the reason the seed refuses a non-empty volume, and it is the reason this endpoint
 * exists at all: the two databases could not be reconciled without a channel that carries the
 * corpus and leaves this alone.
 */
export const USER_TABLES = [
  "app_user",
  "session",
  "auth_flow",
  "visit",
  "snooze",
  "collection",
  "collection_item",
  "event_bookmark",
  "person",
  "push_subscription",
  "user_outing_facts",
  // A paired tablet's credential (sha256 only) and what was looked at: per user, like `session`.
  "device",
  "interaction",
  // 0028: who lives with whom, and the household's invite codes and assistant keys (hashes only).
  "household",
  "household_member",
  "household_invite",
  "assist_key",
  // 0031: which guest browser stores were merged into an account, and the result returned.
  "guest_import",
  // 0032: a user's photo upload and the owner's verdict on it. Written on the deployment only.
  "photo_submission",
  // 0035: the marks of visits somebody took back.
  "deleted_visit",
  // 0036: whether this database's personal values are sealed, and with which key. Each has its own.
  "data_key",
] as const;

/**
 * State the CONTAINER owns because only the container can produce it: what has already been
 * announced to a phone, what was sent, and the weather it fetched an hour ago. None of it exists
 * on the laptop, and pushing a laptop's empty version would delete the container's.
 */
export const SERVER_TABLES = [
  /**
   * Since protocol 3 the deployment harvests its own Termine every night, so it is the sole
   * author of `event` and of every event id; bookmarks and notifications point at those ids.
   * A laptop's events, keyed on the laptop's ids and its own (source, external id) pairs, would
   * overwrite a different Termin under the same id. Off the push in both directions: the client
   * never sends it, and `specFor` turns the name away at the deployment.
   */
  "event",
  /**
   * The deployment now writes run rows of its own (the nightly refresh and every stage inside
   * it), out of the same id space as the laptop's. Pushed keyed on `id`, a laptop row would
   * overwrite one of them. `/api/meta`'s "Daten von" now reads the deployment's own runs.
   */
  "pipeline_run",
  /**
   * Where each town is and how far it is, recomputed from the outings by `harvest:events` at the
   * start of every run — which now runs on the deployment. Pushed as well, two writers would take
   * turns, and the laptop's removal would delete a town the deployment had just computed.
   */
  "municipality_geo",
  "event_announced",
  "notification_log",
  "weather_cache",
] as const;

/**
 * The laptop's scratch pads and dead wood, kept off the wire because the container has no use
 * for them — the same reasoning `db/export.ts` applies when it drops `fetch_cache` from the seed.
 *
 * `outing_fts` and its shadow tables are here for a second reason: it is a `content=''` fts5
 * index holding zero rows that nothing in this repository reads or writes, and writing into
 * fts5 shadow tables from outside fts5 is a way to corrupt an index, not to replicate one.
 */
export const LAPTOP_ONLY_TABLES = [
  "fetch_cache",
  "model_cache",
  "mention",
  "drift",
  "outing_fts",
  "outing_fts_config",
  "outing_fts_data",
  "outing_fts_docsize",
  "outing_fts_idx",
] as const;

/**
 * Tables in the live schema that no list above has an opinion about.
 *
 * A migration that adds a table has to be classified by a person, not defaulted by a rule. The
 * test calls this against a freshly migrated database, so the next table arrives as a failing
 * test rather than as a silent decision either way.
 */
export function unaccountedTables(db: Db): string[] {
  const known = new Set<string>([
    ...SYNC_TABLES.map((t) => t.name),
    ...USER_TABLES,
    ...SERVER_TABLES,
    ...LAPTOP_ONLY_TABLES,
  ]);
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name).filter((n) => !known.has(n));
}

/**
 * Refuse to serve a push against a schema that is not the one the specs were written for.
 *
 * Cheap, and it turns the worst failure mode — a column list that is one migration out of date,
 * writing a batch that half-lands — into a refusal at the first request. Memoised per database
 * handle because it runs `PRAGMA table_info` a dozen times and the schema cannot change under a
 * running process.
 */
const verified = new WeakSet<object>();

export function verifySchema(db: Db): void {
  if (verified.has(db)) return;
  for (const spec of SYNC_TABLES) {
    const cols = new Set(
      (db.prepare(`PRAGMA table_info("${spec.name}")`).all() as Array<{ name: string }>)
        .map((c) => c.name),
    );
    if (cols.size === 0) throw new Error(`sync: table ${spec.name} is missing from the schema`);
    for (const c of [...spec.columns, ...spec.key]) {
      if (!cols.has(c)) throw new Error(`sync: ${spec.name}.${c} is missing from the schema`);
    }
  }
  verified.add(db);
}
