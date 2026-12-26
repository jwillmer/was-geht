/**
 * Shared state: what the family chose, what we have fetched, and the few things only this
 * device knows.
 *
 * The rule for the last category: anything the server can hold, the server holds — two
 * phones must agree. localStorage is used for the day's settings, for a cached copy of the
 * corpus so the app opens without a signal, and for the one thing the API cannot express yet
 * (which questions were waved away).
 */

import * as api from "./api.js";
import { deviceOffers } from "./device.js";
import { household, learnPeople, todayKey, WISHES } from "./format.js";
import { droppedLine, householdChanged } from "./household.js";

const load = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};

const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode, or the quota is gone. Losing a preference is survivable; crashing is not.
  }
};

// ── the day ───────────────────────────────────────────────────────────────────────

const SETUP_KEY = "wg.setup.v1";

export const DEFAULT_SETUP = {
  hours: "Halber Tag",
  wishes: ["entdecken"],
  ring: 40,
  novelty: "neu",
  cool: false,
  /** One of the ids in `BUDGETS` (format.js). Applied on this side; the API has no cap. */
  budget: "egal",
  // The roster ids the server hands out. Empty until somebody is chosen: `adoptPresent()`
  // selects the whole household while `presentChosen` is false. A phone used before there was
  // a `/api/people` still has hand-written strings here, which `adoptPresent()` maps by name.
  present: [],
  /** True once a person picked who is coming; until then an empty `present` means everyone. */
  presentChosen: false,
  started: false,
};

const storedSetup = load(SETUP_KEY, {});
export const setup = {
  ...DEFAULT_SETUP,
  ...storedSetup,
  // A setup stored before `presentChosen` existed: an empty `present` there was a choice.
  presentChosen: storedSetup?.presentChosen ?? Array.isArray(storedSetup?.present),
};

export function setSetup(patch) {
  // A `present` from a screen is somebody's choice; `adoptPresent` passes its own flag along.
  Object.assign(setup, "present" in patch && !("presentChosen" in patch) ? { ...patch, presentChosen: true } : patch);
  save(SETUP_KEY, setup);
}

export function resetSetup() {
  Object.assign(setup, DEFAULT_SETUP);
  save(SETUP_KEY, setup);
  // Through the same rule a fresh install takes — otherwise "Alles zurücksetzen" selects nobody.
  adoptPresent();
}

/**
 * The setup turned into an API filter.
 *
 * "Zwei Stunden" caps the drive rather than the visit: nothing in the corpus states how
 * long a place takes, but an afternoon of two hours cannot start with a 45-minute drive,
 * and that much is derivable from a number we do have.
 */
export function stackFilter() {
  const cap = setup.hours === "Zwei Stunden" ? Math.min(setup.ring, 20) : setup.ring;
  const tags = [];
  for (const id of setup.wishes) {
    const wish = WISHES.find((w) => w.id === id);
    if (wish) tags.push(...wish.tags);
  }
  return {
    maxDriveMinutes: cap,
    payoff: tags.length ? [...new Set(tags)] : undefined,
    unvisitedOnly: setup.novelty === "neu",
    visitedOnly: setup.novelty === "bekannt",
    // "Kühle Orte" for a heatwave day: cave, water, or real shade. The server decides what
    // qualifies, because it is the only side that can see the shade fact and the tags at once.
    cool: setup.cool || undefined,
    limit: 120,
  };
}

// ── who is looking ────────────────────────────────────────────────────────────────

const VIEWER_KEY = "wg.viewer.v1";

/**
 * The viewer `/auth/me` names: a signed-in person, or a paired device (a wall tablet) acting
 * as its person. Mirrored so a tablet that boots without a signal still draws itself as a
 * tablet rather than offering the settings it would be refused.
 */
let viewer = load(VIEWER_KEY, null);

const GUEST_SESSION_KEY = "wg.guestsession.v1";

/**
 * Whether the last `/auth/me` said the server is public and nobody is signed in: a guest,
 * whose personal state lives in this browser (guest.js). Mirrored like the viewer, so a guest
 * who opens the app without a signal still writes into their own store rather than the outbox.
 */
let guestMirror = load(GUEST_SESSION_KEY, false) === true;
api.setGuestSession(guestMirror);

