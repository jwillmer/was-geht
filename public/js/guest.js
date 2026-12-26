/**
 * The guest store: a visitor's personal state, kept in this browser and nowhere else.
 *
 * A guest browses without signing in, and the server holds nothing personal for them. Their
 * favourites, lists, visits, snoozes, discards, roster, answers and bells live here instead,
 * under one localStorage key, until a Google sign-in carries them into a household
 * (`exportForImport`, POST /api/guest/import).
 *
 * THE RULE THIS FILE KEEPS: every personal call is answered in the server's own words. Each
 * operation returns `{status, body}` exactly as the matching route in src/api/app.ts would
 * for the same input, so api.js can hand a guest's call here instead of to `fetch` and every
 * screen above it keeps working unchanged. Where the server answers with corpus data this
 * store does not hold (a list's cards, a bookmark's event), the answer carries `refs` — the
 * `o12`/`e5` ids to look up through /api/auswahl, which a guest may read.
 *
 * Guest writes never fail for want of a signal, so there is no outbox here: a refusal is only
 * ever the one the server would give for the same input.
 *
 * The whole document is read, changed and written back on every write. One key, one JSON
 * value, so a write is all-or-nothing and two tabs cannot leave half a change behind. A
 * document that does not parse is moved aside to `wg.guest.v1.corrupt` and a fresh one begun:
 * a guest's state is worth keeping, but never worth an error on screen.
 */
import { answeredAdmission, DISCARD_REASONS } from "./format.js";

export const GUEST_KEY = "wg.guest.v1";
export const CORRUPT_KEY = "wg.guest.v1.corrupt";

/** Rows per array the import accepts (design: POST /api/guest/import). */
export const IMPORT_CAP = 2000;

/** "Nicht heute" lasts this long when nobody says otherwise; src/core/outings.ts. */
const SNOOZE_DAYS = 60;

/** How many opened places and events are kept for "Zuletzt angesehen"; src/core/interactions.ts. */
const RECENT_KEEP = 60;

/** The longest note on a sorted-out place the import takes; src/core/guest-types.ts. */
const IMPORT_NOTE_MAX = 200;

/** The longest note or weather on a visit an account takes; src/core/limits.ts. */
const MAX_VISIT_TEXT = 5_000;

/** The arrays that make up a guest's state, in the import payload's order. */
const ARRAYS = ["favourites", "lists", "visits", "snoozes", "discards", "people", "facts", "bookmarks", "recent"];

/** Every reason the discard route accepts; src/api/app.ts (`[...HARD_REASONS, ...SOFT_REASONS]`). */
const REASONS = DISCARD_REASONS.map(([id]) => id);

/** The hand-writable facts and their types; a copy of `WRITABLE` in src/core/facts.ts. */
const WRITABLE = {
  age_min: "int",
  age_max: "int",
  duration_minutes: "int",
  stroller_ok: "bool",
  carrier_needed: "bool",
  toilets: "bool",
  changing_table: "bool",
  food_onsite: "bool",
  picnic_ok: "bool",
  bbq_ok: "bool",
  shade: "bool",
  cost_adult_cents: "int",
  cost_child_cents: "int",
  cost_note: "text",
  opening_hours: "text",
};

/** The id the guest's favourites list answers to. User lists count down from -2. */
const FAVOURITES_ID = -1;

