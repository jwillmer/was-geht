import type { Db } from "../db/index.ts";
import { nowIso, tx } from "../db/index.ts";
import { ADMISSION_EVIDENCE_SQL, admissionOf, type Admission } from "./admission.ts";
import { geohashNameKey, haversineM, normalizeName } from "../lib/geo.ts";
import { hiddenByHand } from "../pipeline/exclusions.ts";
import { decodeFactsJson, layersWith, userFacts } from "./facts.ts";
import { kidAgesFrom } from "./people.ts";
import { localDay } from "./time.ts";
import { inList, townValues } from "./town.ts";
import { HOUSEHOLD_OF, householdOf, slugOf } from "./household.ts";
import {
  checkText,
  isCalendarDay,
  LimitError,
  listItemRows,
  MAX_LIST_ITEMS,
  MAX_LIST_NAME,
  MAX_LISTS,
  MAX_NOTE_LENGTH,
  MAX_PEOPLE,
  MAX_SHORT_TEXT,
  MAX_VISITS,
  recordedRows,
} from "./limits.ts";
import { asksFor, memorialsOfViolence } from "./memorial.ts";
import { modeOf, searchPlaces, type SearchMode } from "./search.ts";
import { deviceNamer, recordedBy } from "./recorded-by.ts";

type DeviceNamer = ReturnType<typeof deviceNamer>;

/**
 * The one place outings are read and written.
 *
 * Both the HTTP API and the MCP server go through here, so a rule written once — hide
 * snoozed things, never surface a discard, count visits — holds for the phone and for
 * curation alike.
 *
 * EVERY FUNCTION HERE TAKES A `userId`, RIGHT AFTER THE DATABASE. The outings themselves are
 * corpus and belong to nobody, but almost everything the deck says ABOUT one — have we been,
 * what did we think, is it snoozed, did we answer a question about it — is one household's
 * (migration 0028: the accounts that share it) and must not leak into another's. Reads resolve
 * that household from the user id in SQL, so a caller cannot hand over a household that is not
 * the viewer's; writes record the user id as "recorded by". The parameter is required rather
 * than defaulted so that a new call site cannot silently be handed the sentinel's data; with
 * `WASGEHT_AUTH=off` the caller passes `HOUSEHOLD_USER_ID` and the behaviour is what it always was.
 */

export type OutingFilter = {
  maxDriveMinutes?: number;
  ring?: number;
  payoff?: string[];
  /** Somewhere to be on a hot afternoon: cave, water, or recorded shade. */
  cool?: boolean;
  /** Recorded as indoors: what the search word "Regen" stands for. */
  indoor?: boolean;
  /** Exclude anything the family has already been to. Novelty is the product. */
  unvisitedOnly?: boolean;
  includeLookAtOnly?: boolean;
  includeSnoozed?: boolean;
  /** Only places the viewer has been to at least once. */
  visitedOnly?: boolean;
  /** Only places on the viewer's favourites list — see `FAVOURITES_SQL`. */
  favouritesOnly?: boolean;
  /**
   * `longest_ago`: visited places only, the one whose last visit lies furthest back first —
   * "wo waren wir lange nicht mehr". Replaces the drive-time (and search-rank) order.
   */
  order?: "longest_ago";
  /**
   * The text search used when the semantic one is unavailable (`core/search.ts`): the exact
   * name, then name and municipality, then tags and summary, then everyday words for what a
   * place is. Ranked in that order, each by drive time.
   */
  q?: string;
  /** Only places in this municipality — `Tübingen`, `tuebingen`. See `core/town.ts`. */
  town?: string;
  /** Restrict to these ids, in this order. Used to apply a semantic ranking. */
  ids?: number[];
  /** Preserve the order of `ids` instead of sorting by drive time. */
  preserveIdOrder?: boolean;
  /**
   * Leave these outing ids out — a guest's snoozes and discards, which live in the browser and
   * not in a table this query could join. Non-integers are dropped; past `MAX_EXCLUDE_IDS` the
   * rest are ignored rather than refused, so an oversized list still answers.
   */
  excludeIds?: number[];
  /** Pick each card's picture from `rights = 'free'` rows only — see `freeOnly`. */
  freeImagesOnly?: boolean;
  limit?: number;
  offset?: number;
};

export type OutingSummary = {
  /** Only there when it is one: a place that remembers violence (`core/memorial.ts`). */
  memorial?: true;
  id: number;
  slug: string;
  name: string;
  summary: string | null;
  lat: number;
  lon: number;
  parking_lat: number | null;
  parking_lon: number | null;
  parking_distance_m: number | null;
  parking_note: string | null;
  drive_minutes: number | null;
  drive_km: number | null;
  proximity_ring: number | null;
  municipality: string | null;
  district: string | null;
  walk_km: number | null;
  ascent_m: number | null;
  look_at_only: number;
  gem_candidate: number;
  seasonal: number;
  weather_dependent: number;
  endorsement: number;
  status: string;
  discovery: string;
  field_layers: Record<string, string>;
  payoff: string[];
  image: string | null;
  image_attribution: string | null;
  image_tier: string | null;
  /** 'free' if it may be published, 'unverified' if it is web material we hold no rights to. */
  image_rights: string | null;
  /** Stem of the locally stored rendition, or NULL if there is none yet. */
  image_local: string | null;
  /**
   * The credit the card prints under its picture: licence, named author and the file's own page.
   * All three come from the same row as `image`; NULL on an `unverified` row, where none is known.
   */
  image_licence: string | null;
  image_author: string | null;
  image_source_url: string | null;
  visits: number;
  last_visit: string | null;
  avg_rating: number | null;
  snoozed_until: string | null;
  /** The other member who snoozed it (first name), or null when it was the viewer or nobody. */
  snoozed_by: string | null;
  /** How the snooze was written: NULL the app, `device:<id>` or `assist`. */
  snoozed_via: string | null;
  /** The device's name when `snoozed_via` is one of the household's devices (`deviceNamer`). */
  snoozed_via_name: string | null;
  /**
   * Admission, as far as anybody has recorded it.
   *
   * On the card so the deck can show what a place costs without fetching every detail sheet,
   * and so the budget filter can run over the same rows the deck already holds. All three
   * are usually NULL, which means nobody recorded anything: `admission` below says what that
   * may be read as. `cost_note` is the case that is neither — "kostenpflichtig, Betrag
   * unbekannt" is a source stating there IS a charge without saying how much, and it must never
   * be rounded down to free.
   */
  cost_adult_cents: number | null;
  cost_child_cents: number | null;
  cost_note: string | null;
  /**
   * The one rule for price labels and "Nur kostenlos" (which takes `free` and `open_ground`),
   * worked out from the three columns above, the viewer's own answers included. See
   * `core/admission.ts`.
   */
  admission: Admission;
};

type Row = Omit<OutingSummary, "memorial" | "payoff" | "field_layers" | "snoozed_via_name" | "admission"> & {
  admission_evidence: string | null;
  payoff_csv: string | null;
  field_layers: string;
  /** `{"shade":"1"}` — this viewer's own answers, or null when they have none. */
  user_facts_json: string | null;
};