/** Asks the server once, at boot. Never rejects: offline, the mirror stands. */
export async function loadViewer() {
  try {
    const me = await api.getMe();
    const wasSignedIn = viewer !== null;
    const wasPerson = viewer?.kind === "user";
    viewer = me?.viewer
      ? { kind: me.viewer.kind === "device" ? "device" : "user", deviceName: me.viewer.deviceName ?? null }
      : null;
    save(VIEWER_KEY, viewer);
    const guest = me?.public === true && !me?.viewer;
    // Said once, by the first `/auth/me` after a session ran out. Stored, not held: the switch
    // to guest that follows reloads the page, and the line belongs on the page after it.
    if (me?.expired === true) save(EXPIRED_KEY, true);
    const current = me?.householdId ?? me?.viewer?.householdId ?? null;
    // Written but not sent yet, and still this household's: a person whose session ended without
    // "Abmelden", or the sign-in after it. Not read off `expired`: the server says that once per
    // browser, and another tab may have heard it. A tablet that was removed has no sign-in to
    // come, so its entries go with the rest, and so do those nobody can assign to a household.
    const keepWrites = guest
      ? wasPerson && householdMirror.id !== null
      : current !== null && String(householdMirror.id) === String(current);
    if (followIdentity(wasSignedIn, guest, keepWrites)) return viewer;
    if (followHousehold(current)) return viewer;
    // Asked of `/auth/me` rather than `/api/household`, which a paired device is refused.
    if (typeof me?.householdMembers === "number") rememberMembers(me.householdMembers);
    return viewer;
  } catch {
    // Unreachable: keep what the last answer said.
  }
  return viewer;
}

const EXPIRED_KEY = "wg.session.expired.v1";

/**
 * Whether `/auth/me` said the last session ran out; true once, then cleared. Asked on every
 * boot, so a flag that was not shown (another line had the toast) cannot surface later, under
 * a new sign-in. Not cleared on a boot that is about to reload: the line is for the next page.
 */
export function takeSessionExpired() {
  if (reloading) return false;
  const was = load(EXPIRED_KEY, false) === true;
  if (was) {
    try { localStorage.removeItem(EXPIRED_KEY); } catch { /* blocked storage: said again next boot */ }
  }
  return was && viewer?.kind !== "user";
}

/** Whether `loadViewer` has asked for a reload: whatever this boot would still show is wasted. */
export const isReloading = () => reloading;

export const isDevice = () => viewer?.kind === "device";
api.setDeviceSession(isDevice);
export const deviceName = () => (isDevice() ? viewer.deviceName || "Tablet" : null);

// ── the shared household ──────────────────────────────────────────────────────────

const HOUSEHOLD_KEY = "wg.household.v1";

/**
 * Everything this phone mirrors of the household's data. After a join, a leave or a removal
 * these copies belong to the household the account is no longer in, and showing them would
 * put the old family's lists and visits in front of the new one. The day's setup and the
 * notification switches stay: they are this phone's, not the household's. The outbox goes too
 * (`followHousehold`): a visit parked for the old household must not land in the new one.
 */
// `wg.discarded.v1` is no longer written; phones that still have it get it cleared here.
const HOUSEHOLD_MIRRORS = [
  "wg.corpus.v1", "wg.people.v1", "wg.collections.v1", "wg.skipped.v1", "wg.marked.v1",
  "wg.discarded.v1", "wg.events.seen.v1", "wg.notifs.seen.v1", "wg.notifs.gone.v1",
];

let householdMirror = load(HOUSEHOLD_KEY, { id: null, members: 1 });

/** How many parked writes the last household change threw away, until the line is shown. */
const DROPPED_KEY = "wg.household.dropped.v1";

/** Set once `followHousehold` has asked for the reload: the line waits for the next page. */
let reloading = false;

/**
 * Remembers the household `/auth/me` names; when it is a different one, wipes the mirror and
 * reloads, so every module starts again from the server. Returns true when it reloads.
 */
function followHousehold(current) {
  if (current === null || current === undefined) return false;
  if (householdChanged(householdMirror.id, current)) {
    for (const key of HOUSEHOLD_MIRRORS) {
      try { localStorage.removeItem(key); } catch { /* blocked storage: nothing was mirrored */ }
    }
    const dropped = api.dropOutbox();
    if (dropped > 0) save(DROPPED_KEY, dropped);
    save(HOUSEHOLD_KEY, { id: current, members: 1 });
    reloading = true;
    location.reload();
    return true;
  }
  if (String(householdMirror.id) !== String(current)) {
    householdMirror = { ...householdMirror, id: current };
    save(HOUSEHOLD_KEY, householdMirror);
  }
  return false;
}

/**
 * Drops this phone's copies of the account's data, and its parked writes (counted for the
 * line `takeDroppedLine` shows, as a household change does). The household it remembers goes
 * too, so the next account's first answer is not taken for a household change.
 *
 * `keepWrites` leaves both: a session that ran out must not cost the family what they typed in
 * the car park. The entries wait for the next sign-in, which sends them if it is the same
 * household and throws them away (counted) if it is not.
 */
function wipeAccountMirrors({ keepWrites = false } = {}) {
  for (const key of HOUSEHOLD_MIRRORS) {
    try { localStorage.removeItem(key); } catch { /* blocked storage: nothing was mirrored */ }
  }
  if (keepWrites) return;
  const dropped = api.dropOutbox();
  if (dropped > 0) save(DROPPED_KEY, dropped);
  householdMirror = { id: null, members: 1 };
  save(HOUSEHOLD_KEY, householdMirror);
}

