/**
 * The guest store (`wg.guest.v1` in the browser) as POST /api/guest/import receives it.
 *
 * Shared by the server (`core/guest-import.ts`) and, as the contract, by `public/js/guest.js`,
 * which writes it. Field names are the browser's; the importer validates every one, so these
 * types say what a well-behaved client sends, not what the server may assume.
 */

/** The payload version this server understands. Anything else is refused. */
export const GUEST_IMPORT_VERSION = 1;

/** Rows per array, and items per list: a browser store larger than this is not a guest's. */
export const GUEST_IMPORT_MAX_ROWS = 2000;

/** The longest `importId` accepted. The browser sends a UUID (36 characters). */
export const GUEST_IMPORT_MAX_ID_LENGTH = 100;

/** The longest discard note accepted, after trimming. */
export const GUEST_DISCARD_NOTE_MAX = 200;

/** What `via` says on the rows that carry the column (visit, snooze, list item, bookmark). */
export const GUEST_IMPORT_VIA = "guest-import";

export type GuestList = {
  /** Negative in the browser, so it can never be mistaken for a server id. Not stored. */
  id: number;
  name: string;
  /** Outing ids. */
  items: number[];
};

export type GuestVisit = {
  /** The browser's id for the visit; one already in the target household is skipped. */
  clientRef: string;
  outingId: number;
  /** `YYYY-MM-DD`. */
  visitedOn: string;
  rating?: number | null;
  note?: string | null;
  weather?: string | null;
  /** Null for a child in the roster without a birth year. */
  kidsAges?: Array<number | null> | null;
};

export type GuestSnooze = {
  outingId: number;
  /** ISO timestamp. One already in the past is dropped. */
  until: string;
};

export type GuestDiscard = {
  outingId: number;
  /** One of the discard reasons the API accepts. Always lands as a private household discard. */
  reason: string;
  /** Why, in the guest's words: stored on the exclusion like the discard route's `note`. */
  note?: string;
};

/** A roster entry, in the shape `createPerson` accepts. */
export type GuestPerson = {
  name: string;
  role: "kid" | "adult";
  bornYear?: number | null;
  guest?: boolean | number;
  likes?: string[];
  note?: string | null;
};

export type GuestFact = {
  outingId: number;
  /** One of `WRITABLE_FACTS`. */
  fact: string;
  value: number | string | boolean;
  /** When the guest answered (ISO). Decides which answer wins on merge; the import's time if absent. */
  answeredAt?: string;
};

/** "Zuletzt angesehen": exactly one of `outingId` / `eventId`. Lands as an `opened` interaction. */
export type GuestRecent = {
  outingId?: number;
  eventId?: number;
  /** ISO timestamp. */
  at: string;
};

export type GuestImportPayload = {
  version: typeof GUEST_IMPORT_VERSION;
  /**
   * Makes the import idempotent. Generated once per browser store; a store that was changed after
   * it had been sent (the answer may have been lost) comes as `<id>.2`, then `<id>.3`.
   */
  importId: string;
  /** Outing ids. */
  favourites: number[];
  lists: GuestList[];
  visits: GuestVisit[];
  snoozes: GuestSnooze[];
  discards: GuestDiscard[];
  people: GuestPerson[];
  facts: GuestFact[];
  /** Event ids. */
  bookmarks: number[];
  recent: GuestRecent[];
};

/** The kinds of row an import carries, in one place so counts and caps agree. */
export const GUEST_IMPORT_KINDS = [
  "favourites",
  "lists",
  "visits",
  "snoozes",
  "discards",
  "people",
  "facts",
  "bookmarks",
  "recent",
] as const;

export type GuestImportKind = (typeof GUEST_IMPORT_KINDS)[number];

/** Counts per kind; `listItems` counts the places inside lists. */
export type GuestImportCounts = Record<GuestImportKind | "listItems", number>;

export type ImportResult = {
  importId: string;
  /** The household everything landed in. */
  householdId: number;
  /** Rows written per kind, before duplicates of what the household already had folded away. */
  imported: GuestImportCounts;
  skipped: {
    /** Rows naming an outing that is not published, or an event that is not live. */
    unknown: GuestImportCounts;
    /** Rows that were malformed (bad id, bad value, a fact that is not writable, …). */
    invalid: GuestImportCounts;
    /** Snoozes whose `until` had already passed. */
    expiredSnoozes: number;
    /** Visits whose `clientRef` the household already has, or that repeat one in the payload. */
    duplicateVisits: number;
    /** Roster entries whose name and role the household already has. */
    duplicatePeople: number;
  };
};
