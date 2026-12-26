import type { Db } from "../db/index.ts";
// The household's clock, not the container's. Three callers now ask the same question — this
// file, `push/schedule.ts` and `core/weather.ts` — so the rule lives in one module rather
// than being written out again wherever it is needed. See `core/time.ts`.
import {
  clockOfStamp, dayOfStamp, effectiveEnd, endDayOf, localDay, localNow, nextDay, NIGHT_ENDS,
} from "./time.ts";
import { inList, townValues } from "./town.ts";
import {
  allHosts,
  claimedOrganizerSql,
  findHost,
  type Host,
  hostIdOf,
  hostWhere,
} from "./hosts.ts";
import { HOUSEHOLD_OF } from "./household.ts";

/**
 * The one place events are read.
 *
 * An event is not an outing wearing a hat, and the read path says so. Everything in the
 * `outing` table is permanent and is ranked on how good it is; an event is gone by Sunday and
 * is ranked on how soon it is. Folding the two into one `ORDER BY` would mean answering "what
 * is worth doing" and "what is on this weekend" with the same sort, and they are different
 * questions.
 *
 * WHAT AN EVENT DELIBERATELY DOES NOT GET.
 *
 *   - No payoff filter and no `look_at_only` gate. Both are standing judgements about a place
 *     that will still be there next year, formed from evidence an event row does not have.
 *   - No navigable coordinate. `lat`/`lon` are the MUNICIPALITY's, `coord_precision` says so
 *     on every row, and the venue is carried as the source's own text — `Waldfreibad Eningen`,
 *     `zwischen den Rathäusern` — never geocoded. Sending a family to a town centroid and
 *     calling it the venue is the wrong-place failure this project keeps measuring.
 *   - No `family_ok IS NULL` rows. 1 615 of 2 534 events do not say enough for anyone to judge
 *     them, and the answer to that is to leave them out, not to guess. What IS listed is
 *     `family_ok = 1` (the source names children or a fitting age) and `family_ok = 2` (open to
 *     everyone by its kind, a Weihnachtsmarkt — see `OPEN_KINDS` in `pipeline/event-family.ts`),
 *     and every card says which as `family`, so the two are never shown as one claim.
 *   - No row whose own source says it is full, unless the caller asks for it. See `FULL_SQL`.
 *   - No row that is cancelled, postponed or gone from its calendar. See `NOT_ON_SQL`.
 */

export type EventFilter = {
  maxDriveMinutes?: number;
  /** How far ahead to look. An event three months out is not an answer to "was geht heute". */
  withinDays?: number;
  /**
   * An exact range of household days, both ends inclusive, in place of `withinDays`.
   *
   * For a caller that asks about a particular stretch — "am Wochenende" — rather than about the
   * next fortnight. An event counts when any part of it falls inside the range, so a run that
   * opened in June is on a Saturday in September. The range never reaches back past now: a
   * Termin that is over is not an answer to anything, whatever day it was on. Checked by
   * `eventRange` before it gets here.
   */
  from?: string;
  to?: string;
  limit?: number;
  /**
   * Whether to include events the source says are full. Default false.
   *
   * The two callers want opposite things and the difference is not cosmetic. The DECK is a
   * recommendation — putting a full workshop in front of the family is the worst failure this
   * app has, because they would plan a Mittwoch around it — so the deck excludes them. The
   * CALENDAR is a record of what is on, and "this exists, and it went before you looked" is
   * worth knowing: it tells the household to book earlier next time. So the calendar passes
   * true and badges the row.
   *
   * The default is the safe one, so a caller that has not thought about it cannot recommend a
   * full event by omission.
   */
  includeFull?: boolean;
  /**
   * The viewer whose household's bells keep a cancelled or withdrawn Termin in the calendar.
   *
   * Only read together with `includeFull`, the calendar's flag. Nobody needs a list of things
   * that do not happen, except for the ones they were planning to go to: a bookmarked Termin
   * that vanished without a word would look like a fault, and the family would drive there. The
   * card says `cancelled` or `withdrawn`. A suggestion never shows one, bookmarked or not.
   */
  bookmarkedBy?: number;
  /** Pick each Termin's pictures from `rights = 'free'` rows only — see `freeOnly`. */
  freeImagesOnly?: boolean;
  /**
   * Only this organiser's events — `gemeinde:eningen-unter-achalm`, `museum:3984`.
   *
   * Resolved to a SQL fragment by `core/hosts.ts` and applied INSIDE the query, so a `LIMIT`
   * is not eaten by rows that are then discarded. An id this build cannot resolve matches
   * nothing rather than everything: a stale link is a reason to show an empty list, never a
   * reason to label somebody else's Termine with the wrong Veranstalter.
   */
  hostId?: string;
  /**
   * Only events in this town — `Tübingen`, `tuebingen`. Matched on the municipality; the
   * venue text is read only for a row whose municipality is empty, because a Reutlingen
   * Termin that names a Tübingen square is still Reutlingen's. See `core/town.ts`. A town
   * nothing matches answers an empty list.
   */
  town?: string;
};

/** One picture on a Termin card, carrying its own subject and its own credit. */
export type EventImage = {
  url: string;
  local_path: string | null;
  tier: string | null;
  rights: string;
  /** NULL on an `unverified` row: nobody stated one, and none is assumed. */
  licence: string | null;
  author: string | null;
  attribution: string | null;
  source_url: string | null;
  /** `event`, `outing` or `host` — whose picture this one is. */
  subject: "event" | "outing" | "host";
};