/**
 * Called just before signing out (the Abmelden form's submit). A shared browser must not turn
 * the last account's lists, visits and bells into the next guest's: the mirrors and the outbox
 * go. The guest store is left alone; it was never the account's.
 */
export function forgetAccount() {
  wipeAccountMirrors();
  save(VIEWER_KEY, null);
}

/**
 * Follows a change between guest and account; returns true when it reloads.
 *
 * Signed out (here, elsewhere, or the session ran out), or a paired device removed: the mirrors still hold the account's
 * data and boot has already read them into memory, so they and the outbox go and the page
 * starts again. Signed in from a guest session: the mirrors hold the guest's copies, which
 * are not the account's, so the same. A first visit as a guest has nothing to wipe; what boot
 * already fetched went to the server as nobody, so it is asked again, now of the guest store.
 */
function followIdentity(wasSignedIn, guest, keepWrites) {
  const changed = guest !== guestMirror;
  guestMirror = guest;
  save(GUEST_SESSION_KEY, guest);
  api.setGuestSession(guest);
  if (!changed) return false;
  if (wasSignedIn || !guest) {
    wipeAccountMirrors({ keepWrites });
    reloading = true;
    location.reload();
    return true;
  }
  cache.meta = null;
  invalidatePeople();
  invalidateCorpus();
  people();
  return false;
}

/** The line to show once after a reload that threw parked writes away, else null. Clears it. */
export function takeDroppedLine() {
  if (reloading) return null;
  const line = droppedLine(load(DROPPED_KEY, 0));
  if (line) {
    try { localStorage.removeItem(DROPPED_KEY); } catch { /* blocked storage: shown again next boot */ }
  }
  return line;
}

/** Asks `/auth/me` again; called after a join, a leave or a removal. */
export const checkHousehold = () => loadViewer();

/**
 * How many people share the household. The "von Anna" marks appear only above one.
 *
 * Told by `/auth/me` for a person and a paired device alike (the settings refresh it from
 * `/api/household` too); offline, the last count this browser saw.
 */
export const householdMembers = () => householdMirror.members || 1;

export function rememberMembers(count) {
  if (!(count >= 1) || count === householdMirror.members) return;
  householdMirror = { ...householdMirror, members: count };
  save(HOUSEHOLD_KEY, householdMirror);
  membersChanged = true;
}

/**
 * Set when the member count moved since the pages were drawn: somebody joined, left or was
 * removed, and what is on screen lacks their entries or marks. Taken (and cleared) by the one
 * place that redraws, app.js, when the window comes back into view.
 */
let membersChanged = false;

export function takeMembersChanged() {
  const was = membersChanged;
  membersChanged = false;
  return was;
}

/**
 * Whether this session is offered a control. A person is offered everything; a device only
 * what `device.js` lists as kept, which a test holds to the server's allow-list.
 */
export const deviceMayUi = (control) => !isDevice() || deviceOffers(control);

// ── caches ────────────────────────────────────────────────────────────────────────

const CORPUS_KEY = "wg.corpus.v1";

export const cache = {
  meta: null,
  /** The household roster, as the server states it. */
  people: null,
  /** Every outing, fetched once for the map and the discovery record. */
  corpus: null,
  corpusAt: 0,
  /** True when the in-memory copy came from the localStorage mirror, not the server. */
  /** The server could not be asked: a stored copy. */
  corpusStale: false,
  /** Something changed here that only the server can work out in full. */
  corpusDirty: false,
  /** True when even paging could not fetch every matching outing. */
  corpusTruncated: false,
  details: new Map(),
  collections: null,
};

export async function meta() {
  if (!cache.meta) cache.meta = await api.getMeta();
  return cache.meta;
}

// ── the household ─────────────────────────────────────────────────────────────────

const PEOPLE_KEY = "wg.people.v1";

/**
 * The roster, cached the way meta and the corpus are: fetched once, mirrored to
 * localStorage, and served from the mirror when the server cannot be reached — the setup
 * screen has to say who is coming even on the Alb with no bars.
 *
 * When there is no mirror either — a phone opening the app for the first time offline —
 * nothing is learned: `cache.people` stays null, which is how a screen tells "could not be
 * read" from a household with nobody in it.
 *
 * Asked for once per session, like `meta()`: the setup screen, the detail page and boot all
 * want it, and without the shared promise below they would each fire their own request.
 * `invalidatePeople()` is how a fresh answer is asked for, and coming back online does it.
 */
let loadingPeople = null;
let peopleLoaded = false;
// Bumped whenever a pending answer stops being wanted. The abandoned request is still out
// there and will still land, and what it would land on top of is the newer one.
let peopleGen = 0;

export function people({ force = false } = {}) {
  if (force) dropPending();
  if (peopleLoaded) return Promise.resolve(cache.people || []);
  if (!loadingPeople) {
    const gen = peopleGen;
    loadingPeople = loadPeople(gen).finally(() => { if (gen === peopleGen) loadingPeople = null; });
  }
  return loadingPeople;
}