/**
 * The image ladder in SQL. Ordering by tier here rather than in the caller means one
 * photograph is chosen the same way for a card, a detail view and an MCP digest — and the
 * attribution that must legally travel with it is selected from the same row, so the two can
 * never come from different images.
 *
 * `destination_one` sits below `wikimedia` and above the rest, which is a statement about how
 * well the licence is evidenced rather than about picture quality. A Commons file's licence was
 * checked against Commons' own metadata for that file; a destination.one licence is a
 * municipality's assertion in its own feed, and a small number of those assertions turned out to
 * be wrong (see `docs/pipeline.md`). Both are `rights = 'free'` and both carry a named author,
 * so both outrank anything unverified — this only decides which of two good answers a card shows.
 *
 * Rights outrank the tier ladder: a freely licensed photograph beats an unverified one even
 * if it sits lower down. Only the `web` tier is unverified today, so the two clauses agree —
 * but if a free picture of a place ever turns up later, it takes the card without anyone
 * having to remember to delete the web one. `is_primary` still comes first, above both: that
 * flag is a person saying "this one", and the app does not overrule a person.
 */
/**
 * Which of an outing's pictures the card shows.
 *
 * `rights` used to be the top key after `is_primary`, and that was the wrong question. Rights
 * decide what we may DO with a picture; they say nothing about whether it represents the place.
 * The Freilichtmuseum Beuren proved it: eight pictures, and the card led with
 * `Haus aus Öschelbronn – Ornament über Portal` — a carving over a doorway — because it was
 * free, while five photographs the museum itself publishes to represent itself (children
 * cooking on a 200-year-old herd, a Führung, the Schäfertage) sat underneath it.
 *
 * So the order is by TIER, which is a statement about how likely the picture is to depict the
 * place as its owner would show it, and `rights` breaks ties INSIDE a tier:
 *
 *   family   ours, taken on the day
 *   community a visitor's own upload, approved by a person before it shows (always `free`)
 *   press    the venue's own press photograph — it chose this to represent itself, which is
 *            the strongest representativeness signal available short of our own camera
 *   d1       a tourism board's official picture, same argument one step weaker
 *   wikimedia a volunteer's upload. Correct, licensed, and under no obligation to be typical
 *   mapillary/flickr/web  found, not offered
 *
 * `web` stays last, so an unverified Netfund can still never outrank a free Wikimedia picture —
 * the case the old rights-first ordering was really protecting against.
 *
 * NOTHING HERE CHANGES THE PURGE. `DELETE FROM image WHERE rights = 'unverified'` still removes
 * every press and Netfund row before this app is reachable from outside the house, and an
 * outing whose best picture was unverified then falls back to its free one. Showing it first
 * inside the house is a display decision; it is not a claim of licence.
 */
const IMAGE_ORDER = `ORDER BY i.is_primary DESC,
                    CASE i.tier WHEN 'family' THEN 0 WHEN 'community' THEN 1
                                WHEN 'press' THEN 2
                                WHEN 'destination_one' THEN 3
                                WHEN 'wikimedia' THEN 4
                                WHEN 'mapillary' THEN 5 WHEN 'flickr' THEN 6
                                WHEN 'web' THEN 7 ELSE 8 END,
                    CASE i.rights WHEN 'free' THEN 0 ELSE 1 END,
                    i.id`;

/** The same order, taking only the winner. The detail view lists them all, in this order. */
const IMAGE_LADDER = `${IMAGE_ORDER} LIMIT 1`;

/**
 * The viewer's household, for a statement that binds `$viewer`. Everything the deck says ABOUT a
 * place — visits, ratings, snoozes, lists, discards, answers — is shared by the accounts of one
 * household (migration 0028), so reads filter on this rather than on the viewer's own id.
 */
const VIEWER_HOUSEHOLD = HOUSEHOLD_OF.replace("?", "$viewer");

/**
 * The first word of another member's display name, for "recorded by"; null stays null (the
 * viewer themselves). A member with no display name is reported as null too, never as an e-mail.
 */
const firstName = (displayName: string | null): string | null =>
  displayName === null ? null : displayName.trim().split(/\s+/)[0] || null;

/**
 * Only freely licensed pictures, for a viewer who may not see the unverified ones (anyone outside
 * the owner household). Added to every subquery that picks a picture rather than filtered
 * afterwards, so a place whose only picture is unverified gets NO picture — never a different
 * row's url beside this row's credit. Empty for everyone else, which leaves the SQL unchanged.
 */
const freeOnly = (freeImagesOnly: boolean | undefined): string =>
  freeImagesOnly ? " AND i.rights = 'free'" : "";

const baseSelect = (freeImagesOnly?: boolean): string => {
  const free = freeOnly(freeImagesOnly);
  return `
  SELECT o.id, o.slug, o.name, o.summary, o.lat, o.lon,
         o.parking_lat, o.parking_lon, o.parking_distance_m, o.parking_note,
         o.drive_minutes, o.drive_km, o.proximity_ring,
         o.municipality, o.district, o.walk_km, o.ascent_m,
         o.look_at_only, o.gem_candidate, o.seasonal, o.weather_dependent,
         o.endorsement, o.status, o.discovery, o.field_layers,
         (SELECT group_concat(t.key)
            FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
           WHERE ot.outing_id = o.id AND t.kind = 'payoff')          AS payoff_csv,
         (SELECT url FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image,
         (SELECT attribution FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_attribution,
         (SELECT tier FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_tier,
         (SELECT rights FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_rights,
         -- The stem of our own rendition, NULL until photos:store has fetched it. The client
         -- prefers it and falls back to the remote url, so a half-finished store degrades to
         -- hotlinking rather than to a blank card.
         (SELECT local_path FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_local,
         -- What the credit line under the picture needs: CC BY and BY-SA require the author, the
         -- licence and a link to the source wherever the picture is shown.
         (SELECT licence FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_licence,
         (SELECT author FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_author,
         (SELECT source_url FROM image i
           WHERE i.outing_id = o.id${free} ${IMAGE_LADDER})                 AS image_source_url,
         -- Visits, ratings and the snooze are the viewer's household's. An account in another
         -- household looking at the same card must see "noch nie da gewesen", because that is
         -- true of them.
         (SELECT count(*) FROM visit v
           WHERE v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD}) AS visits,
         (SELECT max(visited_on) FROM visit v
           WHERE v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD}) AS last_visit,
         (SELECT round(avg(rating), 1) FROM visit v
           WHERE v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD}
             AND v.rating IS NOT NULL)                                 AS avg_rating,
         (SELECT until FROM snooze s
           WHERE s.outing_id = o.id AND s.household_id = ${VIEWER_HOUSEHOLD}
             AND s.until > datetime('now'))                            AS snoozed_until,
         -- Who snoozed it, when that was another member: their display name, first word taken
         -- in hydrate(). NULL when it was the viewer, or when nothing is snoozed.
         (SELECT CASE WHEN s.user_id = $viewer THEN NULL ELSE coalesce(unseal(u.display_name), '') END
            FROM snooze s JOIN app_user u ON u.id = s.user_id
           WHERE s.outing_id = o.id AND s.household_id = ${VIEWER_HOUSEHOLD}
             AND s.until > datetime('now'))                            AS snoozed_by,
         (SELECT via FROM snooze s
           WHERE s.outing_id = o.id AND s.household_id = ${VIEWER_HOUSEHOLD}
             AND s.until > datetime('now'))                            AS snoozed_via,
         (SELECT cost_adult_cents FROM outing_facts f
           WHERE f.outing_id = o.id)                                  AS cost_adult_cents,
         (SELECT cost_child_cents FROM outing_facts f
           WHERE f.outing_id = o.id)                                  AS cost_child_cents,
         (SELECT cost_note FROM outing_facts f
           WHERE f.outing_id = o.id)                                  AS cost_note,
         ${ADMISSION_EVIDENCE_SQL}                                    AS admission_evidence,
         -- Whatever this viewer's household answered by hand, as one small JSON object per row rather
         -- than a statement per card. hydrate() lays it over the three cost columns above and
         -- marks those fields as a human layer; see core/facts.ts.
         (SELECT json_group_object(uf.field, uf.value) FROM user_outing_facts uf
           WHERE uf.outing_id = o.id
             AND uf.household_id = ${VIEWER_HOUSEHOLD})               AS user_facts_json
    FROM outing o`;
};