export type EventCard = {
  /** So the deck never has to guess which shape it is holding. */
  kind: "event";
  id: number;
  municipality: string;
  title: string;
  summary: string | null;
  /** The source's own words for the place. Not a coordinate, and never geocoded. */
  venue_text: string | null;
  organizer: string | null;
  url: string | null;
  starts_at: string;
  ends_at: string | null;
  all_day: boolean;
  /** The day this is next on, which for a run of dates already begun is today. */
  next_occurrence: string;
  /** `heute`, `morgen`, or `Sa 12.9.` */
  when_label: string;
  /** `14:30` — null when the source stated no time. */
  time_label: string | null;
  /**
   * The stated end, as a Berlin day and a Berlin clock. Both null where nothing was stated.
   *
   * Here rather than on the phone because `ends_at` needs exactly the same zone branch as
   * `starts_at` does, and a card that read `17:00 bis 16:00` — which is what slicing the two
   * differently produces — is worse than one that gives no end at all. `end_day` is also what
   * decides "läuft bis Sonntag", so both halves of that question come from one rule.
   */
  end_day: string | null;
  end_time_label: string | null;
  lat: number;
  lon: number;
  coord_precision: string;
  drive_minutes: number | null;
  family_verdict: string | null;
  /**
   * Why it is listed: `accepted` where the source names children or an age that fits, `open`
   * where nobody named an audience but the kind of event is for everyone. The card labels the
   * second "Für alle" and never "für Kinder".
   */
  family: "accepted" | "open";
  /**
   * What the source says it costs, and what it says about signing up — its own words, or null.
   *
   * Verbatim on purpose. `70,- € zzgl. Museumseintritt` and `mit Voranmeldung · Maximal 7
   * Personen` are sentences, not a number and a boolean, and normalising either one throws
   * away the half that tells the family what to actually do.
   *
   * NULL is the normal answer — 6 of 2 534 rows state a price — and it is the correct one: a
   * guided tour with no published price is UNKNOWN, not free. Unlike a place, where a forest
   * playground with no fee tag really is free, an event says nothing about its admission
   * unless somebody wrote it down, so a "nur kostenlos" filter must reject it rather than
   * assume in its favour (ADR 0002).
   */
  price: string | null;
  signup: string | null;
  /** The picture, or null. See `eventImageLadder`. */
  image: string | null;
  /** `free` or `unverified`. An unverified picture is a loan, not a fill. */
  image_rights: string | null;
  /** Which channel it came off, so the card can name it: `web`, `press`, `wikimedia`. */
  image_tier: string | null;
  /**
   * The credit line, exactly as its publisher wrote it, or null.
   *
   * Worth carrying to the card even on an `unverified` row, which is the case that looks
   * wrong at first glance. A komm.ONE town publishes `img_copyright` beside the picture —
   * `© Oliver Kelkar`, `©Mr. Music - stock.adobe.com` — and a museum's press page states a
   * Bildnachweis per file. Those are assertions by the publisher, not inferences by us, and
   * showing them is strictly more honest than the bare hostname the card used to fall back
   * to. What it must NOT do is imply a licence: `image_rights` stays `unverified`, the card
   * keeps saying "Rechte ungeprüft" after the name, and the pre-public purge still keys on
   * rights rather than on whether a credit happens to be present.
   */
  image_attribution: string | null;
  /** The page the picture was found on, kept as provenance. */
  image_source_url: string | null;
  /** Stem of the locally stored rendition, or NULL if there is none yet. */
  image_local: string | null;
  /**
   * EVERY picture this Termin can honestly show, best first — `image` above is this list's head.
   *
   * An event that has one picture of its own is not thereby limited to one. The Freilichtmuseum
   * Beuren publishes eight photographs of itself, so a Bastelnachmittag there can show the
   * afternoon's own picture AND then the place the family is driving to.
   *
   * `subject` travels with each entry rather than sitting on the card, because the entries have
   * DIFFERENT subjects — the first may be the Termin, the rest the venue — and a gallery that
   * labelled them all with the first one's subject would claim the museum's Schäfertage
   * photograph depicts this Wednesday's craft session.
   */
  images: EventImage[];
  /**
   * WHOSE picture it is: `event`, `outing` or `host`.
   *
   * The card must say so for anything but `event`. A photograph of the Freilichtmuseum on a
   * Bastelnachmittag card is a picture of the place, not of the afternoon, and a family that
   * reads it as the latter has been told something nobody published.
   */
  image_subject: "event" | "outing" | "host" | null;
  /**
   * Who the source says it is for — `FAMILIEN-FERIEN-PROGRAMM`, `Erwachsene` — or null.
   *
   * This is the sentence the suitability judgement was formed from, kept so a detail sheet can
   * show its working rather than asking the family to trust a verdict. Null on 2 520 of 2 534
   * rows, which is most of why so many events stay undecided.
   */
  audience: string | null;
  /**
   * The outing this event happens at, when the harvest matched the venue to one by identity.
   *
   * 44 of 2 534 rows have one. An id rather than a coordinate on purpose: an event's own
   * `lat`/`lon` are the municipality centroid, and the outing's are the actual place.
   */
  outing_id: number | null;
  /** That outing's slug and name, so a card can link to the place without a second request. */
  outing_slug: string | null;
  outing_name: string | null;
  /**
   * Who put it on, resolved from the CALENDAR the row came off rather than from whatever
   * `event.organizer` happens to hold — 365 distinct strings over 467 rows, most of them
   * one-offs and some of them prose. The one exception is narrow and verified: a stated
   * organiser that exactly equals a curated venue's name resolves to that venue. See
   * `core/hosts.ts`.
   *
   * Carried on the card for the same reason `outing_slug` is: the sheet links to the
   * organiser's other Termine, and a second request to find out its name would be a round
   * trip for three fields the row already knows. Null where no registry names one.
   */
  host_id: string | null;
  host_name: string | null;
  host_kind: string | null;
  /** True when the source's own words say the event is full. See `FULL_SQL`. */
  full: boolean;
  /** The source says it does not take place. See `eventStatus`. */
  cancelled: boolean;
  /** The source says it was moved. Which date the row carries, the old or the new, is unknown. */
  postponed: boolean;
  /** Its calendar no longer lists it: withdrawn, or moved to a row of its own. */
  withdrawn: boolean;
};