async function loadPeople(gen) {
  let list = null;
  try {
    list = await api.listPeople();
    // A guest's roster already lives in this browser (guest.js); the mirror is the account's.
    if (!api.guestSession()) save(PEOPLE_KEY, list);
  } catch {
    list = api.guestSession() ? null : load(PEOPLE_KEY, null);
  }

  // Somebody gave up on this request while it was in the air — a phone coming back online
  // abandons the one left hanging from the offline minute. Its answer is the older of the
  // two and must not overwrite the newer one.
  if (gen !== peopleGen) return cache.people || [];

  // Not even a stored copy. Nothing was learned, so nobody's choice of who is coming is touched
  // and the next screen asks again.
  if (list === null) return [];

  cache.people = list;
  peopleLoaded = true;
  learnPeople(cache.people);
  adoptPresent();
  return cache.people || [];
}

/**
 * Brings `setup.present` onto the roster the app is actually holding.
 *
 * It used to hold hand-written strings ("erwachsene", a child's first name); people now come from the
 * server with numeric ids, and any phone that has been used before still has the old array
 * in localStorage. Old ids are matched by lowercased name, which is what they were derived
 * from in the first place, and anything that cannot be matched is dropped.
 *
 * If that leaves nobody at all — a roster with entirely different names — everyone is
 * selected rather than no one. Selecting nobody looks like a perfectly working screen while
 * silently filtering the deck for an empty group; selecting everybody is obvious at a
 * glance and one tap away from right.
 */
function adoptPresent() {
  const roster = household();
  const known = new Set(roster.map((p) => p.id));
  const byName = new Map(roster.map((p) => [String(p.name).toLowerCase(), p.id]));
  const stored = Array.isArray(setup.present) ? setup.present : [];

  const resolved = [];
  for (const entry of stored) {
    const id = known.has(entry) ? entry : byName.get(String(entry).toLowerCase());
    if (id !== undefined && !resolved.includes(id)) resolved.push(id);
  }

  // An empty list somebody chose is a choice, not something to undo; an emptied one is a
  // migration that found nothing, and an untouched one is a fresh install or a reset. Those
  // two get everyone.
  const next = resolved.length || (!stored.length && setup.presentChosen)
    ? resolved
    : roster.filter((p) => !p.guest).map((p) => p.id);

  if (next.length !== stored.length || next.some((id, i) => id !== stored[i])) {
    setSetup({ present: next, presentChosen: setup.presentChosen });
  }
}

/** Forget both the answer we hold and the one we are waiting for. */
function dropPending() {
  peopleLoaded = false;
  loadingPeople = null;
  peopleGen += 1;
}

/** Drop the cached roster so the next `people()` asks the server again. */
export function invalidatePeople() {
  cache.people = null;
  dropPending();
}

// ── the corpus ────────────────────────────────────────────────────────────────────

const CORPUS_MAX = 6000;

/** The one load under way: the map and the record may both ask before it is back. */
let loadingCorpus = null;
// Bumped by `invalidateCorpus`, so a load that was already out when the household changed
// cannot put the old one's places back.
let corpusGen = 0;

/**
 * The whole corpus, fetched once per session and mirrored to localStorage.
 *
 * Having it in hand is what lets the map, the search and the discovery record work from one
 * dataset — including on the Alb with no bars, where the mirrored copy is served with its
 * age shown. A copy like that is only ever a stand-in: the next caller asks the server again,
 * and gets the copy if the answer takes long.
 *
 * It is fetched page by page because the server caps a page. A record that counts "0 von 1000"
 * when there are twelve hundred places would be inventing its own denominator, which is the one
 * thing this app does not do. `truncated` covers the case where even the paging gives up.
 */
export function corpus({ force = false } = {}) {
  if (!force && cache.corpus && !cache.corpusStale && !cache.corpusDirty) return Promise.resolve(corpusInHand());
  if (!loadingCorpus) {
    const load = loadCorpus(corpusGen).finally(() => { if (loadingCorpus === load) loadingCorpus = null; });
    loadingCorpus = load;
  }
  return force || !cache.corpus ? loadingCorpus : soonOrInHand(loadingCorpus);
}

/** How long a copy in hand waits for a newer one before it is shown. */
const CORPUS_PATIENCE = 800;
let corpusArrived = () => {};

/** `fn()` when the server's answer came after a copy had already been shown in its place. */
export const onCorpusArrived = (fn) => { corpusArrived = fn; };

/** A connection that hangs must not hide places this phone has in memory. */
function soonOrInHand(load) {
  return new Promise((resolve, reject) => {
    let shown = false;
    const timer = setTimeout(() => { shown = true; resolve(corpusInHand()); }, CORPUS_PATIENCE);
    load.then((loaded) => {
      clearTimeout(timer);
      if (!shown) resolve(loaded);
      else if (!loaded.stale) corpusArrived();
    }, reject);
  });
}