const newUuid = () => (globalThis.crypto?.randomUUID
  // Same fallback as api.js `newClientRef`: `randomUUID` needs a secure context.
  ? globalThis.crypto.randomUUID()
  : `wg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

const ok = (status, body) => ({ status, body });

/** The slug `createCollection` derives from a name; src/core/outings.ts. */
const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** A fresh document. `seq` and `favouritesMade` are this store's own and never exported. */
function emptyDoc(uuid) {
  return {
    importId: uuid(),
    favourites: [],
    lists: [],
    visits: [],
    snoozes: [],
    discards: [],
    people: [],
    facts: [],
    bookmarks: [],
    recent: [],
    seq: { list: FAVOURITES_ID - 1, person: -1, visit: -1 },
    favouritesMade: false,
  };
}

// ── people: validation copied from src/core/people.ts ─────────────────────────────

class PersonError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (message) => { throw new PersonError(400, message); };

const MAX_NAME = 40;
const MAX_NOTE = 200;
const DERIVED = new Set(["id", "age", "initial", "recordedBy"]);

/** `readPatch`, src/core/people.ts, in this store's field names. */
function readPersonPatch(input, now) {
  if (!isObject(input)) bad("expected an object describing a person");
  const values = {};
  for (const [key, raw] of Object.entries(input)) {
    if (DERIVED.has(key)) continue;
    switch (key) {
      case "name": {
        if (typeof raw !== "string") bad("name must be text");
        const name = raw.trim();
        if (name.length === 0) bad("name is required");
        if (name.length > MAX_NAME) bad(`name must be at most ${MAX_NAME} characters`);
        values.name = name;
        break;
      }
      case "role":
        if (raw !== "kid" && raw !== "adult") bad("role must be 'kid' or 'adult'");
        values.role = raw;
        break;
      case "bornYear": {
        if (raw === null || raw === "") { values.bornYear = null; break; }
        const year = Number(raw);
        const thisYear = now.getFullYear();
        if (!Number.isInteger(year) || year < 1900 || year > thisYear) {
          bad(`bornYear must be a year between 1900 and ${thisYear}, or null`);
        }
        values.bornYear = year;
        break;
      }
      case "guest":
        if (typeof raw === "boolean") values.guest = raw ? 1 : 0;
        else if (raw === 0 || raw === 1 || raw === "0" || raw === "1") values.guest = Number(raw);
        else bad("guest must be true or false");
        break;
      case "likes": {
        if (!Array.isArray(raw)) bad("likes must be a list of payoff tag keys");
        const likes = [];
        for (const entry of raw) {
          if (typeof entry !== "string") bad("likes must be a list of payoff tag keys");
          const k = entry.trim();
          if (k.length > 0 && !likes.includes(k)) likes.push(k);
        }
        values.likes = likes;
        break;
      }
      case "note": {
        if (raw === null) { values.note = null; break; }
        if (typeof raw !== "string") bad("note must be text");
        const note = raw.trim();
        if (note.length > MAX_NOTE) bad(`note must be at most ${MAX_NOTE} characters`);
        values.note = note.length === 0 ? null : note;
        break;
      }
      default:
        bad(`${key} is not a person field`);
    }
  }
  return values;
}

/** A stored person as the API hands it out (`hydrate`, src/core/people.ts). */
const personOut = (p, year) => ({
  id: p.id,
  name: p.name,
  role: p.role === "adult" ? "adult" : "kid",
  bornYear: p.bornYear,
  age: p.bornYear === null ? null : year - p.bornYear,
  guest: p.guest ? 1 : 0,
  likes: [...p.likes],
  note: p.note,
  initial: p.name.charAt(0).toUpperCase(),
  // Always the viewer's own: a browser has one person in it.
  recordedBy: null,
});

const isResident = (p) => p.role === "adult" && p.guest === 0;

/** `coerce`, src/core/facts.ts. Throws with the server's `why`. */
function coerceFact(kind, value) {
  if (value === null || value === "") return null;
  if (kind === "bool") {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value === 1 || value === 0 || value === "1" || value === "0") return Number(value);
    if (value === "yes" || value === "ja") return 1;
    if (value === "no" || value === "nein") return 0;
    throw new Error("expected true/false");
  }
  if (kind === "int") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error("expected a number");
    if (n < 0) throw new Error("must not be negative");
    return Math.round(n);
  }
  const text = String(value).trim();
  if (text.length > 500) throw new Error("too long");
  return text.length === 0 ? null : text;
}

/** Item refs as the interactions route reads them; src/core/interactions.ts. */
function parseRefs(body) {
  if (!isObject(body)) return "body must be a JSON object";
  const { kind, items } = body;
  if (kind !== "shown" && kind !== "opened") return "kind must be 'shown' or 'opened'";
  if (!Array.isArray(items)) return "items must be a list";
  if (items.length > 20) return "at most 20 items";
  const refs = [];
  for (const item of items) {
    const m = typeof item === "string" ? /^([oe])(\d{1,15})$/.exec(item) : null;
    if (!m) return "items must look like o12 or e5";
    refs.push(`${m[1]}${Number(m[2])}`);
  }
  return { kind, refs };
}

// ── the store ─────────────────────────────────────────────────────────────────────

/**
 * A guest store over `storage` (anything with getItem/setItem/removeItem). `now` and `uuid`
 * are injected so tests can fix the clock and the ids.
 */
/** `localStorage`, or null where reading the property itself throws (storage blocked for the site). */
const browserStorage = () => {
  try { return globalThis.localStorage ?? null; } catch { return null; }
};

export function createGuestStore({
  storage = browserStorage(),
  now = () => new Date(),
  uuid = newUuid,
} = {}) {
  /**
   * The document when storage refused it (private mode, quota). The guest carries on for this
   * page; a reload starts from whatever storage last accepted.
   */
  let memo = null;

  const fill = (doc) => {
    for (const key of ARRAYS) if (!Array.isArray(doc[key])) doc[key] = [];
    // Rows an older build or a hand edit left malformed are dropped or repaired, so no read
    // below can trip over them.
    doc.lists = doc.lists.filter((l) => isObject(l) && Number.isInteger(l.id) && typeof l.name === "string")
      .map((l) => ({ ...l, items: Array.isArray(l.items) ? l.items : [] }));
    doc.people = doc.people.filter((p) => isObject(p) && Number.isInteger(p.id) && typeof p.name === "string")
      .map((p) => ({ ...p, likes: Array.isArray(p.likes) ? p.likes : [], bornYear: p.bornYear ?? null, note: p.note ?? null, guest: p.guest ? 1 : 0, sortOrder: Number(p.sortOrder) || 0 }));
    doc.visits = doc.visits.filter((v) => isObject(v) && Number.isInteger(v.outingId) && typeof v.visitedOn === "string");
    doc.snoozes = doc.snoozes.filter((x) => isObject(x) && Number.isInteger(x.outingId) && typeof x.until === "string");
    doc.discards = doc.discards.filter((d) => isObject(d) && Number.isInteger(d.outingId) && typeof d.reason === "string");
    doc.facts = doc.facts.filter((f) => isObject(f) && Number.isInteger(f.outingId) && typeof f.fact === "string");
    doc.recent = doc.recent.filter((r) => isObject(r) && typeof r.ref === "string" && /^[oe]\d+$/.test(r.ref));
    if (!isObject(doc.seq)) doc.seq = {};
    // Counters recovered from the rows, so a document written by hand or an older build
    // cannot hand out an id that is already taken.
    const lowest = (rows, start) => rows.reduce((m, r) => (Number.isInteger(r?.id) && r.id <= m ? r.id - 1 : m), start);
    doc.seq.list = Math.min(Number.isInteger(doc.seq.list) ? doc.seq.list : 0, lowest(doc.lists, FAVOURITES_ID - 1));
    doc.seq.person = Math.min(Number.isInteger(doc.seq.person) ? doc.seq.person : 0, lowest(doc.people, -1));
    doc.seq.visit = Math.min(Number.isInteger(doc.seq.visit) ? doc.seq.visit : 0, lowest(doc.visits, -1));
    doc.favouritesMade = doc.favouritesMade === true || doc.favourites.length > 0;
    return doc;
  };

  function read() {
    if (memo) return structuredClone(memo);
    if (!storage) return fill(emptyDoc(uuid));
    let raw = null;
    try { raw = storage?.getItem(GUEST_KEY) ?? null; } catch { /* blocked storage: start empty */ }
    if (raw === null) return fill(emptyDoc(uuid));
    try {
      const doc = JSON.parse(raw);
      if (!isObject(doc) || typeof doc.importId !== "string" || !doc.importId) throw new Error("not a guest document");
      return fill(doc);
    } catch {
      // Kept aside rather than deleted: it may be most of somebody's state, and a person can
      // still read it out of devtools. Overwrites an older corrupt copy; one is enough.
      // The bad key goes first, so the copy has the room it frees under a tight quota.
      try { storage.removeItem(GUEST_KEY); } catch { /* blocked: nothing to move */ }
      try { storage.setItem(CORRUPT_KEY, raw); } catch { /* no room even then: the copy is lost */ }
      return fill(emptyDoc(uuid));
    }
  }

  function write(doc) {
    try {
      if (!storage) throw new Error("no storage");
      storage.setItem(GUEST_KEY, JSON.stringify(doc));
      memo = null;
    } catch {
      memo = structuredClone(doc);
    }
  }

  /** Read, change, write back: the whole document, every time. */
  function change(fn) {
    const doc = read();
    // The browsing history is not worth an import of its own.
    const content = () => JSON.stringify({ ...doc, recent: null });
    const before = doc.handedOver ? content() : null;
    const result = fn(doc);
    // The server answers an id it knows with its old answer and writes nothing. What is added
    // once the store has been handed over therefore needs the next one: `<id>.2`, `<id>.3`.
    if (before !== null && content() !== before) {
      const [, first, count] = /^(.*?)(?:\.(\d+))?$/.exec(doc.importId);
      doc.importId = `${first}.${Number(count ?? 1) + 1}`;
      delete doc.handedOver;
    }
    write(doc);
    return result;
  }

  const time = () => now().getTime();
  const activeSnoozes = (doc) => doc.snoozes.filter((s) => Date.parse(s.until) > time());

  /** The roster's kids with a birth year, youngest first; `kidAgesFrom`, src/core/people.ts. */
  const kidAges = (doc) => {
    const year = now().getFullYear();
    return doc.people
      .map((p) => personOut(p, year))
      .filter((p) => p.guest === 0 && p.role === "kid" && p.age !== null)
      .map((p) => p.age)
      .sort((a, b) => a - b);
  };

  /** Household first, then guests; within each the order added (src/core/people.ts). */
  const roster = (doc) => {
    const year = now().getFullYear();
    return [...doc.people]
      .sort((a, b) => (a.guest - b.guest) || (a.sortOrder - b.sortOrder))
      .map((p) => personOut(p, year));
  };

  const listOf = (doc, id) => doc.lists.find((l) => l.id === id) ?? null;
  const owns = (doc, id) => (id === FAVOURITES_ID ? doc.favouritesMade : listOf(doc, id) !== null);

  // ── favourites and lists ─────────────────────────────────────────────────────

  /** POST /api/favourites → 200 {id}; src/api/app.ts. */
  const ensureFavourites = () => change((doc) => {
    doc.favouritesMade = true;
    return ok(200, { id: FAVOURITES_ID });
  });

  /** GET /api/collections → {collections}; ordered by kind, then name (src/core/outings.ts). */
  const listCollections = () => {
    const doc = read();
    const rows = doc.lists.map((l) => ({ id: l.id, name: l.name, slug: slugOf(l.name) || `list${l.id}`, kind: "list", count: l.items.length }));
    if (doc.favouritesMade) {
      rows.push({ id: FAVOURITES_ID, name: "Favoriten", slug: "favoriten", kind: "favourites", count: doc.favourites.length });
    }
    rows.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return ok(200, { collections: rows });
  };

  /** POST /api/collections → 201 {id} | 400 | 409; src/api/app.ts, src/core/outings.ts. */
  const createCollection = (rawName, rawKind) => change((doc) => {
    const name = String(rawName ?? "").trim();
    if (!name) return ok(400, { error: "name required" });
    const kind = rawKind === "favourites" ? "favourites" : "list";
    if (kind === "favourites" && doc.favouritesMade) {
      return ok(409, { error: "Im Haushalt gibt es schon eine Favoriten-Liste." });
    }
    const slug = slugOf(name);
    // A list named "Favoriten" IS the favourites list to the server (`favouritesCollection`,
    // src/core/outings.ts matches kind or name), so here it becomes the one list -1.
    if (slug === "favoriten" && !doc.favouritesMade) {
      doc.favouritesMade = true;
      return ok(201, { id: FAVOURITES_ID });
    }
    const taken = (doc.favouritesMade ? ["favoriten"] : []).concat(doc.lists.map((l) => slugOf(l.name)));
    if (slug && taken.includes(slug)) {
      return ok(409, { error: "Im Haushalt gibt es schon eine Liste mit diesem Namen." });
    }
    if (kind === "favourites") {
      doc.favouritesMade = true;
      return ok(201, { id: FAVOURITES_ID });
    }
    const id = doc.seq.list;
    doc.seq.list -= 1;
    doc.lists.push({ id, name, items: [] });
    return ok(201, { id });
  });

  /** PATCH /api/collections/:id → 200 {id, name} | 400 | 404 | 409; the favourites keep their name. */
  const renameCollection = (id, rawName) => change((doc) => {
    if (id === FAVOURITES_ID) return ok(400, { error: "Die Favoriten lassen sich nicht umbenennen." });
    const list = listOf(doc, id);
    if (!list) return ok(404, { error: "no such collection" });
    const name = String(rawName ?? "").trim();
    if (!name) return ok(400, { error: "name required" });
    const slug = slugOf(name);
    const taken = ["favoriten"].concat(doc.lists.filter((l) => l.id !== id).map((l) => slugOf(l.name)));
    if (slug && taken.includes(slug)) {
      return ok(409, { error: "Im Haushalt gibt es schon eine Liste mit diesem Namen." });
    }
    list.name = name;
    return ok(200, { id, name });
  });

  /** DELETE /api/collections/:id → 200 {ok:true} | 400 | 404; the favourites stay. */
  const deleteCollection = (id) => change((doc) => {
    if (id === FAVOURITES_ID) return ok(400, { error: "Die Favoriten lassen sich nicht löschen." });
    const before = doc.lists.length;
    doc.lists = doc.lists.filter((l) => l.id !== id);
    return doc.lists.length === before ? ok(404, { error: "no such collection" }) : ok(200, { ok: true });
  });

  /** POST /api/collections/:id/items → 201 {ok:true} | 404; src/api/app.ts. */
  const addToCollection = (collectionId, rawOutingId) => change((doc) => {
    if (!owns(doc, collectionId)) return ok(404, { error: "no such collection" });
    const outingId = Number(rawOutingId);
    if (!Number.isInteger(outingId)) return ok(400, { error: "outingId required" });
    const items = collectionId === FAVOURITES_ID ? doc.favourites : listOf(doc, collectionId).items;
    // Already on the list is a success, as ON CONFLICT DO NOTHING is (src/core/outings.ts).
    if (!items.includes(outingId)) items.push(outingId);
    return ok(201, { ok: true });
  });

  /** DELETE /api/collections/:id/items/:outingId → 200 {ok:true}, whatever it removed; src/api/app.ts. */
  const removeFromCollection = (collectionId, outingId) => change((doc) => {
    const n = Number(outingId);
    if (collectionId === FAVOURITES_ID) doc.favourites = doc.favourites.filter((x) => x !== n);
    else {
      const list = listOf(doc, collectionId);
      if (list) list.items = list.items.filter((x) => x !== n);
    }
    return ok(200, { ok: true });
  });

  /**
   * GET /api/collections/:id/items → {items}, in the order added. The cards are corpus data:
   * `items` is empty here and `refs` names what to look up. Another list's id answers an
   * empty list, as the server's join does (src/core/outings.ts).
   */
  const collectionItems = (collectionId) => {
    const doc = read();
    const ids = collectionId === FAVOURITES_ID
      ? (doc.favouritesMade ? doc.favourites : [])
      : (listOf(doc, collectionId)?.items ?? []);
    return { ...ok(200, { items: [] }), refs: ids.map((id) => `o${id}`) };
  };

  /** The star, in one call: ensure the list, then add or remove. */
  const favourite = (outingId) => {
    ensureFavourites();
    return addToCollection(FAVOURITES_ID, outingId);
  };
  const unfavourite = (outingId) => removeFromCollection(FAVOURITES_ID, outingId);

  // ── visits ───────────────────────────────────────────────────────────────────

  /**
   * POST /api/visits → 201 {id, duplicate:false} | 200 {id, duplicate:true} | 400;
   * src/api/app.ts, src/core/outings.ts.
   */
  const addVisit = (body = {}) => change((doc) => {
    const outingId = Number(body.outingId);
    if (!Number.isInteger(outingId)) return ok(400, { error: "outingId required" });
    const clientRef = typeof body.clientRef === "string" ? body.clientRef : null;
    if (clientRef) {
      const existing = doc.visits.find((v) => v.clientRef === clientRef);
      if (existing) return ok(200, { id: existing.id, duplicate: true });
    }
    for (const [what, text] of [["Notiz", body.note], ["Wetter", body.weather]]) {
      if (typeof text === "string" && text.length > MAX_VISIT_TEXT) {
        return ok(400, { error: `${what}: höchstens ${MAX_VISIT_TEXT} Zeichen.` });
      }
    }
    const id = doc.seq.visit;
    doc.seq.visit -= 1;
    doc.visits.push({
      id,
      // The import skips a visit whose ref the household already has (migration 0030), so
      // every guest visit carries one; the server would store NULL for a caller that sent none.
      clientRef: clientRef || uuid(),
      outingId,
      // api.js always sends the local day.
      visitedOn: typeof body.visitedOn === "string" ? body.visitedOn : now().toISOString().slice(0, 10),
      rating: body.rating === undefined || body.rating === null ? null : Number(body.rating),
      note: typeof body.note === "string" ? body.note : null,
      weather: typeof body.weather === "string" ? body.weather : null,
      kidsAges: Array.isArray(body.kidsAges) ? body.kidsAges : kidAges(doc),
    });
    return ok(201, { id, duplicate: false });
  });

  /** DELETE /api/visits/:id → 200 {ok:true} | 404. */
  const deleteVisit = (id) => change((doc) => {
    const before = doc.visits.length;
    doc.visits = doc.visits.filter((v) => v.id !== id);
    return doc.visits.length === before ? ok(404, { error: "Diesen Besuch gibt es nicht." }) : ok(200, { ok: true });
  });

  // ── snoozes ──────────────────────────────────────────────────────────────────

  /** POST /api/outings/:id/snooze → 200 {until}; src/api/app.ts, src/core/outings.ts. */
  const snooze = (outingId, rawDays, reason) => change((doc) => {
    const days = Number(rawDays ?? SNOOZE_DAYS);
    // The server lets a non-number through to an Invalid Date and a 500; a 400 says it better.
    if (!Number.isFinite(days)) return ok(400, { error: "days must be a number" });
    const until = new Date(time() + days * 86_400_000).toISOString();
    const id = Number(outingId);
    doc.snoozes = doc.snoozes.filter((s) => s.outingId !== id);
    doc.snoozes.push({ outingId: id, until, ...(typeof reason === "string" ? { reason } : {}) });
    return ok(200, { until });
  });

  /** POST /api/outings/:id/unsnooze → 200 {ok:true}; src/api/app.ts. */
  const unsnooze = (outingId) => change((doc) => {
    doc.snoozes = doc.snoozes.filter((s) => s.outingId !== Number(outingId));
    return ok(200, { ok: true });
  });

  /** POST /api/outings/unsnooze-all → 200 {cleared}, expired rows counted too (src/core/outings.ts). */
  const unsnoozeAll = () => change((doc) => {
    const cleared = doc.snoozes.length;
    doc.snoozes = [];
    return ok(200, { cleared });
  });

  // ── discards ─────────────────────────────────────────────────────────────────

  /**
   * POST /api/outings/:id/discard → 200 {groupId, keysWritten} | 400; src/api/app.ts.
   * Always the private kind (a guest is never the owner). `keysWritten` is 1: only the id key
   * is held here, where the server also derives a geohash+name key from the corpus row.
   */
  const discard = (outingId, rawReason, note) => change((doc) => {
    const reason = String(rawReason ?? "dull_for_kids");
    if (!REASONS.includes(reason)) return ok(400, { error: "unknown reason", allowed: REASONS });
    const id = Number(outingId);
    // A repeat without a note keeps the earlier one, as `coalesce(excluded.note, …)` does
    // (src/pipeline/exclusions.ts).
    const kept = typeof note === "string" ? note : doc.discards.find((d) => d.outingId === id)?.note;
    doc.discards = doc.discards.filter((d) => d.outingId !== id);
    doc.discards.push({
      outingId: id,
      reason,
      ...(typeof kept === "string" ? { note: kept } : {}),
      at: now().toISOString(),
    });
    return ok(200, { groupId: uuid(), keysWritten: 1 });
  });

  /**
   * POST /api/outings/:id/undiscard → 200 {ok, removed} | 403 not ours;
   * src/api/app.ts with `curates` false, src/pipeline/exclusions.ts.
   */
  const undiscard = (outingId) => change((doc) => {
    const id = Number(outingId);
    const own = doc.discards.find((d) => d.outingId === id);
    if (!own) {
      return ok(403, { error: "Das wurde für alle aussortiert — das lässt sich hier nicht zurückholen." });
    }
    doc.discards = doc.discards.filter((d) => d.outingId !== id);
    return ok(200, { ok: true, removed: 1 });
  });

  /**
   * GET /api/discarded → {items}, newest first; src/core/outings.ts. `slug`, `name` and
   * `municipality` are the corpus's and come back null; `refs` names what to look up.
   */
  const listDiscarded = () => {
    const rows = [...read().discards].sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    return {
      ...ok(200, {
        items: rows.map((d) => ({
          id: d.outingId,
          slug: null,
          name: null,
          municipality: null,
          reason: d.reason,
          permanent: 0,
          note: d.note ?? null,
          own: true,
          decided_at: d.at ?? null,
        })),
      }),
      refs: rows.map((d) => `o${d.outingId}`),
    };
  };

  // ── facts ────────────────────────────────────────────────────────────────────

  /** PATCH /api/outings/:id/facts → 200 {updated, cleared, rejected} | 400; src/core/facts.ts. */
  const patchFacts = (outingId, patch) => change((doc) => {
    const result = { updated: [], cleared: [], rejected: [] };
    const values = {};
    for (const [field, raw] of Object.entries(isObject(patch) ? patch : {})) {
      const kind = WRITABLE[field];
      if (!kind) {
        result.rejected.push({ field, why: "not a writable fact" });
        continue;
      }
      try {
        const value = coerceFact(kind, raw);
        values[field] = value;
        (value === null ? result.cleared : result.updated).push(field);
      } catch (err) {
        result.rejected.push({ field, why: err.message });
      }
    }
    if (result.updated.length === 0 && result.cleared.length === 0) {
      return ok(400, { error: "nothing writable in that patch", ...result });
    }
    const id = Number(outingId);
    const touched = new Set([...result.updated, ...result.cleared]);
    doc.facts = doc.facts.filter((f) => !(f.outingId === id && touched.has(f.fact)));
    // `answeredAt` decides which answer wins when the import merges (src/core/guest-types.ts, GuestFact).
    const answeredAt = now().toISOString();
    for (const fact of result.updated) doc.facts.push({ outingId: id, fact, value: values[fact], answeredAt });
    return ok(200, result);
  });

  // ── bookmarks ────────────────────────────────────────────────────────────────

  /**
   * POST /api/events/:id/bookmark → 201 {bookmarked:true, event}; src/api/app.ts.
   * Whether the event is still on is the corpus's to say: `event` is null here, and an event
   * that has passed drops out when the list is looked up.
   */
  const addBookmark = (eventId) => change((doc) => {
    const id = Number(eventId);
    if (!doc.bookmarks.includes(id)) doc.bookmarks.push(id);
    return ok(201, { bookmarked: true, event: null });
  });

  /** DELETE /api/events/:id/bookmark → 200 | 404, {bookmarked:false}; src/api/app.ts. */
  const removeBookmark = (eventId) => change((doc) => {
    const id = Number(eventId);
    const had = doc.bookmarks.includes(id);
    doc.bookmarks = doc.bookmarks.filter((b) => b !== id);
    return ok(had ? 200 : 404, { bookmarked: false });
  });

  /** GET /api/bookmarks → {ids, items}: ids ascending (src/core/bookmarks.ts); cards via `refs`. */
  const listBookmarks = () => {
    const ids = [...read().bookmarks].sort((a, b) => a - b);
    return { ...ok(200, { ids, items: [] }), refs: ids.map((id) => `e${id}`) };
  };

  // ── people ───────────────────────────────────────────────────────────────────

  const personCall = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof PersonError) return ok(err.status, { error: err.message });
      throw err;
    }
  };

  /** GET /api/people → {people}; src/api/app.ts. */
  const listPeople = () => ok(200, { people: roster(read()) });

  /** POST /api/people → 201 Person | 400; src/core/people.ts. */
  const createPerson = (input) => personCall(() => change((doc) => {
    const values = readPersonPatch(input, now());
    if (values.name === undefined) bad("name is required");
    if (values.role === undefined) bad("role is required");
    const person = {
      id: doc.seq.person,
      name: values.name,
      role: values.role,
      bornYear: values.bornYear ?? null,
      guest: values.guest ?? 0,
      likes: values.likes ?? [],
      note: values.note ?? null,
      sortOrder: doc.people.reduce((m, p) => Math.max(m, p.sortOrder ?? 0), 0) + 1,
    };
    doc.seq.person -= 1;
    doc.people.push(person);
    return ok(201, personOut(person, now().getFullYear()));
  }));

  /** PATCH /api/people/:id → 200 Person | 400 | 404 | 409; src/core/people.ts. */
  const updatePerson = (id, patch) => personCall(() => change((doc) => {
    const person = doc.people.find((p) => p.id === Number(id));
    if (!person) throw new PersonError(404, "no such person");
    const values = readPersonPatch(patch, now());
    if (Object.keys(values).length === 0) bad("nothing to update");
    const after = { ...person, ...values };
    if (isResident(person) && !isResident(after) && doc.people.filter(isResident).length === 1) {
      throw new PersonError(409, "at least one adult has to stay in the household");
    }
    Object.assign(person, values);
    return ok(200, personOut(person, now().getFullYear()));
  }));

  /** DELETE /api/people/:id → 204 (no body) | 404 | 409; src/core/people.ts, src/api/app.ts. */
  const deletePerson = (id) => personCall(() => change((doc) => {
    const person = doc.people.find((p) => p.id === Number(id));
    if (!person) throw new PersonError(404, "no such person");
    if (doc.people.length === 1) throw new PersonError(409, "the household cannot be empty");
    if (isResident(person) && doc.people.filter(isResident).length === 1) {
      throw new PersonError(409, "at least one adult has to stay in the household");
    }
    doc.people = doc.people.filter((p) => p !== person);
    return ok(204, null);
  }));

  /**
   * The `family` block of GET /api/meta, from this roster (src/api/app.ts). The server
   * answers an anonymous caller with an empty roster; api.js lays this over it.
   */
  const metaFamily = () => {
    const doc = read();
    const people = roster(doc);
    return {
      kids: people.filter((p) => p.guest === 0 && p.role === "kid").map((p) => ({ name: p.name, age: p.age })),
      ages: kidAges(doc),
      people,
    };
  };

  // ── recently viewed ──────────────────────────────────────────────────────────

  /** POST /api/interactions → 204 | 400; only `opened` is kept, the only kind "Zuletzt" reads. */
  const recordInteraction = (body) => {
    const parsed = parseRefs(body);
    if (typeof parsed === "string") return ok(400, { error: parsed });
    if (parsed.kind === "opened" && parsed.refs.length) {
      change((doc) => {
        const at = now().toISOString();
        const fresh = new Set(parsed.refs);
        doc.recent = [...[...fresh].map((ref) => ({ ref, at })), ...doc.recent.filter((r) => !fresh.has(r.ref))]
          .slice(0, RECENT_KEEP);
      });
    }
    return ok(204, null);
  };

  /**
   * GET /api/interactions/recent → {items}; newest first, cards via `refs` (`at` per ref in
   * `recent`). Up to 60 refs, like the server's lookup; the caller drops the missing cards
   * and keeps the first 20, as src/api/app.ts does (RECENT_LIMIT).
   */
  const recentlyViewed = () => {
    const recent = read().recent;
    return { ...ok(200, { items: [] }), refs: recent.map((r) => r.ref), recent: recent.map((r) => ({ ...r })) };
  };

  // ── reads over the corpus ────────────────────────────────────────────────────

  /**
   * Lays the guest's household fields over corpus cards, the way the server's BASE_SELECT
   * fills them for a member (src/core/outings.ts): visits, last_visit, avg_rating,
   * the live snooze, the guest's own answers over the cost fields, `field_layers` marking
   * those answers `human`, and assist's `favourite` flag (src/api/assist.ts). A detail
   * (one with `facts` or `visitLog`) gets those overlaid too, as `getOuting` does
   * (src/core/outings.ts).
   *
   * The server's values for an anonymous caller are those of nobody's household, so these
   * replace them rather than add to them. Returns new objects; the input is not touched.
   */
  const overlay = (outings) => {
    const doc = read();
    const visits = new Map();
    for (const v of doc.visits) visits.set(v.outingId, [...(visits.get(v.outingId) ?? []), v]);
    const snoozed = new Map(activeSnoozes(doc).map((s) => [s.outingId, s.until]));
    const facts = new Map();
    for (const f of doc.facts) facts.set(f.outingId, { ...(facts.get(f.outingId) ?? {}), [f.fact]: f.value });
    const favs = new Set(doc.favouritesMade ? doc.favourites : []);

    const one = (o) => {
      if (!isObject(o)) return o;
      const mine = visits.get(o.id) ?? [];
      const rated = mine.filter((v) => v.rating !== null && v.rating !== undefined);
      const answers = facts.get(o.id) ?? {};
      const out = {
        ...o,
        visits: mine.length,
        last_visit: mine.reduce((m, v) => (m === null || v.visitedOn > m ? v.visitedOn : m), null),
        avg_rating: rated.length ? Math.round((rated.reduce((s, v) => s + v.rating, 0) / rated.length) * 10) / 10 : null,
        snoozed_until: snoozed.get(o.id) ?? null,
        snoozed_by: null,
        snoozed_via: null,
        snoozed_via_name: null,
        favourite: favs.has(o.id),
      };
      for (const field of ["cost_adult_cents", "cost_child_cents", "cost_note"]) {
        if (field in answers) out[field] = answers[field];
      }
      // The server judged the price without the guest's own answer.
      out.admission = answeredAdmission(answers) ?? o.admission;
      if (Object.keys(answers).length) {
        const layers = isObject(o.field_layers) ? { ...o.field_layers } : {};
        for (const field of Object.keys(answers)) layers[field] = "human";
        out.field_layers = layers;
      }
      if ("facts" in o && Object.keys(answers).length) {
        out.facts = { ...(isObject(o.facts) ? o.facts : { outing_id: o.id }), ...answers };
      }
      if ("visitLog" in o) {
        out.visitLog = [...mine]
          .sort((a, b) => (b.visitedOn.localeCompare(a.visitedOn)) || (a.id - b.id))
          .map((v) => ({
            id: v.id,
            visited_on: v.visitedOn,
            rating: v.rating,
            note: v.note,
            weather: v.weather,
            // A JSON string, as the column comes out of SQLite.
            kids_ages: JSON.stringify(v.kidsAges ?? []),
            via: null,
            recordedBy: null,
            viaName: null,
          }));
      }
      return out;
    };
    return Array.isArray(outings) ? outings.map(one) : one(outings);
  };

  /**
   * The ids for listOutings' `exclude=`: live snoozes and every discard, ascending. With
   * `includeSnoozed` the discards only, as the server keeps snoozed places in that answer
   * (src/core/outings.ts) and never a discarded one.
   */
  const excludedIds = ({ includeSnoozed = false, unvisitedOnly = false } = {}) => {
    const doc = read();
    const snoozed = includeSnoozed ? [] : activeSnoozes(doc).map((s) => s.outingId);
    // "Nur Neues": the server cannot see a guest's visits, so the visited ones are left out here.
    const visited = unvisitedOnly ? doc.visits.map((v) => v.outingId) : [];
    return [...new Set([...snoozed, ...visited, ...doc.discards.map((d) => d.outingId)])]
      .sort((a, b) => a - b);
  };

  /** The places laid aside right now, newest first. The server has no route of its own for them. */
  const snoozedIds = () => activeSnoozes(read()).map((s) => s.outingId).reverse();
  const hasVisits = () => read().visits.length > 0;

  // ── import, emptiness, reset ─────────────────────────────────────────────────

  /**
   * The body for POST /api/guest/import (`GuestImportPayload` v1, src/core/guest-types.ts on the
   * import branch): the guest document plus `version: 1`, without this
   * store's own counters and ids. Expired snoozes are left out (the import drops them anyway).
   * Each array is capped at IMPORT_CAP, keeping the newest rows; `overCap` says how many rows
   * of which array (and `listItems`, places inside lists) did not fit, so the caller can tell the person rather than lose them quietly.
   */
  const exportForImport = () => {
    const doc = read();
    const overCap = {};
    const arrays = {
      favourites: doc.favouritesMade ? [...doc.favourites] : [],
      lists: doc.lists.map((l) => {
        // The cap holds for the places inside one list too (GUEST_IMPORT_MAX_ROWS).
        if (l.items.length > IMPORT_CAP) overCap.listItems = (overCap.listItems ?? 0) + l.items.length - IMPORT_CAP;
        return { id: l.id, name: l.name, items: l.items.slice(-IMPORT_CAP) };
      }),
      visits: doc.visits.map((v) => ({
        clientRef: v.clientRef,
        outingId: v.outingId,
        visitedOn: v.visitedOn,
        rating: v.rating,
        note: v.note,
        weather: v.weather,
        kidsAges: v.kidsAges,
      })),
      snoozes: activeSnoozes(doc).map((s) => ({ outingId: s.outingId, until: s.until })),
      discards: doc.discards.map((d) => ({
        outingId: d.outingId,
        reason: d.reason,
        // A longer note would have the import refuse the whole entry.
        ...(typeof d.note === "string" ? { note: d.note.slice(0, IMPORT_NOTE_MAX) } : {}),
      })),
      people: [...doc.people]
        .sort((a, b) => (a.guest - b.guest) || (a.sortOrder - b.sortOrder))
        .map((p) => ({ name: p.name, role: p.role, bornYear: p.bornYear, guest: p.guest, likes: [...p.likes], note: p.note })),
      facts: doc.facts.map((f) => ({
        outingId: f.outingId, fact: f.fact, value: f.value, ...(typeof f.answeredAt === "string" ? { answeredAt: f.answeredAt } : {}),
      })),
      bookmarks: [...doc.bookmarks],
      // GuestRecent: exactly one of `outingId` / `eventId`.
      recent: doc.recent.map((r) => ({ [r.ref[0] === "o" ? "outingId" : "eventId"]: Number(r.ref.slice(1)), at: r.at })),
    };
    const payload = { version: 1, importId: doc.importId };
    for (const key of ARRAYS) {
      const rows = arrays[key];
      if (rows.length > IMPORT_CAP) {
        overCap[key] = rows.length - IMPORT_CAP;
        // `recent` is newest first; every other array is appended, so newest last.
        payload[key] = key === "recent" ? rows.slice(0, IMPORT_CAP) : rows.slice(-IMPORT_CAP);
      } else {
        payload[key] = rows;
      }
    }
    if (!isEmpty() && !doc.handedOver) write({ ...doc, handedOver: true });
    return { payload, overCap };
  };

  /**
   * Whether there is anything worth offering to carry into an account. Browsing history and
   * snoozes that have run out are not: a sheet asking to keep them would be noise.
   */
  const isEmpty = () => {
    const doc = read();
    return !doc.favourites.length && !doc.lists.length && !doc.visits.length && !activeSnoozes(doc).length
      && !doc.discards.length && !doc.people.length && !doc.facts.length && !doc.bookmarks.length;
  };

  /**
   * Forget the guest state (after an import, or on request). The corrupt copy, if any, stays.
   * With `importId` only the store that went out under it: one that was added to meanwhile, in
   * another tab, has the next id (`change`) and comes again whole.
   */
  const clear = (importId = null) => {
    if (importId !== null && read().importId !== importId) return;
    memo = null;
    try { storage?.removeItem(GUEST_KEY); } catch { /* blocked storage held nothing */ }
  };

  // ── routing ──────────────────────────────────────────────────────────────────

  /**
   * One personal call by method and path, as api.js `request()` would send it. Returns the
   * route's `{status, body}` (plus `refs` where cards need looking up), or null for a path
   * that is not personal and goes to the network as usual. List and person ids may be
   * negative here, the way this store hands them out.
   */
  function route(method, path, body) {
    const [p] = String(path).split("?");
    const m = (re) => re.exec(p);
    let r;
    if (method === "GET") {
      if (p === "/api/people") return listPeople();
      if (p === "/api/collections") return listCollections();
      if ((r = m(/^\/api\/collections\/(-?\d+)\/items$/))) return collectionItems(Number(r[1]));
      if (p === "/api/discarded") return listDiscarded();
      if (p === "/api/bookmarks") return listBookmarks();
      if (p === "/api/interactions/recent") return recentlyViewed();
      return null;
    }
    if (method === "POST") {
      const b = isObject(body) ? body : {};
      if (p === "/api/visits") return addVisit(b);
      if (p === "/api/interactions") return recordInteraction(body);
      if (p === "/api/outings/unsnooze-all") return unsnoozeAll();
      if ((r = m(/^\/api\/outings\/(\d+)\/snooze$/))) return snooze(Number(r[1]), b.days, b.reason);
      if ((r = m(/^\/api\/outings\/(\d+)\/unsnooze$/))) return unsnooze(Number(r[1]));
      if ((r = m(/^\/api\/outings\/(\d+)\/discard$/))) return discard(Number(r[1]), b.reason, b.note);
      if ((r = m(/^\/api\/outings\/(\d+)\/undiscard$/))) return undiscard(Number(r[1]));
      if (p === "/api/people") return createPerson(body);
      if ((r = m(/^\/api\/events\/(\d+)\/bookmark$/))) return addBookmark(Number(r[1]));
      if (p === "/api/favourites") return ensureFavourites();
      if (p === "/api/collections") return createCollection(b.name, b.kind);
      if ((r = m(/^\/api\/collections\/(-?\d+)\/items$/))) return addToCollection(Number(r[1]), b.outingId);
      return null;
    }
    if (method === "PATCH") {
      if ((r = m(/^\/api\/people\/(-?\d+)$/))) return updatePerson(Number(r[1]), body);
      if ((r = m(/^\/api\/collections\/(-?\d+)$/))) return renameCollection(Number(r[1]), body?.name);
      if ((r = m(/^\/api\/outings\/(\d+)\/facts$/))) return patchFacts(Number(r[1]), body);
      return null;
    }
    if (method === "DELETE") {
      if ((r = m(/^\/api\/events\/(\d+)\/bookmark$/))) return removeBookmark(Number(r[1]));
      if ((r = m(/^\/api\/people\/(-?\d+)$/))) return deletePerson(Number(r[1]));
      if ((r = m(/^\/api\/visits\/(-?\d+)$/))) return deleteVisit(Number(r[1]));
      if ((r = m(/^\/api\/collections\/(-?\d+)$/))) return deleteCollection(Number(r[1]));
      if ((r = m(/^\/api\/collections\/(-?\d+)\/items\/(\d+)$/))) return removeFromCollection(Number(r[1]), Number(r[2]));
      return null;
    }
    return null;
  }

  /** Whether the browser refused the last write: the guest's entries live until the page closes. */
  const isUnsaved = () => memo !== null;

  return {
    read, isUnsaved,
    ensureFavourites, listCollections, createCollection, renameCollection, deleteCollection,
    addToCollection, removeFromCollection, collectionItems, favourite, unfavourite,
    addVisit, deleteVisit,
    snooze, unsnooze, unsnoozeAll,
    discard, undiscard, listDiscarded,
    patchFacts,
    addBookmark, removeBookmark, listBookmarks,
    listPeople, createPerson, updatePerson, deletePerson, metaFamily,
    recordInteraction, recentlyViewed,
    overlay, excludedIds, snoozedIds, hasVisits, exportForImport, isEmpty, clear, route,
  };
}

// ── the browser's store ───────────────────────────────────────────────────────────

let browserStore = null;

/** The store over this browser's localStorage, made on first use. */
export const guestStore = () => (browserStore ??= createGuestStore());

export const guestRoute = (method, path, body) => guestStore().route(method, path, body);
export const guestOverlay = (outings) => guestStore().overlay(outings);
export const excludedIds = (options) => guestStore().excludedIds(options);
export const snoozedIds = () => guestStore().snoozedIds();
export const hasVisits = () => guestStore().hasVisits();
export const metaFamily = () => guestStore().metaFamily();
export const exportForImport = () => guestStore().exportForImport();
export const isEmpty = () => guestStore().isEmpty();
export const clear = (importId) => guestStore().clear(importId);
export const isUnsaved = () => guestStore().isUnsaved();