type Row = Omit<
  EventCard,
  | "kind" | "next_occurrence" | "when_label" | "time_label" | "all_day" | "full"
  | "cancelled" | "postponed" | "withdrawn"
  | "host_id" | "host_name" | "host_kind" | "end_day" | "end_time_label" | "family"
  // Not a column: the gallery is a second query, joined on by id after the rows come back.
  | "images"
> & {
  all_day: number;
  is_full: number;
  status: "cancelled" | "postponed" | null;
  source_cancelled: number;
  withdrawn_at: string | null;
  family_ok: number;
  /** Which parser family produced the row. Read only to resolve the organiser. */
  source_kind: string | null;
};

const DAY_MS = 86_400_000;

const withFunctions = new WeakSet<Db>();

/**
 * Teach this connection the event rules that SQL cannot say: `event_end` (when it is over),
 * `event_day` and `event_end_day` (the Berlin days it starts on and ends with) and `event_status` (cancelled or postponed). The functions ARE the TypeScript ones, so there is
 * no second copy to drift. Called by every reader, because connections are opened in many places.
 */
export function eventFunctions(db: Db): void {
  if (withFunctions.has(db)) return;
  const text = (v: unknown): string | null => (v === null ? null : String(v));
  db.function("event_end", { deterministic: true }, (starts, ends) =>
    effectiveEnd(text(starts) ?? "", text(ends)));
  db.function("event_end_day", { deterministic: true }, (starts, ends) =>
    ends === null ? null : endDayOf(text(starts) ?? "", text(ends) ?? ""));
  db.function("event_status", { deterministic: true }, (title, signup) =>
    eventStatus(text(title) ?? "", text(signup)));
  db.function("event_day", { deterministic: true }, (starts) => dayOf(text(starts) ?? ""));
  withFunctions.add(db);
}

/**
 * `family_ok` for an event open to everyone — `FAMILY_OPEN` in `pipeline/event-family.ts`, which
 * writes it. Spelled out here because `core` does not import from `pipeline`.
 */
const FAMILY_OPEN_SQL = 2;
const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"] as const;

/**
 * When the source itself says the event is full.
 *
 * Written once, as SQL, and used twice: as a selected expression so every card carries the
 * flag, and in the WHERE so a caller that excludes full events still gets the number of rows
 * it asked for, rather than a LIMIT quietly eaten by rows that are then thrown away.
 *
 * MEASURED, NOT GUESSED. Across all 2 534 rows the only fullness wording that occurs in these
 * two fields is `ausgebucht` — once in `signup` (`Die Veranstaltung ist leider ausgebucht!`)
 * and four times in `title` (`[AUSGEBUCHT] Workshop: …`). `belegt` and `keine Plätze` occur
 * zero times and are not carried on the strength of sounding plausible. `ausverkauft` also
 * occurs zero times here and IS carried, because it is the same statement in a different
 * register and the cost of matching it wrongly is a dropped Termin rather than a wasted
 * Mittwoch.
 *
 * `summary` is deliberately NOT searched, although it is where the word appears most — 14
 * rows. Eight of those are marketing praise for a past success (`ausverkaufte Arenen`, `fünf
 * ausverkaufte Konzerte spielte`), which means precisely the opposite, and two more are a
 * stray line from a programme listing describing a different date entirely. A field where
 * most matches invert the meaning is not evidence.
 */
const FULL_SQL = `(lower(coalesce(e.signup, '')) LIKE '%ausgebucht%'
                OR lower(coalesce(e.signup, '')) LIKE '%ausverkauft%'
                OR lower(e.title) LIKE '%ausgebucht%'
                OR lower(e.title) LIKE '%ausverkauft%')`;