const corpusInHand = () => (
  { items: cache.corpus, stale: cache.corpusStale, at: cache.corpusAt, truncated: cache.corpusTruncated });

async function loadCorpus(gen) {
  try {
    // `includeSnoozed`, deliberately. Everything the corpus feeds — the map, the discovery
    // record, the collections — answers "what is out there", not "what shall we do today".
    // A place waved away last Saturday is still a place that exists and is still discovered;
    // hiding it made the map quietly forget it, so the same spot got tapped again a fortnight
    // later. The deck is the surface that must not show it, and the deck does not come from
    // here — it asks the API with its own filter, which excludes snoozes by default.
    const changedBefore = changes.length;
    const { items, total } = await api.listAllOutings(
      { maxDriveMinutes: 60, includeLookAtOnly: true, includeSnoozed: true }, CORPUS_MAX);
    if (gen !== corpusGen) return corpus();

    // What the server knew when it was asked needs no help from here. What it has not been sent
    // yet, or was told while the pages were on their way, still does.
    cache.corpusDirty = changes.slice(changedBefore).some(needsServer);
    changes = changes.filter((c, i) => i >= changedBefore || (c.queued && api.pendingWrites() > 0));
    cache.corpus = withChanges(items);
    cache.corpusAt = Date.now();
    cache.corpusStale = false;
    cache.corpusTruncated = items.length < total;
    save(CORPUS_KEY, { at: cache.corpusAt, items: cache.corpus, truncated: cache.corpusTruncated });
  } catch (err) {
    if (gen !== corpusGen) return corpus();
    if (!cache.corpus) {
      const mirrored = load(CORPUS_KEY, null);
      if (!mirrored?.items?.length) throw err;
      cache.corpus = withChanges(mirrored.items);
      cache.corpusAt = mirrored.at;
      cache.corpusTruncated = Boolean(mirrored.truncated);
    }
    cache.corpusStale = true;
  }
  return corpusInHand();
}

// ── a place that changed ──────────────────────────────────────────────────────────

/** What happened to places since the last corpus load: `{id, kind, until, queued}`. */
let changes = [];

const placeListeners = new Set();

/** `fn(id, change)` after every write about a place; `id` null when all laid-aside ones came back. */
export const onPlaceChanged = (fn) => { placeListeners.add(fn); };

/**
 * Every write about a place ends here, so no surface goes on showing what it was before.
 *
 *   hidden    gone for good                  back      laid aside or hidden, and fetched back
 *   snoozed   laid aside, until `until`      facts     a question answered or taken back
 *   visited   "Wir waren da"                 favourite starred or not
 *
 * The detail copy goes, the copy of the corpus is brought up to date in place (with no signal
 * it is the only one there is), and the stack hears of it through `onPlaceChanged`. `queued`
 * says the server has not been told yet, so its next answer must not undo the change here.
 */
export function placeChanged(id, change) {
  for (const [key, held] of cache.details) if (id === null || held.id === id) cache.details.delete(key);
  if (change.kind !== "favourite") {
    const entry = { ...change, id };
    changes.push(entry);
    if (cache.corpus) cache.corpus = applyChange(cache.corpus, entry);
    if (needsServer(change)) cache.corpusDirty = true;
  }
  for (const fn of placeListeners) fn(id, change);
}

/** Known here only in part: the new average, the place that came back, what an answer changes. */
const needsServer = ({ kind }) => kind !== "snoozed" && kind !== "hidden";

const withChanges = (items) => changes.reduce(applyChange, items);

function applyChange(items, { id, kind, until }) {
  if (kind === "hidden") return items.filter((o) => o.id !== id);
  return items.map((o) => {
    if (id !== null && o.id !== id) return o;
    if (kind === "snoozed") return { ...o, snoozed_until: until };
    if (kind === "back") return { ...o, snoozed_until: null };
    if (kind === "visited") return { ...o, visits: (o.visits || 0) + 1, last_visit: todayKey() };
    return o;
  });
}

const SNOOZE_DAYS = 28;

/** "Nicht heute": four weeks out of the stack. */
export async function snoozePlace(id) {
  const res = await api.snooze(id, SNOOZE_DAYS, "nicht heute");
  const until = res?.until ?? new Date(Date.now() + SNOOZE_DAYS * 86_400_000).toISOString();
  placeChanged(id, { kind: "snoozed", until, queued: res?.queued === true });
}

export async function detail(slugOrId, { force = false } = {}) {
  const key = String(slugOrId);
  if (!force && cache.details.has(key)) return cache.details.get(key);
  const found = await api.getOuting(slugOrId);
  cache.details.set(key, found);
  cache.details.set(String(found.id), found);
  if (found.slug) cache.details.set(found.slug, found);
  return found;
}

/** Drop the cached corpus so the next surface that needs it refetches. */
export function invalidateCorpus() {
  cache.corpus = null;
  cache.corpusAt = 0;
  cache.corpusStale = false;
  cache.corpusDirty = false;
  cache.corpusTruncated = false;
  corpusGen += 1;
  loadingCorpus = null;
}