const hydrate = (r: Row, viaName: DeviceNamer): OutingSummary => {
  const { payoff_csv, field_layers, user_facts_json, admission_evidence, ...rest } = r;
  let layers: Record<string, string> = {};
  try {
    layers = JSON.parse(field_layers) as Record<string, string>;
  } catch {
    // A malformed layer map must not cost the family the outing; it only means the UI
    // cannot show which fields were answered by hand.
  }
  const overlay = decodeFactsJson(user_facts_json);
  const cost = <T extends number | string>(field: string, fallback: T | null): T | null =>
    field in overlay ? (overlay[field] as T) : fallback;

  // The viewer's own answer beats the corpus's, on the card as well as on the sheet.
  const costs = {
    cost_adult_cents: cost("cost_adult_cents", rest.cost_adult_cents),
    cost_child_cents: cost("cost_child_cents", rest.cost_child_cents),
    cost_note: cost("cost_note", rest.cost_note),
  };

  return {
    ...rest,
    ...costs,
    admission: admissionOf({ name: rest.name, summary: rest.summary, ...costs, admission_evidence }),
    field_layers: layersWith(layers, overlay),
    snoozed_by: firstName(rest.snoozed_by),
    snoozed_via_name: viaName(rest.snoozed_via),
    payoff: payoff_csv ? payoff_csv.split(",") : [],
  };
};