/** Ways a German calendar says that a Termin does not take place. */
const CANCELLED = new RegExp(
  [
    "(?<!\\p{L})(?:abgesagt|entfällt|cancell?ed)(?!\\p{L})",
    // A headline, not a noun in a sentence: "Absage: Laternenumzug".
    "^absage$",
    // The object has to be missing: "fällt aus allen Wolken" is a story, "fällt aus" is not.
    "(?<!\\p{L})fällt(?:\\s+(?:leider|heute|ersatzlos|krankheitsbedingt|witterungsbedingt))?" +
      "(?:\\s+(?:wegen|aufgrund)\\s[^.!?]{1,40}?)?\\s+aus(?=\\s*(?:$|[^\\p{L}\\s]|(?:wegen|aufgrund|am)\\s))",
    "(?<!\\p{L})findet\\s+(?:\\p{L}+\\s+){0,3}nicht\\s+statt(?!\\p{L})",
  ].join("|"),
  "u",
);
const POSTPONED = /(?<!\p{L})(?:verschoben|neuer termin)(?!\p{L})/u;
/** "wird nicht abgesagt" says the opposite. */
const DENIED = /(?<!\p{L})nicht\s+(?:abgesagt|entfällt|verschoben)/u;
/** What is waived is the fee, not the Termin: "die Gebühr für Kinder entfällt", "entfällt der Eintritt". */
const FEE = "\\p{L}*(?:eintritt|gebühr|kosten|beitrag|anmeld|preis)\\p{L}*";
const WAIVED = new RegExp(`${FEE}(?:\\s+für\\s+\\p{L}+)?\\s+entfällt|entfällt\\s+(?:der|die|das)\\s+${FEE}`, "gu");
/** A rule for bad weather or too few sign-ups, not news. Titles name people and places after "bei". */
const IF_TITLE = /(?<!\p{L})(?:falls|sofern|sollte|evtl|eventuell|ggf)(?!\p{L})|(?<!\p{L})bei\s+(?:\p{L}+\s+){0,2}\p{L}*(?:regen|wetter|witterung|sturm|schnee|gewitter|frost|nässe|hitze|glätte)/u;
const IF_SIGNUP = /(?<!\p{L})(?:bei|falls|wenn|sofern|sollten?|kann|können|könnten?|müssten?|evtl|eventuell|ggf|vorbehalten)(?!\p{L})/u;

/**
 * Whether the source's own words say that a Termin is off or was moved.
 *
 * MEASURED: on 2026-12-26 the live app suggested "[Fällt aus!] Workshop: Vater und Kind in
 * Ludwigsburg". Read from the title and the signup text only, for the reason `FULL_SQL` gives:
 * prose uses these words for other dates and for fees. The signup text is a sentence and usually
 * states a RULE ("bei Regen entfällt die Veranstaltung"), so a sentence with a condition in it
 * says nothing about this Termin. A title is read in its parts, so that "Abgesagt: Draußen bei
 * Wind und Wetter" is a cancellation and "Kinderfest (entfällt bei Regen)" is not. A row this
 * cannot decide stays on: hiding a Termin that takes place is a mistake too.
 */
export function eventStatus(title: string, signup: string | null): "cancelled" | "postponed" | null {
  const plain = (s: string): string => s.normalize("NFC").toLocaleLowerCase("de").replace(/\s+/g, " ").trim();
  const said = [
    ...plain(title).split(/\s*[:!()[\]|*–]\s*|\s+-+\s*|\s*-+\s+/).map((text) => ({ text, unless: IF_TITLE })),
    ...plain(signup ?? "").split(/\s*[.!?;·]\s*/).map((text) => ({ text, unless: IF_SIGNUP })),
  ]
    .filter(({ text, unless }) => !unless.test(text) && !DENIED.test(text))
    .map(({ text }) => text.replace(WAIVED, ""));
  if (said.some((text) => CANCELLED.test(text))) return "cancelled";
  return said.some((text) => POSTPONED.test(text)) ? "postponed" : null;
}

/** It does not take place as listed, by the source's words, its status field or its silence. */
const GONE_SQL = `(e.source_cancelled = 1 OR e.withdrawn_at IS NOT NULL
                OR event_status(e.title, e.signup) IS 'cancelled')`;
/** Not something to suggest. A postponed Termin is still news in the calendar, never a tip. */
const NOT_ON_SQL = `(e.source_cancelled = 1 OR e.withdrawn_at IS NOT NULL
                OR event_status(e.title, e.signup) IS NOT NULL)`;

/**
 * The picture a Termin gets, and WHOSE picture it is.
 *
 * Three rungs, weakest last, and the subject travels with the URL because the card has to say
 * which rung it landed on. A photograph an editor uploaded for this Termin illustrates the
 * Termin. The venue's photograph illustrates the PLACE it happens at — true, useful, and a
 * different sentence. An organiser's photograph is weaker still. Presenting any of the lower
 * two as the event's own picture would tell the family something nobody published, which is
 * the failure this project's first rule is about; so `image_subject` is not decoration, it is
 * the thing that keeps the lower rungs honest.
 *
 * The host rung joins `event.host_key` (migration 0020, filled by `events-hosts`), NOT
 * `event.organizer`. That distinction is the whole reason the column exists. `organizer` is
 * free text populated on 34 of 281 upcoming rows, 32 of the 33 distinct strings carry exactly
 * one event, and eleven strings are reused by DIFFERENT bodies across two to six municipalities
 * — so joining on it reached an eighth of the corpus and mis-bound 38 of the events it did
 * reach. `host_key` is derived from the calendar registry, covers 2 535 of 2 535 rows across 64
 * hosts, and cannot collide two organisers.
 *
 * Ordering by subject inside ONE subquery per column, exactly as the outing ladder does, so
 * the URL and the rights can never be selected from different rows.
 */