// ── collections ───────────────────────────────────────────────────────────────────

const MIRROR_KEY = "wg.collections.v1";

/** The last known members of each list, for when the server cannot be asked. */
const mirror = load(MIRROR_KEY, {});

const mirroredItems = (collectionId) => mirror[String(collectionId)] || [];

export function rememberMembership(collectionId, outingId, present) {
  const key = String(collectionId);
  const set = new Set(mirror[key] || []);
  if (present) set.add(outingId); else set.delete(outingId);
  mirror[key] = [...set];
  save(MIRROR_KEY, mirror);
}

export async function collections({ force = false } = {}) {
  if (force || !cache.collections) cache.collections = await api.listCollections();
  return cache.collections;
}

/**
 * "Favoriten" is the one-tap case of a collection.
 *
 * It is created the first time something is actually favourited, and never merely by
 * looking at a place — opening a detail sheet is a read, and a read must not write.
 */
let creatingFavourites = null;

export async function favourites({ create = false } = {}) {
  const pick = (all) => all.find((c) => c.kind === "favourites") || all.find((c) => c.name === "Favoriten") || null;

  const found = pick(await collections());
  if (found || !create) return found;

  // Two quick right-swipes both find no favourites list. Without this guard both would try to
  // create it, the second would hit the unique slug and that outing would silently not be
  // favourited — so the second tap waits for the first one's list instead.
  if (!creatingFavourites) {
    creatingFavourites = (async () => {
      try {
        // The server's own "make sure it exists": a paired device may not create lists, but it
        // may cause this one to exist.
        const { id } = await api.ensureFavourites();
        cache.collections = null;
        return { id, name: "Favoriten", kind: "favourites", count: 0 };
      } catch (err) {
        // Someone else's phone may have created it a second ago; look again before giving up.
        const again = pick(await collections({ force: true }));
        if (again) return again;
        throw err;
      } finally {
        creatingFavourites = null;
      }
    })();
  }
  return creatingFavourites;
}

/**
 * Members of a collection, from the server or, when it cannot be asked, as this device last
 * knew them. `complete` is false then, and the screen says so — a list that quietly shows four
 * of seven places is worse than one that admits it cannot read them all.
 */
export async function collectionMembers(collection) {
  try {
    const items = await api.collectionItems(collection.id);
    mirror[String(collection.id)] = items.map((o) => o.id);
    save(MIRROR_KEY, mirror);
    return { items, complete: true };
  } catch {
    // fall through to the mirror
  }
  const local = mirroredItems(collection.id);
  let corpusItems = [];
  try { corpusItems = (await corpus()).items; } catch { /* not even a stored copy */ }
  const byId = new Map(corpusItems.map((o) => [o.id, o]));
  return { items: local.map((id) => byId.get(id)).filter(Boolean), complete: false };
}

/**
 * Whether a place is a favourite: asked of the list itself, since the other phone may have
 * starred it. A guest's own answer is already on the card. With no connection, the last known.
 */
export async function isFavourite(outing) {
  if (typeof outing.favourite === "boolean") return outing.favourite;
  const list = await favourites();
  if (!list) return false;
  try {
    return (await api.collectionItems(list.id)).some((o) => o.id === outing.id);
  } catch {
    return mirroredItems(list.id).includes(outing.id);
  }
}

/** Stars a place or takes the star back; the list is made on first use. */
export async function setFavourite(outing, on) {
  const list = await favourites({ create: true });
  if (on) await api.addToCollection(list.id, outing.id);
  else await api.removeFromCollection(list.id, outing.id);
  rememberMembership(list.id, outing.id, on);
  cache.collections = null;
  // A guest's card carries the answer itself, and the page may be drawn from it again.
  if (typeof outing.favourite === "boolean") outing.favourite = on;
  placeChanged(outing.id, { kind: "favourite" });
}

// ── things only this phone knows ──────────────────────────────────────────────────

const SKIPPED_KEY = "wg.skipped.v1";
const skipped = load(SKIPPED_KEY, {});

export const skippedFacts = (outingId) => skipped[String(outingId)] || [];

export function skipFact(outingId, field, on = true) {
  const key = String(outingId);
  const set = new Set(skipped[key] || []);
  if (on) set.add(field); else set.delete(field);
  skipped[key] = [...set];
  save(SKIPPED_KEY, skipped);
}

// ── vorgemerkte Termine ───────────────────────────────────────────────────────────

const MARKED_KEY = "wg.marked.v1";