/** Built once, used by both the page query and the count, so the two can never disagree. */
function buildWhere(
  db: Db,
  userId: number,
  filter: OutingFilter,
): {
  sql: string;
  params: Array<string | number>;
  /** With `q`: the `SearchTier` of each match, best first. */
  rank: { sql: string; params: string[] } | null;
} {
  /**
   * `published` alone, and `candidate` is a WAITING ROOM rather than a second deck.
   *
   * This read `status IN ('candidate','published')` until 2026-09-04, and while it did,
   * `publish` decided nothing the family could see: a row that failed its gate was shown
   * anyway. That was invisible only because every candidate was beyond the hour or
   * `look_at_only` — 979 rows shown, 0 of them candidates — so nothing forced the question.
   *
   * It has to be forced now, because `publish` gained a gate that can go BACKWARDS. A card
   * whose summary was cleared as wrong (`summaries:junk` and friends) goes back to
   * `candidate`, and "back" has to mean off the deck or the demotion is a no-op. `rejected`
   * would be the wrong state for it — that is the corpus's record of a REFUSAL, and these
   * places are real; they are waiting for something to be said about them. See
   * `docs/pipeline.md`, "Where a place is refused, and where it is not".
   */
  const where: string[] = ["o.status = 'published'"];
  const params: Array<string | number> = [];

  if (filter.maxDriveMinutes !== undefined) {
    where.push("o.drive_minutes IS NOT NULL AND o.drive_minutes <= ?");
    params.push(filter.maxDriveMinutes);
  }
  if (filter.ring !== undefined) {
    where.push("o.proximity_ring = ?");
    params.push(filter.ring);
  }
  if (!filter.includeLookAtOnly) {
    // A memorial is never suggested, but whoever searches for it finds it.
    const { q } = filter;
    const asked = q ? [...memorialsOfViolence(db)].filter(([, m]) => asksFor(q, m)).map(([id]) => id) : [];
    where.push(asked.length > 0 ? `(o.look_at_only = 0 OR o.id IN (${asked.map(() => "?").join(", ")}))` : "o.look_at_only = 0");
    params.push(...asked);
  }
  if (filter.unvisitedOnly) {
    where.push(
      `NOT EXISTS (SELECT 1 FROM visit v
                    WHERE v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD})`,
    );
  }
  if (filter.visitedOnly || filter.order === "longest_ago") {
    where.push(
      `EXISTS (SELECT 1 FROM visit v WHERE v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD})`,
    );
  }
  if (filter.favouritesOnly) where.push(`o.id IN (${FAVOURITE_IDS_SQL})`);
  if (!filter.includeSnoozed) {
    where.push(
      `NOT EXISTS (SELECT 1 FROM snooze s
                    WHERE s.outing_id = o.id AND s.household_id = ${VIEWER_HOUSEHOLD}
                      AND s.until > datetime('now'))`,
    );
  }
  /**
   * Never offer back something this viewer has discarded.
   *
   * `status = 'rejected'` above is the corpus's own answer — what the pipeline retired and
   * what the household's owner ruled out, which is curation everybody inherits. This is the
   * other half: a discard by somebody who is not the owner is theirs alone, recorded as an
   * `outing_id` exclusion carrying their user id, and it hides the card for them without
   * touching a row anyone else reads. See `src/pipeline/exclusions.ts`.
   */
  where.push(
    `NOT EXISTS (SELECT 1 FROM exclusion e
                  WHERE e.household_id = ${VIEWER_HOUSEHOLD} AND e.key_kind = 'outing_id'
                    AND e.key = CAST(o.id AS TEXT))`,
  );
  let rank: { sql: string; params: string[] } | null = null;
  if (filter.q) {
    // As JSON lists rather than one placeholder per id: a wide word finds hundreds of places.
    const found = [...searchPlaces(db, userId, filter.q)];
    const tier = (t: number): string => JSON.stringify(found.filter(([, own]) => own === t).map(([id]) => id));
    where.push("o.id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(found.map(([id]) => id)));
    rank = {
      sql: `CASE ${[0, 1, 2, 3].map((t) => `WHEN o.id IN (SELECT value FROM json_each(?)) THEN ${t}`).join(" ")} ELSE 4 END`,
      params: [0, 1, 2, 3].map(tier),
    };
  }
  if (filter.town !== undefined) {
    const towns = inList("o.municipality", townValues(
      db, "SELECT DISTINCT municipality AS v FROM outing WHERE municipality IS NOT NULL", filter.town));
    where.push(towns.sql);
    params.push(...towns.params);
  }
  const exclude = (filter.excludeIds ?? []).filter(Number.isInteger).slice(0, MAX_EXCLUDE_IDS);
  if (exclude.length > 0) {
    where.push(`o.id NOT IN (${exclude.map(() => "?").join(", ")})`);
    params.push(...exclude);
  }
  if (filter.ids) {
    if (filter.ids.length === 0) {
      // An explicit empty ranking means "nothing matched", which must not silently widen
      // back to the whole corpus.
      where.push("0");
    } else {
      where.push(`o.id IN (${filter.ids.map(() => "?").join(", ")})`);
      params.push(...filter.ids);
    }
  }
  /**
   * Payoff tags are alternatives, not requirements.
   *
   * One EXISTS per tag ANDs them, so selecting "Klettern", "Rutschen" and "Buddeln" asked for
   * a place that offers all three at once — 2 outings out of 896, where the family meant
   * "any of these would do" and there are 225. The wish list is a widening gesture; making it
   * narrow emptied the deck exactly when someone expressed the most interest.
   */
  const payoff = filter.payoff ?? [];
  if (payoff.length > 0) {
    where.push(
      `EXISTS (SELECT 1 FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
                WHERE ot.outing_id = o.id AND t.key IN (${payoff.map(() => "?").join(", ")}))`,
    );
    params.push(...payoff);
  }

  /**
   * Kühle Orte — thirty degrees and the question stops being what there is to do.
   *
   * Three ways a place qualifies, ORed: a cave is cool by construction, water is cool to
   * stand in, and a recorded shade fact settles it directly. The arm asks `shade > 0` rather
   * than `shade IS NOT NULL`, which is what keeps it honest in both directions — an
   * unanswered question and an answered "no shade here" both fail it, and a place starts
   * counting the moment someone actually records the answer.
   *
   * That mattered sooner than expected. When this was written `outing_facts.shade` was NULL
   * for every row, nothing wrote it, and the filter ran on cave-or-water alone: the correct
   * behaviour rather than a gap to paper over (ADR 0002). The facts stage has since started
   * filling it, and the third arm began contributing with nothing here to change.
   */
  if (filter.cool) {
    where.push(
      `(EXISTS (SELECT 1 FROM outing_tag ot JOIN tag t ON t.id = ot.tag_id
                 WHERE ot.outing_id = o.id AND t.key IN ('hoehle', 'wasser'))
        OR ${recorded("shade")} > 0)`,
    );
  }
  // Unknown is not indoors: a dry afternoon must not be promised on a guess.
  if (filter.indoor) where.push(`${recorded("indoor")} = 1`);

  return { sql: where.join(" AND "), params, rank };
}

/**
 * What is recorded about `outing o`. The viewer's own answer over the corpus's, the same way the
 * card reads it: somebody who stood there and recorded no shade must not be handed the place back
 * as cool.
 */
const recorded = (field: "shade" | "indoor"): string =>
  `coalesce((SELECT CAST(uf.value AS INTEGER) FROM user_outing_facts uf
              WHERE uf.outing_id = o.id AND uf.household_id = ${VIEWER_HOUSEHOLD} AND uf.field = '${field}'),
            (SELECT f.${field} FROM outing_facts f WHERE f.outing_id = o.id))`;

/** The most ids `excludeIds` honours: the guest store's own cap on snoozes and discards. */
export const MAX_EXCLUDE_IDS = 2000;

export function listOutings(db: Db, userId: number, filter: OutingFilter = {}): OutingSummary[] {
  const { sql, params, rank } = buildWhere(db, userId, filter);
  const limit = Math.min(filter.limit ?? 200, 1000);
  const offset = filter.offset ?? 0;

  // A semantic ranking is the answer to the question that was asked; re-sorting it by drive
  // time would throw away the only thing that made it relevant.
  // `longest_ago` is the question itself ("where have we not been for long"), so it outranks
  // both the search rank and a semantic ranking; those still decide WHICH places qualify.
  const longestAgo = filter.order === "longest_ago";
  const order = longestAgo
    ? `(SELECT max(visited_on) FROM visit v
          WHERE v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD}),
       o.drive_minutes IS NULL, o.drive_minutes`
    : filter.preserveIdOrder && filter.ids?.length
      ? `CASE o.id ${filter.ids.map((id, i) => `WHEN ${Number(id)} THEN ${i}`).join(" ")} END`
      : `${rank ? `${rank.sql}, ` : ""}o.drive_minutes IS NULL, o.drive_minutes`;
  const orderParams = longestAgo ? [] : (rank?.params ?? []);

  // `$viewer` is named because it appears half a dozen times across the select list and the
  // predicate; node:sqlite takes the named object first and then the anonymous values.
  const rows = db
    .prepare(
      `${baseSelect(filter.freeImagesOnly)}
        WHERE ${sql}
        ORDER BY ${order}, o.id
        LIMIT ? OFFSET ?`,
    )
    .all({ viewer: userId }, ...params, ...orderParams, limit, offset) as Row[];

  const viaName = deviceNamer(db, userId);
  const memorials = memorialsOfViolence(db);
  return rows.map((r) => ({ ...hydrate(r, viaName), ...(memorials.has(r.id) ? { memorial: true as const } : {}) }));
}

/**
 * The outing ids on the viewer's favourites list.
 *
 * "Favorit" in this app is the star on a card: membership of the viewer's ONE collection of kind
 * `favourites`, which the phone creates as "Favoriten" on the first star. `public/js/state.js`
 * also accepts a list merely NAMED "Favoriten" (from before the kind existed), so this does too —
 * a place the family starred must not stop being a favourite because of how its list was made.
 */
const FAVOURITE_IDS_SQL = `SELECT ci.outing_id FROM collection_item ci
                             JOIN collection c ON c.id = ci.collection_id
                            WHERE c.household_id = ${VIEWER_HOUSEHOLD}
                              AND (c.kind = 'favourites' OR unseal(c.name) = 'Favoriten')`;

export function favouriteIds(db: Db, userId: number): Set<number> {
  const rows = db.prepare(FAVOURITE_IDS_SQL).all({ viewer: userId }) as Array<{ outing_id: number }>;
  return new Set(rows.map((r) => r.outing_id));
}

/**
 * The viewer's favourites list, the way the phone finds it (`favourites()` in state.js): the
 * collection of kind `favourites`, else one named "Favoriten". With `create`, made the way the
 * phone makes it when there is none yet.
 */
export function favouritesCollection(db: Db, userId: number, create: boolean): number | null {
  const found = db
    .prepare(
      `SELECT id FROM collection
        WHERE household_id = ${HOUSEHOLD_OF} AND (kind = 'favourites' OR unseal(name) = 'Favoriten')
        ORDER BY kind = 'favourites' DESC, id LIMIT 1`,
    )
    .get(userId) as { id: number } | undefined;
  if (found) return found.id;
  return create ? createCollection(db, userId, "Favoriten", "favourites") : null;
}

/**
 * The true size of the result set, not the size of the first page.
 *
 * This used to run the full page query and measure the array, which capped the answer at
 * 1000 and paid for every correlated subquery in baseSelect() to produce a number. The
 * filter predicate is the only part that matters here.
 */
export function countOutings(db: Db, userId: number, filter: OutingFilter = {}): number {
  const { sql, params } = buildWhere(db, userId, filter);
  const row = db
    .prepare(`SELECT count(*) AS n FROM outing o WHERE ${sql}`)
    .get({ viewer: userId }, ...params) as { n: number };
  return row.n;
}

/** The ids of everything the filter finds, for a question about the whole answer and not a page. */
export function matchingIds(db: Db, userId: number, filter: OutingFilter): Set<number> {
  const { sql, params } = buildWhere(db, userId, filter);
  const rows = db.prepare(`SELECT o.id FROM outing o WHERE ${sql}`).all({ viewer: userId }, ...params) as Array<{ id: number }>;
  return new Set(rows.map((r) => r.id));
}

/**
 * Which text search answered `filter.q`, by its weakest hit: `name` when every one matched on its
 * name or municipality, `text` when a tag or a summary brought one in, `synonym` when an everyday
 * word did ("Schwimmbad" for a Freibad). `readingsOf` in `core/search.ts` says what it was read as.
 */
export function textSearchMode(db: Db, userId: number, filter: OutingFilter): SearchMode {
  const { sql, params, rank } = buildWhere(db, userId, filter);
  if (!rank) return "name";
  const row = db
    .prepare(`SELECT max(${rank.sql}) AS weakest FROM outing o WHERE ${sql}`)
    .get({ viewer: userId }, ...rank.params, ...params) as { weakest: number | null };
  return modeOf(row.weakest ?? 0);
}

export type OutingDetail = OutingSummary & {
  facts: Record<string, unknown> | null;
  tags: Array<{ key: string; label: string; kind: string }>;
  sources: Array<{ source_kind: string; url: string | null; title: string | null; licence: string | null; attribution: string | null }>;
  features: Array<{ kind: string; name: string | null; distance_m: number | null; role: string }>;
  images: Array<{ tier: string; url: string | null; local_path: string | null; licence: string | null; attribution: string | null; author: string | null; source_url: string | null; rights: string }>;
  visitLog: Array<{
    id: number; visited_on: string; rating: number | null; note: string | null; weather: string | null; kids_ages: string | null;
    /** The other member who recorded it (first name), or null when it was the viewer. */
    recordedBy: string | null;
    /** NULL the app, `device:<id>` a paired device, `assist` the voice assistant. */
    via: string | null;
    /** The device's name when `via` is one of the household's devices (`deviceNamer`). */
    viaName: string | null;
  }>;
  fallback: { slug: string; name: string; drive_minutes: number | null; detour_km: number } | null;
};

export function getOuting(
  db: Db,
  userId: number,
  slugOrId: string | number,
  opts: { freeImagesOnly?: boolean } = {},
): OutingDetail | null {
  const isId = typeof slugOrId === "number";
  const row = db
    .prepare(`${baseSelect(opts.freeImagesOnly)} WHERE ${isId ? "o.id = ?" : "o.slug = ?"}`)
    .get({ viewer: userId }, slugOrId) as Row | undefined;
  if (!row) return null;

  const viaName = deviceNamer(db, userId);
  const base: OutingSummary = { ...hydrate(row, viaName), ...(memorialsOfViolence(db, [row.id]).size > 0 ? { memorial: true as const } : {}) };

  // The corpus's evidence first, then this viewer's own answers over the top of it. Fields
  // nobody has answered stay NULL, which is the correct value and not a gap (ADR 0002).
  const global = db
    .prepare("SELECT * FROM outing_facts WHERE outing_id = ?")
    .get(base.id) as Record<string, unknown> | undefined;
  const mine = userFacts(db, userId, base.id);
  const facts =
    global === undefined
      ? Object.keys(mine).length === 0
        ? undefined
        : { outing_id: base.id, ...mine }
      : { ...global, ...mine };

  const tags = db
    .prepare(
      `SELECT t.key, t.label, t.kind FROM outing_tag ot
         JOIN tag t ON t.id = ot.tag_id WHERE ot.outing_id = ?`,
    )
    .all(base.id) as OutingDetail["tags"];

  const sources = db
    .prepare(
      `SELECT source_kind, url, title, licence, attribution FROM source_ref
        WHERE subject_kind = 'outing' AND subject_id = ?
        UNION
       SELECT sr.source_kind, sr.url, sr.title, sr.licence, sr.attribution FROM source_ref sr
         JOIN outing_poi op ON op.poi_id = sr.subject_id AND sr.subject_kind = 'poi'
        WHERE op.outing_id = ?`,
    )
    .all(base.id, base.id) as OutingDetail["sources"];

  const features = db
    .prepare(
      `SELECT p.kind, p.name, op.distance_m, op.role FROM outing_poi op
         JOIN poi p ON p.id = op.poi_id
        WHERE op.outing_id = ? ORDER BY op.distance_m`,
    )
    .all(base.id) as OutingDetail["features"];

  const images = db
    .prepare(`SELECT i.tier, i.url, i.local_path, i.licence, i.attribution, i.author, i.source_url, i.rights
         FROM image i WHERE i.outing_id = ?${freeOnly(opts.freeImagesOnly)} ${IMAGE_ORDER}`)
    .all(base.id) as OutingDetail["images"];

  const visitLog = db
    .prepare(
      `SELECT v.id, v.visited_on, v.rating, unseal(v.note) AS note, v.weather,
              unseal(v.kids_ages) AS kids_ages, v.via,
              CASE WHEN v.user_id = $viewer THEN NULL ELSE coalesce(unseal(u.display_name), '') END AS recordedBy
         FROM visit v JOIN app_user u ON u.id = v.user_id
        WHERE v.outing_id = ? AND v.household_id = ${VIEWER_HOUSEHOLD}
        ORDER BY v.visited_on DESC, v.id DESC`,
    )
    .all({ viewer: userId }, base.id) as OutingDetail["visitLog"];
  for (const v of visitLog) {
    v.recordedBy = firstName(v.recordedBy);
    v.viaName = viaName(v.via);
  }

  return {
    ...base,
    facts: facts ?? null,
    tags,
    sources,
    features,
    images,
    visitLog,
    fallback: findFallback(db, userId, base),
  };
}

/**
 * The nearest place the family has actually been and liked, close enough to rescue the
 * afternoon if the unknown spot turns out to be nothing.
 *
 * Three things this deliberately does *not* do. It does not fall back to a place nobody has
 * been — an unproven rescue is just a second gamble, so an empty visit log correctly yields
 * null and the card shows no fallback rather than a fake one. It does not rank by drive time
 * from home, which is the wrong distance entirely: the family is already standing at the
 * outing. And it does not reach across the map — beyond `maxDetourKm` the drive stops being
 * a rescue and becomes a second outing.
 *
 * Distance is straight-line from the outing, computed here rather than in SQL, because the
 * candidate set is every place the family has ever been: tens of rows, not thousands.
 */
export function findFallback(
  db: Db,
  userId: number,
  outing: { id: number; lat: number; lon: number },
  opts: { maxDetourKm?: number } = {},
): { slug: string; name: string; drive_minutes: number | null; detour_km: number } | null {
  const maxDetourM = (opts.maxDetourKm ?? 20) * 1000;

  const candidates = db
    .prepare(
      `SELECT o.id, o.slug, o.name, o.lat, o.lon, o.drive_minutes,
              avg(v.rating) AS avg_rating
         FROM outing o
         JOIN visit v ON v.outing_id = o.id AND v.household_id = ${VIEWER_HOUSEHOLD}
        WHERE o.id != ?
          -- A discarded place is an answer the family already gave. Without this the fallback
          -- offers it back on every other card's sheet, which is what this module's own header
          -- says must never happen. Both halves of "discarded": the corpus's own, and this
          -- viewer's household's private one.
          AND o.status IN ('candidate', 'published')
          AND NOT EXISTS (SELECT 1 FROM exclusion e
                           WHERE e.household_id = ${VIEWER_HOUSEHOLD} AND e.key_kind = 'outing_id'
                             AND e.key = CAST(o.id AS TEXT))
        GROUP BY o.id
       HAVING avg_rating IS NULL OR avg_rating >= 4`,
    )
    .all({ viewer: userId }, outing.id) as Array<{
    slug: string;
    name: string;
    lat: number;
    lon: number;
    drive_minutes: number | null;
  }>;

  let best: (typeof candidates)[number] | null = null;
  let bestM = Infinity;
  for (const c of candidates) {
    const m = haversineM(outing, c);
    if (m < bestM) {
      bestM = m;
      best = c;
    }
  }
  if (!best || bestM > maxDetourM) return null;

  return {
    slug: best.slug,
    name: best.name,
    drive_minutes: best.drive_minutes,
    detour_km: Math.round(bestM / 100) / 10,
  };
}

/**
 * What the phone sent for a visit, before it goes into the one table nothing can rebuild. Refuses
 * only what the app never sends: a visit made offline and refused here is lost (`js/api.js`).
 * The guest import holds its visits to the same rule.
 */
export function checkVisit(v: Omit<Parameters<typeof addVisit>[2], "outingId">): void {
  if (v.visitedOn != null && !isCalendarDay(v.visitedOn)) throw new LimitError(400, "Das Datum ist ungültig.");
  if (v.rating != null && !(Number.isInteger(v.rating) && v.rating >= 1 && v.rating <= 5)) {
    throw new LimitError(400, "Die Bewertung geht von 1 bis 5.");
  }
  // A child in the roster without a birth year comes as null, and the visit still counts.
  const ages = v.kidsAges as unknown;
  const isAge = (a: unknown): boolean => a === null || (Number.isInteger(a) && Math.abs(a as number) <= 130);
  if (ages != null && !(Array.isArray(ages) && ages.length <= MAX_PEOPLE && ages.every(isAge))) {
    throw new LimitError(400, "Das Alter der Kinder ist ungültig.");
  }
  checkText("Notiz", v.note, MAX_NOTE_LENGTH);
  checkText("Wetter", v.weather, MAX_NOTE_LENGTH);
  checkText("Kennung", v.clientRef, MAX_SHORT_TEXT);
}

/** The next visit's number. Never one a deleted visit had: see migration 0035. */
export const NEXT_VISIT_ID = `(SELECT 1 + max(coalesce((SELECT max(id) FROM visit), 0),
                                              coalesce((SELECT max(visit_id) FROM deleted_visit), 0)))`;

/**
 * Log a visit.
 *
 * `clientRef` makes the write idempotent: the phone mints one id per tap, and a retry after
 * a timeout returns the visit already recorded rather than adding a second one. This is the
 * only table in the system that cannot be rebuilt from upstream, so a duplicate here is a
 * permanent small lie about where the family has been.
 *
 * A retry of a visit somebody has deleted since records nothing: `id` is null and it counts as a
 * duplicate, so the phone stops asking.
 */
export function addVisit(
  db: Db,
  userId: number,
  input: {
    outingId: number;
    visitedOn?: string;
    rating?: number | null;
    kidsAges?: number[] | null;
    weather?: string | null;
    note?: string | null;
    clientRef?: string;
  },
  /** Who wrote it: NULL is the app, `device:<id>` a paired device (migration 0027). */
  via?: string,
): { id: number | null; duplicate: boolean } {
  // Per household too (migration 0030): after leaving, the old household's visit with this ref
  // is not this one, and must neither swallow the new write nor be handed back.
  if (input.clientRef) {
    const existing = db
      .prepare(`SELECT id FROM visit WHERE household_id = ${HOUSEHOLD_OF} AND user_id = ? AND client_ref = ?`)
      .get(userId, userId, input.clientRef) as { id: number } | undefined;
    if (existing) return { id: existing.id, duplicate: true };
    const deleted = db
      .prepare(`SELECT 1 FROM deleted_visit WHERE household_id = ${HOUSEHOLD_OF} AND user_id = ? AND client_ref = ?`)
      .get(userId, userId, input.clientRef);
    if (deleted !== undefined) return { id: null, duplicate: true };
  }

  checkVisit(input);
  if (recordedRows(db, "visit", userId) >= MAX_VISITS) {
    throw new LimitError(409, `Es sind schon ${MAX_VISITS} Besuche eingetragen. Mehr geht nicht.`);
  }

  const res = db
    .prepare(
      `INSERT INTO visit (id, user_id, household_id, outing_id, visited_on, rating, kids_ages,
                          weather, note, client_ref, created_at, via)
       VALUES (${NEXT_VISIT_ID}, ?, ${HOUSEHOLD_OF}, ?, ?, ?, seal(?), ?, seal(?), ?, ?, ?)`,
    )
    .run(
      userId,
      userId,
      input.outingId,
      input.visitedOn ?? localDay(new Date()),
      input.rating ?? null,
      // Defaulting to the household's current ages means the phone never has to ask; ADR 0002
      // does not apply, because this is a fact about us, not about the place. Read from the
      // `person` table rather than from a constant, so a roster edited this morning is the
      // one that lands on this afternoon's visit.
      JSON.stringify(input.kidsAges ?? kidAgesFrom(db, userId)),
      input.weather ?? null,
      input.note ?? null,
      input.clientRef ?? null,
      nowIso(),
      via ?? null,
    );
  return { id: Number(res.lastInsertRowid), duplicate: false };
}

/**
 * Takes a visit back, whoever in the viewer's household recorded it. False when the household has
 * no such visit. What stays is the phone's mark for it (`deleted_visit`), so that a replay cannot
 * bring it back. The assistant's mark (`assist:<place>:<day>`) does not stay: it names the place
 * and the day, and saying it again means it.
 */
export function deleteVisit(db: Db, userId: number, visitId: number): boolean {
  return tx(db, () => {
    const visit = db
      .prepare(`SELECT household_id, user_id, client_ref FROM visit WHERE id = ? AND household_id = ${HOUSEHOLD_OF}`)
      .get(visitId, userId) as { household_id: number; user_id: number; client_ref: string | null } | undefined;
    if (visit === undefined) return false;
    db.prepare("DELETE FROM visit WHERE id = ?").run(visitId);
    // The release before migration 0035 gives a deleted visit's number out again, so after going
    // back to it for a while the number can be here already. That mark moves on to a free one.
    db.prepare(`UPDATE deleted_visit SET visit_id = ${NEXT_VISIT_ID} WHERE visit_id = ?`).run(visitId);
    db.prepare("INSERT INTO deleted_visit (visit_id, household_id, user_id, client_ref, deleted_at) VALUES (?, ?, ?, ?, ?)").run(
      visitId, visit.household_id, visit.user_id,
      visit.client_ref?.startsWith("assist:") ? null : visit.client_ref, nowIso(),
    );
    return true;
  });
}

/** How long "nicht jetzt" lasts when nobody says otherwise; the server's and the phone's default. */
export const SNOOZE_DAYS = 60;

/** "Not today." Reversible by construction — see ADR 0004. */
export function snooze(
  db: Db,
  userId: number,
  outingId: number,
  days = SNOOZE_DAYS,
  reason?: string,
  /** Who wrote it: NULL is the app, `assist` the voice assistant (migration 0026). */
  via?: string,
): string {
  checkText("Grund", reason, MAX_SHORT_TEXT);
  const until = new Date(Date.now() + days * 86_400_000).toISOString();
  db.prepare(
    `INSERT INTO snooze (user_id, household_id, outing_id, until, reason, created_at, via)
     VALUES (?, ${HOUSEHOLD_OF}, ?, ?, seal(?), ?, ?)
     ON CONFLICT(household_id, outing_id) DO UPDATE SET user_id = excluded.user_id,
                                                        until = excluded.until,
                                                        reason = excluded.reason,
                                                        via = excluded.via`,
  ).run(userId, userId, outingId, until, reason ?? null, nowIso(), via ?? null);
  return until;
}

export function unsnooze(db: Db, userId: number, outingId: number): void {
  db.prepare(`DELETE FROM snooze WHERE household_id = ${HOUSEHOLD_OF} AND outing_id = ?`).run(userId, outingId);
}

/**
 * Take everything back off the "not today" pile at once, and say how many that was.
 *
 * A snooze is a judgement about one Saturday, not about a place (ADR 0004), and after a few
 * weekends of swiping the pile holds places that were only ever refused because it was
 * raining or because someone was tired. Undoing that one row at a time is a chore nobody
 * does, so the pile silently becomes permanent — the exact outcome the reversible/permanent
 * distinction exists to prevent.
 *
 * Rows that have already run out are deleted too. They no longer suppress anything (every
 * read filters on `until > datetime('now')`), so leaving them behind would mean a "cleared"
 * pile that still has rows in it, and the count returned here would not match what the
 * family was just looking at.
 */
export function unsnoozeAll(db: Db, userId: number): number {
  return Number(db.prepare(`DELETE FROM snooze WHERE household_id = ${HOUSEHOLD_OF}`).run(userId).changes);
}

export function listCollections(
  db: Db,
  userId: number,
): Array<{ id: number; name: string; slug: string; kind: string; count: number }> {
  return db
    .prepare(
      `SELECT c.id, unseal(c.name) AS name, unseal(c.slug) AS slug, c.kind,
              (SELECT count(*) FROM collection_item ci WHERE ci.collection_id = c.id) AS count
         FROM collection c WHERE c.household_id = ${HOUSEHOLD_OF} ORDER BY c.kind, unseal(c.name)`,
    )
    .all(userId) as Array<{ id: number; name: string; slug: string; kind: string; count: number }>;
}

/** A list entry: the card, plus who put it there and how. */
export type CollectionItem = OutingSummary & { recordedBy: string | null; via: string | null; viaName: string | null };

/**
 * The outings in one collection, in the order they were added.
 *
 * The join carries the household, so asking for another household's list id answers an empty
 * list rather than its contents. Every write below is scoped the same way, in the same terms.
 */
export function collectionItems(
  db: Db,
  userId: number,
  collectionId: number,
  opts: { freeImagesOnly?: boolean } = {},
): CollectionItem[] {
  const rows = db
    .prepare(
      `${baseSelect(opts.freeImagesOnly).replace(
        /\s*FROM outing o$/,
        `, ci.via AS item_via, ci.added_by AS item_by,
              (SELECT unseal(display_name) FROM app_user WHERE app_user.id = ci.added_by) AS item_by_name
    FROM outing o`,
      )}
         JOIN collection_item ci ON ci.outing_id = o.id
         JOIN collection c       ON c.id = ci.collection_id
                                AND c.household_id = ${VIEWER_HOUSEHOLD}
        WHERE ci.collection_id = ?
        ORDER BY ci.added_at`,
    )
    .all({ viewer: userId }, collectionId) as Array<
      Row & { item_via: string | null; item_by: number | null; item_by_name: string | null }
    >;
  // `added_by` is NULL for every entry made before 0029: no mark rather than a guess at the
  // list's creator.
  const viaName = deviceNamer(db, userId);
  return rows.map(({ item_via, item_by, item_by_name, ...r }) => ({
    ...hydrate(r, viaName),
    recordedBy: item_by === null ? null : recordedBy(userId, item_by, item_by_name),
    via: item_via,
    viaName: viaName(item_via),
  }));
}

/**
 * What has been discarded, so the interface can show and undo it.
 *
 * Two sets, deliberately. `status = 'rejected'` is the corpus's own: the pipeline's duds and
 * whatever the household's owner ruled out, which everybody inherits and everybody can see.
 * The second is this viewer's private discards, which exist only as an `outing_id` exclusion
 * carrying their user id and leave the corpus row alone.
 *
 * Discards are keyed by what was rejected rather than by outing id (ADR 0004). The reason is
 * therefore looked up by a key derived here, by calling the very function that wrote it,
 * rather than reassembling the string in SQL: the format is geohash-plus-normalised-name, and
 * a SQL reconstruction would silently stop matching the day either half changes. The rejected
 * set is small enough that doing this per row costs nothing.
 */
export function listDiscarded(
  db: Db,
  userId: number,
  opts: { limit?: number; corpusIsOwn?: boolean; curates?: boolean } = {},
): Array<{
  id: number;
  slug: string;
  name: string;
  municipality: string | null;
  /**
   * Whether this household discarded it. False for what hides it from everybody: the pipeline's
   * duds and what the operator ruled out. With `corpusIsOwn`, a person's corpus decision is theirs;
   * with `curates`, one made in the app is.
   */
  own: boolean;
  reason: string | null;
  /** 1 when it cannot be taken back: a hard reason, and not this household's own tap. */
  permanent: number;
  note: string | null;
  decided_at: string | null;
}> {
  const rejected = db
    .prepare(
      `SELECT * FROM (
         SELECT o.id, o.slug, o.name, o.municipality, o.lat, o.lon, o.updated_at, o.status,
                EXISTS (SELECT 1 FROM exclusion e
                         WHERE e.household_id = ${VIEWER_HOUSEHOLD} AND e.key_kind = 'outing_id'
                           AND e.key = CAST(o.id AS TEXT)) AS own,
                ${hiddenByHand("o.id")} AS by_hand
           FROM outing o) o
        WHERE o.status = 'rejected' OR o.own
        ORDER BY o.updated_at DESC LIMIT ?`,
    )
    .all({ viewer: userId }, opts.limit ?? 200) as Array<{
    id: number;
    slug: string;
    name: string;
    municipality: string | null;
    lat: number;
    lon: number;
    updated_at: string;
    own: number;
    by_hand: number;
  }>;

  // The household's own reason wins over the corpus's when both exist — `household_id IS NULL`
  // sorts as 1 and therefore last — because if they discarded it themselves, that is why it is
  // gone for them.
  const lookup = db.prepare(
    `SELECT reason, permanent, unseal(note) AS note, decided_at, decided_by FROM exclusion
      WHERE key_kind = 'geohash_name' AND key = ?
        AND (household_id IS NULL OR household_id = ${HOUSEHOLD_OF})
      ORDER BY household_id IS NULL LIMIT 1`,
  );

  return rejected.map((o) => {
    const mine = o.own === 1 || (o.by_hand === 1 && (opts.curates === true || opts.corpusIsOwn === true));
    const row = lookup.get(geohashNameKey(o.lat, o.lon, o.name), userId) as
      | { reason: string; permanent: number; note: string | null; decided_at: string; decided_by: string }
      | undefined;
    return {
      id: o.id,
      slug: o.slug,
      name: o.name,
      municipality: o.municipality,
      own: mine || (opts.corpusIsOwn === true && row?.decided_by === "human"),
      // A rejected outing with no matching exclusion row is possible — a status set by hand,
      // say. Reporting nulls is honest; inventing a reason is not.
      reason: row?.reason ?? null,
      permanent: mine ? 0 : row?.permanent ?? 0,
      note: row?.note ?? null,
      decided_at: row?.decided_at ?? o.updated_at,
    };
  });
}

/**
 * Adds an outing to one of the viewer's own lists.
 *
 * Returns whether the list exists FOR THIS CALLER, so the API can answer 404 for somebody
 * else's list rather than reporting a success that wrote nothing. Deliberately not "did a row
 * appear": adding a place that is already on the list is a success, and the phone taps that
 * button again more often than it taps a stale id.
 */
export function addToCollection(
  db: Db,
  userId: number,
  collectionId: number,
  outingId: number,
  /** How it was added: NULL the app, `device:<id>` a paired device, `assist` the voice assistant. */
  via?: string,
): boolean {
  const owned = db
    .prepare(`SELECT kind FROM collection WHERE id = ? AND household_id = ${HOUSEHOLD_OF}`)
    .get(collectionId, userId) as { kind: string } | undefined;
  if (owned === undefined) return false;

  if (db.prepare("SELECT 1 FROM collection_item WHERE collection_id = ? AND outing_id = ?").get(collectionId, outingId)) return true;
  // Never the favourites: the star has to work whatever else is full.
  if (owned.kind !== "favourites" && listItemRows(db, householdOf(db, userId)) >= MAX_LIST_ITEMS) {
    throw new LimitError(409, `In euren Listen sind schon ${MAX_LIST_ITEMS} Orte. Mehr geht nicht.`);
  }
  db.prepare(
    `INSERT INTO collection_item (collection_id, outing_id, added_at, via, added_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).run(collectionId, outingId, nowIso(), via ?? null, userId);
  return true;
}

export function removeFromCollection(
  db: Db,
  userId: number,
  collectionId: number,
  outingId: number,
): void {
  db.prepare(
    `DELETE FROM collection_item
      WHERE collection_id = ? AND outing_id = ?
        AND EXISTS (SELECT 1 FROM collection WHERE id = ? AND household_id = ${HOUSEHOLD_OF})`,
  ).run(collectionId, outingId, collectionId, userId);
}

/**
 * A list the household already has: its one favourites list, or a list whose name makes the
 * same slug. The message is German and safe to show; the route answers it with 409.
 */
export class CollectionConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollectionConflict";
  }
}

/** The star needs this name for its own list, in any spelling: see `favouritesCollection`. */
const FAVOURITES_NAME = "„Favoriten“ ist der Name der Liste mit den Sternen.";

/** `except` is the list being renamed, whose own name is not in its way. */
function refuseTakenName(db: Db, userId: number, slug: string, except = 0): void {
  if (slug && db.prepare(`SELECT 1 FROM collection WHERE household_id = ${HOUSEHOLD_OF} AND slug = seal_same(?) AND id <> ?`)
    .get(userId, slug, except) !== undefined) {
    throw new CollectionConflict("Im Haushalt gibt es schon eine Liste mit diesem Namen.");
  }
}

export function createCollection(
  db: Db,
  userId: number,
  name: string,
  kind: "list" | "favourites" = "list",
): number {
  checkText("Name der Liste", name, MAX_LIST_NAME);
  return tx(db, () => {
    // Never the favourites: the star has to work whatever else is full.
    if (kind === "list" && recordedRows(db, "collection", userId) >= MAX_LISTS) {
      throw new LimitError(409, `Du hast schon ${MAX_LISTS} Listen angelegt. Mehr geht nicht.`);
    }
    const slug = slugOf(name);
    // Checked here rather than left to the 0028 unique indexes, so the caller gets a sentence
    // instead of a constraint failure.
    if (kind === "favourites" && db.prepare(
      `SELECT 1 FROM collection WHERE household_id = ${HOUSEHOLD_OF} AND kind = 'favourites'`,
    ).get(userId) !== undefined) {
      throw new CollectionConflict("Im Haushalt gibt es schon eine Favoriten-Liste.");
    }
    // Spelled otherwise it is not taken for the favourites, but would stand in their way.
    if (kind === "list" && slug === "favoriten" && name !== "Favoriten") throw new CollectionConflict(FAVOURITES_NAME);
    refuseTakenName(db, userId, slug);
    const res = db
      .prepare(
        `INSERT INTO collection (user_id, household_id, name, slug, kind, created_at)
         VALUES (?, ${HOUSEHOLD_OF}, seal(?), seal_same(?), ?, ?)`,
      )
      .run(userId, userId, name, slug || `list-${Date.now()}`, kind, nowIso());
    return Number(res.lastInsertRowid);
  });
}

/**
 * One of the household's own lists, for a change to the list itself. Null for a list it does not
 * have; `LimitError` 400 for the favourites, which the star needs under their own name.
 */
function ownList(db: Db, userId: number, collectionId: number): { slug: string } | null {
  const list = db
    .prepare(`SELECT kind, unseal(slug) AS slug FROM collection WHERE id = ? AND household_id = ${HOUSEHOLD_OF}`)
    .get(collectionId, userId) as { kind: string; slug: string } | undefined;
  if (list === undefined) return null;
  if (list.kind === "favourites" || favouritesCollection(db, userId, false) === collectionId) {
    throw new LimitError(400, "Die Favoriten gehören zum Stern und bleiben, wie sie sind.");
  }
  return list;
}

/** Renames a list; false when the household has no such list. A name already taken is refused as in `createCollection`. */
export function renameCollection(db: Db, userId: number, collectionId: number, name: string): boolean {
  checkText("Name der Liste", name, MAX_LIST_NAME);
  return tx(db, () => {
    const list = ownList(db, userId, collectionId);
    if (list === null) return false;
    const slug = slugOf(name);
    if (slug === "favoriten") throw new CollectionConflict(FAVOURITES_NAME);
    refuseTakenName(db, userId, slug, collectionId);
    db.prepare("UPDATE collection SET name = seal(?), slug = seal_same(?) WHERE id = ?").run(name, slug || list.slug, collectionId);
    return true;
  });
}

/** Deletes a list and what is on it, never a place; false when the household has no such list. */
export function deleteCollection(db: Db, userId: number, collectionId: number): boolean {
  return tx(db, () => {
    if (ownList(db, userId, collectionId) === null) return false;
    db.prepare("DELETE FROM collection WHERE id = ?").run(collectionId);
    return true;
  });
}

export function metadata(db: Db, userId: number): {
  tags: Array<{ key: string; label: string; kind: string; count: number }>;
  rings: Array<{ ring: number; count: number }>;
  totals: { outings: number; withPayoff: number; visited: number; gems: number };
  /** When the place sources were last read, or null if they never have been. */
  placesDate: string | null;
  /** When the event calendars were last read, or null if they never have been. */
  eventsDate: string | null;
  /** The same as `placesDate`: the app prints it beside the number of places. */
  dataDate: string | null;
} {
  const tags = db
    .prepare(
      `SELECT t.key, t.label, t.kind,
              (SELECT count(*) FROM outing_tag ot
                 JOIN outing o ON o.id = ot.outing_id
                WHERE ot.tag_id = t.id AND o.drive_minutes <= 60) AS count
         FROM tag t ORDER BY t.kind, count DESC`,
    )
    .all() as Array<{ key: string; label: string; kind: string; count: number }>;

  const rings = db
    .prepare(
      `SELECT proximity_ring AS ring, count(*) AS count FROM outing
        WHERE proximity_ring IS NOT NULL GROUP BY proximity_ring ORDER BY ring`,
    )
    .all() as Array<{ ring: number; count: number }>;

  const totals = db
    .prepare(
      `SELECT
         (SELECT count(*) FROM outing WHERE drive_minutes <= 60) AS outings,
         (SELECT count(*) FROM outing WHERE drive_minutes <= 60 AND look_at_only = 0) AS withPayoff,
         -- The corpus counts are everyone's; "visited" is the one number here that is an
         -- answer about the household of the person looking at it.
         (SELECT count(DISTINCT outing_id) FROM visit WHERE household_id = ${HOUSEHOLD_OF}) AS visited,
         (SELECT count(*) FROM outing WHERE gem_candidate = 1) AS gems`,
    )
    .get(userId) as { outings: number; withPayoff: number; visited: number; gems: number };

  /**
   * How stale the data is, for the family to see: one date for the places, one for the Termine.
   *
   * It used to be the newest successful run of ANY stage. The nightly job judges and geocodes the
   * Termine it already has whether or not the harvest worked, so that date said "today" after a
   * failed night, and it stood beside the number of places, which the nightly job never reads.
   *
   * The places' date is when a source last listed one of them, not a row of the run log: places
   * are harvested on the laptop and pushed, and `pipeline_run` stays behind while `poi` travels.
   * Not `MAX(outing.updated_at)` either, which moves only when a row happens to change; a harvest
   * that finds nothing new still means the places are current.
   *
   * The Termine are harvested where they are shown, so theirs is the run log's, and only a run
   * that reached at least one town counts.
   */
  const placesDate = (db.prepare("SELECT MAX(last_seen_at) AS at FROM poi").get() as { at: string | null }).at;
  const eventsDate = (db
    .prepare(
      `SELECT MAX(finished_at) AS at FROM pipeline_run
        WHERE stage = 'harvest-events' AND status = 'ok' AND json_extract(stats, '$.townsFetched') > 0`,
    )
    .get() as { at: string | null }).at;

  return { tags, rings, totals, placesDate, eventsDate, dataDate: placesDate };
}