/**
 * Which rung a candidate row sits on, asked WITHOUT naming the outer query.
 *
 * SQLite permits an outer column reference in a subquery's WHERE and in its SELECT, but NOT in
 * its ORDER BY — `ORDER BY CASE WHEN i.event_id = e.id …` prepares as "no such column: e.id".
 * It does not need to: migration 0019's CHECK guarantees exactly one of the three subject
 * columns is non-null, and the WHERE above has already restricted the rows to THIS event, its
 * outing and its organiser. So which column is filled is the same question as which rung, and
 * it can be asked of `i` alone.
 */
const SUBJECT_RANK = `CASE WHEN i.event_id IS NOT NULL THEN 0
                           WHEN i.outing_id IS NOT NULL THEN 1
                           ELSE 2 END`;

/**
 * Which of a Termin's reachable pictures is the best one.
 *
 * Subject first, always: a photograph OF this event beats any photograph of the venue, however
 * pretty. Below that it matches the outing cards' order — tier before rights, because rights
 * decide what we may DO with a picture, not whether it depicts the place. Sorting Freilichtmuseum
 * Beuren by rights first led its card with a stone ornament over a doorway while five press
 * photographs of the museum in use sat underneath.
 */
const IMAGE_PREFERENCE = `${SUBJECT_RANK},
                          i.is_primary DESC,
                          CASE i.tier WHEN 'family' THEN 0 WHEN 'community' THEN 1
                                      WHEN 'press' THEN 2
                                      WHEN 'destination_one' THEN 3
                                      WHEN 'wikimedia' THEN 4
                                      WHEN 'mapillary' THEN 5 WHEN 'flickr' THEN 6
                                      WHEN 'web' THEN 7 ELSE 8 END,
                          CASE i.rights WHEN 'free' THEN 0 ELSE 1 END,
                          i.id`;

/**
 * Only freely licensed pictures, for a viewer who may not see the unverified ones (anyone outside
 * the owner household). Part of the reach itself rather than a filter afterwards, so a Termin
 * whose only picture is unverified gets NO picture, and the credit columns still come from the
 * same row as the url. Empty for everyone else, which leaves the SQL unchanged.
 */
const freeOnly = (freeImagesOnly: boolean | undefined): string =>
  freeImagesOnly ? " AND i.rights = 'free'" : "";

/** The pictures a Termin may show: its own, then its venue's, then its organiser's. */
const eventImageReach = (free: string): string => `FROM image i
       WHERE (i.event_id = e.id
              OR (e.outing_id IS NOT NULL AND i.outing_id = e.outing_id)
              OR (e.host_key IS NOT NULL AND i.host_key = e.host_key))${free}`;

const eventImageLadder = (free: string): string => `${eventImageReach(free)}
       ORDER BY ${IMAGE_PREFERENCE}
       LIMIT 1`;

const selectList = (freeImagesOnly?: boolean): string => {
  const ladder = eventImageLadder(freeOnly(freeImagesOnly));
  return `e.id, e.source_kind, e.municipality, e.title, e.summary, e.venue_text, e.organizer, e.url,
              e.starts_at, e.ends_at, e.all_day, e.lat, e.lon, e.coord_precision,
              e.drive_minutes, e.family_ok, e.family_verdict, e.price, e.signup, e.audience,
              e.outing_id, o.slug AS outing_slug, o.name AS outing_name,
              (SELECT i.url ${ladder})    AS image,
              (SELECT i.rights ${ladder}) AS image_rights,
              (SELECT i.tier ${ladder})   AS image_tier,
              (SELECT i.attribution ${ladder}) AS image_attribution,
              (SELECT i.source_url ${ladder})  AS image_source_url,
              (SELECT i.local_path ${ladder})  AS image_local,
              (SELECT CASE WHEN i.event_id IS NOT NULL THEN 'event'
                           WHEN i.outing_id IS NOT NULL THEN 'outing'
                           ELSE 'host' END ${ladder}) AS image_subject,
              ${FULL_SQL} AS is_full,
              event_status(e.title, e.signup) AS status, e.source_cancelled, e.withdrawn_at`;
};

/**
 * The venue as a place, when the harvest matched one.
 *
 * A LEFT JOIN: an event held `zwischen den Rathäusern` has no outing and must still be
 * returned. Joined here rather than resolved by the caller so that the two names an event can
 * carry — its own `venue_text` and the outing's — come out of one query and cannot disagree.
 */
const FROM = "FROM event e LEFT JOIN outing o ON o.id = e.outing_id";

/**
 * One row into a card, supplying the labels and the nulls the schema could not.
 *
 * Returns the card without its gallery: `images` comes from a second query the callers run once
 * for the whole page, so this function is deliberately unable to invent an empty one.
 */
/**
 * `from` is the first day the caller asked about, when it is later than today. A run already
 * under way is then on that day rather than on today: asked about the weekend, an exhibition
 * that opened in June is on Saturday. `when_label` is still relative to today.
 */