/**
 * Events the family has put a bell against.
 *
 * HOUSEHOLD-WIDE and on the server (ADR 0003). The bell is the only gesture in this app that
 * schedules something, and the reminder at 18:00 the evening before is generated on the
 * server from the same `event_bookmark` table — so a mark made on one phone has to reach the
 * other one, and a mark that only ever existed in a browser could not produce a reminder at
 * all.
 *
 * What lives here is a MIRROR of that list, not the list. Two reasons, both practical: every
 * caller in the interface asks `isMarked(id)` in the middle of building a row and has nowhere
 * to await, and a phone in a Waldparkplatz with no signal still has to draw the bells it drew
 * a minute ago. `{id, date, title}` rather than just the id so the mirror can forget a mark
 * once its day is past, and can still name a marked Termin while offline.
 */
let marked = load(MARKED_KEY, []);

const stillAhead = (entry, today) => !entry.date || entry.date >= today;

function pruneMarked() {
  const today = todayKey();
  const kept = marked.filter((m) => stillAhead(m, today));
  if (kept.length !== marked.length) {
    marked = kept;
    save(MARKED_KEY, marked);
  }
  return marked;
}

export const markedEvents = () => pruneMarked();

export const isMarked = (id) => pruneMarked().some((m) => String(m.id) === String(id));

/** Counts the taps on a bell, so an answer asked for before one cannot undo it. */
let marksTurn = 0;

/**
 * Replaces the mirror with what the server actually holds.
 *
 * Called once at boot and again whenever a screen that draws bells is about to paint. It
 * never rejects: an unreachable server means the phone keeps the marks it knew about, which
 * is the same answer it would give offline, and the alternative — emptying the list because
 * one request failed — would tell the family their Termine had been forgotten.
 */
export async function refreshMarks() {
  const turn = marksTurn;
  try {
    const { items } = await api.listBookmarks();
    // A bell touched meanwhile, or one still waiting to be sent, is newer than this answer.
    if (turn !== marksTurn || api.bellsWaiting()) return marked;
    marked = items.map((e) => ({
      id: e.id, date: e.next_occurrence || null, title: e.title, recordedBy: e.recordedBy ?? null,
      via: e.via ?? null, viaName: e.viaName ?? null,
      cancelled: e.cancelled === true, postponed: e.postponed === true, withdrawn: e.withdrawn === true,
    }));
    save(MARKED_KEY, marked);
  } catch {
    // Keep the mirror. See above.
  }
  return marked;
}

/**
 * Marks or unmarks, optimistically.
 *
 * The mirror flips first and the caller redraws from it, because a bell that waits for a
 * round trip feels broken on a phone. The write goes through the outbox, so losing signal
 * parks it rather than dropping it; a genuine refusal from the server — the only one it makes
 * is "that event has already happened" — puts the mirror back and hands the caller the error
 * through `onFail`, since by then it has already drawn the other state.
 */
export function toggleMark(event, onFail) {
  const id = String(event.id);
  const entry = { id: event.id, date: event.next_occurrence || null, title: event.title };
  const on = !isMarked(id);
  marksTurn += 1;

  marked = on ? [...marked, entry] : marked.filter((m) => String(m.id) !== id);
  save(MARKED_KEY, marked);

  (on ? api.addBookmark(event.id) : api.removeBookmark(event.id)).catch((err) => {
    // Undo THIS id, not the whole list. A snapshot taken at call time (`const before =
    // marked`) is stale the moment a second tap lands before the first request settles:
    // restoring it also throws away the second mark, whose own POST may well have
    // succeeded, and the mirror then disagrees with the server until the next refresh.
    marked = on
      ? marked.filter((m) => String(m.id) !== id)
      : (isMarked(id) ? marked : [...marked, entry]);
    save(MARKED_KEY, marked);
    onFail?.(err, on);
  });

  return on;
}

/**
 * Takes the bell off everything at once, and waits for the server to agree.
 *
 * Not a loop of `toggleMark` at the call site, for two reasons. `toggleMark` is deliberately
 * fire-and-forget — the mirror flips and the request goes off unwatched — so a caller that
 * redraws straight afterwards issues `refreshMarks()` while the DELETEs are still in flight,
 * and the answer it gets back is the marks it just removed. They reappear on the screen that
 * has already said they are gone. And a per-id failure callback fires once per failure, which
 * is one toast and one redraw each on the phone whose signal just failed five writes.
 *
 * So: flip the whole mirror once, settle every request, put back only the ids that actually
 * refused, and hand the caller the counts to report. A 404 is not a refusal — the row was
 * already gone, which is the state being asked for.
 *
 * There is no bulk endpoint to call instead; if one is ever added this is the only place that
 * has to change.
 */
export async function unmarkAll() {
  const all = pruneMarked().slice();
  if (!all.length) return { removed: 0, failed: 0 };

  marked = [];
  save(MARKED_KEY, marked);

  const results = await Promise.allSettled(all.map((m) => api.removeBookmark(m.id)));

  const refused = all.filter((_m, i) => {
    const r = results[i];
    return r.status === "rejected" && r.reason?.status !== 404;
  });
  if (refused.length) {
    // Only the ones that refused, and only if nothing has re-marked them in the meantime.
    marked = [...marked, ...refused.filter((m) => !isMarked(m.id))];
    save(MARKED_KEY, marked);
  }
  return { removed: all.length - refused.length, failed: refused.length };
}