function card(r: Row, today: string, from?: string): Omit<EventCard, "images"> {
  const allDay = r.all_day === 1;
  const occurrence = nextOccurrence(r.starts_at, from !== undefined && from > today ? from : today);
  const { is_full, source_kind, family_ok, status, source_cancelled, withdrawn_at, ...rest } = r;
  const hostId = hostIdOf(source_kind, r.municipality, r.outing_id, r.organizer);
  const host = hostId === null ? null : findHost(hostId);
  return {
    ...rest,
    host_id: host?.id ?? null,
    host_name: host?.name ?? null,
    host_kind: host?.kind ?? null,
    kind: "event" as const,
    family: family_ok === FAMILY_OPEN_SQL ? "open" : "accepted",
    all_day: allDay,
    next_occurrence: occurrence,
    when_label: whenLabel(occurrence, today),
    // A run already under way has no meaningful start time today, only opening hours the
    // source did not publish, so the clock is dropped rather than invented.
    time_label: occurrence === dayOf(r.starts_at) ? timeLabel(r.starts_at, allDay) : null,
    end_day: r.ends_at === null ? null : (endDayOf(r.starts_at, r.ends_at) ?? dayOf(r.ends_at)),
    end_time_label: r.ends_at === null ? null : timeLabel(r.ends_at, allDay),
    full: r.is_full === 1,
    cancelled: source_cancelled === 1 || status === "cancelled",
    postponed: status === "postponed",
    withdrawn: withdrawn_at !== null,
  };
}

/**
 * `2026-09-12T18:00:00+02:00` -> `2026-09-12`, in BERLIN. Works on a bare date too.
 *
 * Not `iso.slice(0, 10)`, which is the same string only for a stamp that carries no zone.
 * `2026-09-26T22:00:00.000Z` is an all-day event on Berlin's 27th and slicing advertised it
 * on the 26th — measured at 10 of 282 deck rows on the wrong DAY, which is the "confidently
 * wrong" failure this project's first rule is about. The slice survives as a fallback for a
 * stamp `instantOf` cannot read at all, because a day that is probably right beats no card.
 */
export const dayOf = (iso: string): string => dayOfStamp(iso) ?? iso.slice(0, 10);

/**
 * The day an event is next on.
 *
 * Not simply its start. 36 of the 37 recurring feeds in this corpus are a run of consecutive
 * days — an exhibition, a Kirbe — published as ONE row whose `starts_at` may be months back
 * and whose `ends_at` is still ahead. `heute` is the honest answer for those, and the start
 * date would be a wrong one.
 */
export function nextOccurrence(starts_at: string, today: string): string {
  const start = dayOf(starts_at);
  return start > today ? start : today;
}

/**
 * `heute`, `morgen`, or `Sa 12.9.`
 *
 * Two words for the two days that matter and a dated weekday after that. The year is left off
 * on purpose: nothing in this list is more than a few weeks out, and `Sa 12.9.2026` reads like
 * a deadline rather than a Saturday.
 */
export function whenLabel(occurrence: string, today: string): string {
  if (occurrence === today) return "heute";
  if (occurrence === nextDay(today)) return "morgen";

  const d = new Date(`${occurrence}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}.${d.getUTCMonth() + 1}.`;
}

/**
 * `2026-09-12T18:00:00+02:00` -> `18:00` on the kitchen clock, and null for an all-day or
 * dateless row.
 *
 * `clockOfStamp` rather than `slice(11, 16)`, and the difference is not cosmetic: the slice
 * prints whatever the source's own zone was, so a row stored as `…T12:00:00Z` read `12:00`
 * and the family would have arrived two hours late. 226 of 282 deck rows were showing a
 * clock that was not Berlin's.
 */
export function timeLabel(starts_at: string, allDay: boolean): string | null {
  if (allDay || !starts_at.includes("T")) return null;
  return clockOfStamp(starts_at);
}

/**
 * Judged-suitable events that have not finished, soonest first.
 *
 * `ends_at` is nullable — only 47 of Eningen's 134 rows state an end — so an event with no
 * stated end is treated as running to the close of its start day. See `effectiveEnd`.
 */
/**
 * Every picture reachable from a set of Termine, keyed by event id, in `IMAGE_PREFERENCE` order.
 *
 * One query for the whole page rather than one per card: the deck asks for up to two hundred
 * Termine, and a per-row correlated subquery is the shape that made `/api/outings` take 358 ms.
 *
 * The per-event cap is applied in JS because SQLite has no per-group LIMIT, and the cap is small
 * enough that fetching the rest and dropping them costs nothing measurable.
 */
function imagesFor(db: Db, ids: readonly number[], freeImagesOnly?: boolean): Map<number, EventImage[]> {
  const out = new Map<number, EventImage[]>();
  if (ids.length === 0) return out;

  const marks = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT e.id AS event_id, i.url, i.local_path, i.tier, i.rights, i.licence, i.author,
              i.attribution, i.source_url,
              CASE WHEN i.event_id IS NOT NULL THEN 'event'
                   WHEN i.outing_id IS NOT NULL THEN 'outing'
                   ELSE 'host' END AS subject
         FROM event e
         JOIN image i
           ON (i.event_id = e.id
               OR (e.outing_id IS NOT NULL AND i.outing_id = e.outing_id)
               OR (e.host_key IS NOT NULL AND i.host_key = e.host_key))
        WHERE e.id IN (${marks}) AND i.url IS NOT NULL${freeOnly(freeImagesOnly)}
        ORDER BY e.id, ${IMAGE_PREFERENCE}`,
    )
    .all(...ids) as Array<EventImage & { event_id: number }>;

  for (const r of rows) {
    const list = out.get(r.event_id) ?? [];
    // Eight pictures of one museum is a gallery nobody swipes to the end of.
    if (list.length >= MAX_EVENT_IMAGES) continue;
    list.push({
      url: r.url,
      local_path: r.local_path,
      tier: r.tier,
      rights: r.rights,
      licence: r.licence,
      author: r.author,
      attribution: r.attribution,
      source_url: r.source_url,
      subject: r.subject,
    });
    out.set(r.event_id, list);
  }
  return out;
}

const MAX_EVENT_IMAGES = 6;

export function listEvents(db: Db, filter: EventFilter = {}, now: Date = new Date()): EventCard[] {
  const today = localDay(now);
  const { sql, params } = liveWindow(filter, now, db);

  /**
   * With a range, soonest ON THE DAY IT IS ON rather than soonest start. Ordered by start alone,
   * every exhibition that opened in June comes before Saturday's Kinderfest, and with a limit
   * they are the whole answer to "was ist am Wochenende los". The day is the later of the
   * event's own start day and the first day asked about — what `next_occurrence` says. On one
   * day, a Termin that starts and ends on it comes before a run that merely overlaps it, then
   * by start time. Without a range the order is what it always was.
   */
  const range = filter.from !== undefined && filter.to !== undefined;
  const first = range && filter.from! > today ? filter.from! : today;
  const order = range
    ? `max(event_day(e.starts_at), ?),
              coalesce(event_end_day(e.starts_at, e.ends_at) > event_day(e.starts_at), 0),
              e.starts_at ASC`
    : "e.starts_at ASC";

  const rows = db
    .prepare(
      `SELECT ${selectList(filter.freeImagesOnly)}
         ${FROM}
        WHERE ${sql}
        ORDER BY ${order}
        LIMIT ?`,
    )
    // A range is a question about a stretch of days, and six rows rarely answer one.
    .all(...params, ...(range ? [first] : []), filter.limit ?? (range ? 20 : 6)) as Row[];

  const shots = imagesFor(
    db,
    rows.map((r) => r.id),
    filter.freeImagesOnly,
  );
  return rows.map((r) => ({ ...card(r, today, filter.from), images: shots.get(r.id) ?? [] }));
}

/** The widest range `eventRange` accepts: two months, which is more than any question asks. */
export const MAX_RANGE_DAYS = 60;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `2026-09-19` and a real calendar day — not `2026-02-29`, not `2026-9-19`. */
const isDay = (s: string): boolean => {
  if (!ISO_DAY.test(s)) return false;
  const at = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === s;
};

/**
 * The `from` and `to` query parameters, checked: the range, null when neither was given, or a
 * sentence saying what is wrong with them for a 400.
 *
 * Both or neither, because half a range has no honest reading — "from Saturday" until when?
 */
export function eventRange(
  from: string | null,
  to: string | null,
): { from: string; to: string } | null | string {
  if (from === null && to === null) return null;
  if (from === null || to === null) return "from and to go together: give both or neither";
  if (!isDay(from) || !isDay(to)) return "from and to must be calendar dates, YYYY-MM-DD";
  if (to < from) return "to must not be before from";
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
  if (span > MAX_RANGE_DAYS) return `to must be at most ${MAX_RANGE_DAYS} days after from`;
  return { from, to };
}

/**
 * The window every question about "what is on" is asked through, as one fragment.
 *
 * Written once and used by both readers below, because the counts beside the organiser names
 * have to mean the same thing as the list the family gets when they tap one. Two copies of a
 * date window is how a screen ends up promising `7 Termine` and then showing five.
 */
function liveWindow(
  filter: EventFilter,
  now: Date,
  db: Db,
): { sql: string; params: Array<string | number | null> } {
  const range = filter.from !== undefined && filter.to !== undefined;
  const horizon = range
    ? filter.to!
    : localDay(new Date(now.getTime() + (filter.withinDays ?? 14) * DAY_MS));
  // The later of now and the start of `from`: what is over stays over, whatever was asked. For
  // what began before `from`, that day starts at `NIGHT_ENDS`: Saturday's late party is not one
  // of Sunday's, while a walk from four to six on Sunday morning is.
  const current = localNow(now);
  const from = range ? filter.from! : "";
  const morning = `${from}T${NIGHT_ENDS}`;
  const floor = range && morning > current ? morning : current;
  eventFunctions(db);
  const gone = filter.bookmarkedBy === undefined
    ? `NOT ${GONE_SQL}`
    : `(NOT ${GONE_SQL} OR e.id IN (SELECT event_id FROM event_bookmark WHERE household_id = ${HOUSEHOLD_OF}))`;
  // A hostId this build cannot resolve matches nothing. Falling through to no filter would
  // put every town's Termine under one organiser's name, which is the wrong-place failure in
  // its calendar form.
  const host = filter.hostId === undefined ? null : hostWhere(filter.hostId);
  const hostSql = filter.hostId === undefined ? null : (host?.sql ?? "1 = 0");
  const town = filter.town === undefined ? null : townWhere(db, filter.town);

  return {
    sql: `e.family_ok IN (1, ${FAMILY_OPEN_SQL})
          AND event_end(e.starts_at, e.ends_at) >= CASE WHEN event_day(e.starts_at) < ? THEN ? ELSE ? END
          AND event_day(e.starts_at) <= ?
          AND (? IS NULL OR e.drive_minutes IS NULL OR e.drive_minutes <= ?)
          AND ${filter.includeFull ? gone : `NOT ${FULL_SQL} AND NOT ${NOT_ON_SQL}`}${hostSql === null ? "" : `\n          AND ${hostSql}`}${
            town === null ? "" : `\n          AND ${town.sql}`}`,
    params: [
      from,
      floor,
      current,
      horizon,
      filter.maxDriveMinutes ?? null,
      filter.maxDriveMinutes ?? null,
      ...(filter.includeFull && filter.bookmarkedBy !== undefined ? [filter.bookmarkedBy] : []),
      ...(host?.params ?? []),
      ...(town?.params ?? []),
    ],
  };
}

/** The `town` predicate: the municipality, or the venue text where there is no municipality. */
function townWhere(db: Db, town: string): { sql: string; params: string[] } {
  const muni = inList("e.municipality", townValues(
    db, "SELECT DISTINCT municipality AS v FROM event WHERE municipality != ''", town));
  const venue = inList("e.venue_text", townValues(
    db,
    "SELECT DISTINCT venue_text AS v FROM event WHERE coalesce(municipality, '') = '' AND venue_text IS NOT NULL",
    town,
  ));
  return {
    sql: `(${muni.sql} OR (coalesce(e.municipality, '') = '' AND ${venue.sql}))`,
    params: [...muni.params, ...venue.params],
  };
}

/** An organiser with the number of Termine it has inside the window that was asked about. */
export type HostSummary = Host & {
  /** 0 is a correct answer and stays in the list. See `countLabel`. */
  events: number;
};

/**
 * Every organiser, with how many Termine each has in the caller's window.
 *
 * Here rather than in `core/hosts.ts` because this file is the one place events are read and
 * that is the rule worth keeping — `hosts.ts` owns identity and owns no SQL. It answers over
 * ALL known organisers, not only the ones with something on: a Gemeinde with a quiet month
 * is still the answer to "who is there", and hiding it would make the list a function of the
 * weather rather than of the region.
 *
 * The count is a GROUP BY over the same window as `listEvents`, folded to organisers in
 * JavaScript because the registry that names them is a config file rather than a table. That
 * is an aggregate over at most a few hundred groups with no LIMIT on it, so there is nothing
 * a later filter could eat.
 */
export function listHosts(db: Db, filter: EventFilter = {}, now: Date = new Date()): HostSummary[] {
  const { sql, params } = liveWindow(filter, now, db);
  // The organiser is grouped through the registry's own filter rather than raw: 365 distinct
  // strings would otherwise make 365 groups out of a query that wants a few dozen, and only
  // the handful a venue row names verbatim can change the answer. See `claimedOrganizerSql`.
  const claim = claimedOrganizerSql();
  const rows = db
    .prepare(
      `SELECT e.source_kind, e.municipality, e.outing_id, ${claim.sql} AS organizer, count(*) AS n
         FROM event e
        WHERE ${sql}
        GROUP BY e.source_kind, e.municipality, e.outing_id, organizer`,
    )
    .all(...claim.params, ...params) as Array<{
      source_kind: string | null;
      municipality: string | null;
      outing_id: number | null;
      organizer: string | null;
      n: number;
    }>;

  const counts = new Map<string, number>();
  for (const r of rows) {
    const id = hostIdOf(r.source_kind, r.municipality, r.outing_id, r.organizer);
    if (id === null) continue;
    counts.set(id, (counts.get(id) ?? 0) + r.n);
  }

  return allHosts().map((h) => ({ ...h, events: counts.get(h.id) ?? 0 }));
}

/**
 * One event, by id — the detail sheet the calendar opens.
 *
 * The same live window as `listEvents`, and for the same reason: this table is the only
 * thing in the database that expires, and a sheet is as capable of sending a family to last
 * year's Kirbe as a card is. An event that is over answers null, and the interface says so
 * rather than dressing a finished date as "heute".
 *
 * A full event is NOT filtered out here. The sheet is reached by opening something the family
 * already chose to look at, which makes hiding it at that point a broken link rather than a
 * kindness; the card carries `full` and the sheet says so in words. The same goes for a
 * cancelled, postponed or withdrawn one, which is exactly what a link from a bell has to say.
 */
export function getEvent(
  db: Db,
  id: number,
  now: Date = new Date(),
  opts: { freeImagesOnly?: boolean } = {},
): EventCard | null {
  const today = localDay(now);
  eventFunctions(db);
  const row = db
    .prepare(
      `SELECT ${selectList(opts.freeImagesOnly)}
         ${FROM}
        WHERE e.id = ?
          AND e.family_ok IN (1, ${FAMILY_OPEN_SQL})
          AND event_end(e.starts_at, e.ends_at) >= ?`,
    )
    .get(id, localNow(now)) as Row | undefined;

  if (!row) return null;
  return { ...card(row, today), images: imagesFor(db, [row.id], opts.freeImagesOnly).get(row.id) ?? [] };
}