// ── what the app is allowed to tell you about ─────────────────────────────────────

const NOTIF_PREFS_KEY = "wg.notifs.v1";

/**
 * The four switches, keyed exactly as `KINDS` in src/push/subscriptions.ts.
 *
 * The names have to match, because these keys are what the browser sends when it registers a
 * subscription and what the server's scheduler reads back. A fifth name invented here would
 * be a switch that silently controls nothing.
 */
export const NOTIF_PREFS = [
  ["vorgemerkt", "Vorgemerkte Termine", "Ab dem Vortag hier, auf dem Sperrbildschirm um 18 Uhr."],
  ["tagesueberblick", "Was heute läuft", "Ein Überblick, nur wenn in der Nähe etwas ist."],
  ["neu", "Neue Termine in der Nähe", "Sobald ein Verein oder eine Gemeinde etwas einträgt."],
];

export const notifPrefs = {
  vorgemerkt: true, tagesueberblick: true, neu: true,
  // A phone that had the old four switches has `wetterfenster` in its stored object. Spread
  // last, so it comes back — as a key nothing reads. Harmless, and cheaper than a migration
  // of localStorage; the server ignores it too, because `readToggles` whitelists KINDS.
  ...load(NOTIF_PREFS_KEY, {}),
};

/**
 * Flips a switch here and, if this browser can take push at all, on the server too.
 *
 * `window.wgPush` is the Push API half (public/push-client.js) and is deliberately optional:
 * a browser with no Push API, or a server with no VAPID keys, has none, and the switches
 * still work — they then govern only what the bell shows in-app.
 *
 * The local flip happens first and unconditionally, so the switch never stalls on a round
 * trip. The PROMISE IS RETURNED rather than swallowed: turning the first switch on is what
 * registers this phone, and that can fail for reasons the household has to see — permission
 * refused, no https, no keys on the server. A switch that reads "on" while nothing is
 * registered is the exact failure this app is least allowed to have, so `prefRow` awaits
 * this and puts the switch back if it did not take.
 *
 * Resolves to null when there is nothing to sync to, which is not a failure.
 */
export function setNotifPref(key, on) {
  notifPrefs[key] = on;
  save(NOTIF_PREFS_KEY, notifPrefs);
  return globalThis.wgPush?.setToggles?.({ ...notifPrefs }, { register: on }) ?? Promise.resolve(null);
}

/**
 * Which of today's messages have been swiped away.
 *
 * Stored with the day they were dismissed on, so the list resets by itself overnight — the
 * screen only ever shows things dated today, and keeping yesterday's dismissals would slowly
 * fill localStorage with keys that can never match anything again.
 */
const NOTIF_GONE_KEY = "wg.notifs.gone.v1";
let gone = load(NOTIF_GONE_KEY, { day: null, keys: [] });

function goneToday() {
  const today = todayKey();
  if (gone.day !== today) {
    gone = { day: today, keys: [] };
    save(NOTIF_GONE_KEY, gone);
  }
  return gone.keys;
}

export const dismissedNotifs = () => goneToday();

export function dismissNotif(...keys) {
  const set = new Set(goneToday());
  for (const k of keys) set.add(k);
  gone = { day: gone.day, keys: [...set] };
  save(NOTIF_GONE_KEY, gone);
}

/**
 * Which events this phone had already seen the last time it looked.
 *
 * This is what makes "neue Termine im Umkreis" a fact rather than a guess: the difference
 * between two id sets. On the very first look there is no baseline, so nothing is new — 267
 * events announced as "neu" on the day the app is installed would be noise, and it would
 * also be false, since none of them are new to the world.
 *
 * Only ever fed from the four-week window, and only from one caller: two callers with
 * different horizons would report the same event as new every time the shorter one ran.
 */
const SEEN_EVENTS_KEY = "wg.events.seen.v1";
let seenEvents = load(SEEN_EVENTS_KEY, null);

export function newEventsAmong(events) {
  const ids = events.map((e) => String(e.id));
  const baseline = Array.isArray(seenEvents) ? new Set(seenEvents) : null;
  seenEvents = ids;
  save(SEEN_EVENTS_KEY, seenEvents);
  if (!baseline) return [];
  return events.filter((e) => !baseline.has(String(e.id)));
}

const NOTIF_SEEN_KEY = "wg.notifs.seen.v1";
let seen = load(NOTIF_SEEN_KEY, { day: null });

/** True once the bell has been opened today; the counter is what it clears. */
export const notifsSeen = () => seen.day === todayKey();

export function markNotifsSeen() {
  seen = { day: todayKey() };
  save(NOTIF_SEEN_KEY, seen);
}

/** A new mark is news again, even if the bell was opened an hour ago. */
export function unseeNotifs() {
  seen = { day: null };
  save(NOTIF_SEEN_KEY, seen);
}
