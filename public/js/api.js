/**
 * The API client.
 *
 * Three things it does beyond `fetch`.
 *
 * 1. **A time limit.** A read nobody answers ends after ten seconds with an error that says so,
 *    instead of leaving a screen that loads forever.
 *
 * 2. **An outbox.** The app is most wanted where there is no signal. A write that cannot
 *    reach the server is parked in localStorage and replayed on the next successful read
 *    or `online` event, so a rating typed in a car park is never lost.
 *
 * 3. **Guests.** A visitor who has not signed in keeps their personal state in this browser
 *    (guest.js). In a guest session every personal call is answered by that store instead of
 *    the server, in the server's own shapes, and the corpus reads get the guest's visits,
 *    snoozes and answers laid over them. Nothing a guest does ever reaches the outbox.
 */
import { DEVICE_GONE, DEVICE_REFUSED } from "./device.js";
import { todayKey } from "./format.js";
import { excludedIds, guestOverlay, guestRoute, hasVisits, metaFamily, snoozedIds } from "./guest.js";

const OUTBOX_KEY = "wg.outbox.v1";

export class ApiError extends Error {
  constructor(message, { status = 0, offline = false, unsupported = false, gone = false, reason = null, timeout = false, unsaved = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    /** The server's named reason (`{error, reason}`), for callers that word it themselves. */
    this.reason = reason;
    this.offline = offline;
    /** Nobody answered in time. Not the same as no connection: the phone may well have one. */
    this.timeout = timeout;
    /** Neither the server nor this browser took the entry: it is lost unless written again. */
    this.unsaved = unsaved;
    this.unsupported = unsupported;
    /** This paired device was removed or ran out: the way on is /koppeln, not a sign-in. */
    this.gone = gone;
    /** The device refusal (device.js): this session may not do that at all. Not a failure to retry. */
    this.refused = status === 403 && message === DEVICE_REFUSED;
  }
}

/** The server had a fault of its own, or gave no reason: a status number helps nobody here. */
export const FAILED = "Das hat gerade nicht geklappt. Versucht es in ein paar Minuten noch einmal.";

/** The server's own sentence for a refusal; its faults (5xx) are written for a developer. */
const errorText = (status, payload) => (status < 500 && payload?.error) || FAILED;

/**
 * The toast line for a write that did not work.
 *
 * A refusal is said as it is, without "Ging nicht:" in front: on a wall tablet it is the
 * expected answer to a control that slipped through, not a fault. `FAILED` is a whole sentence
 * already.
 */
export const failText = (err, prefix = "Ging nicht") => {
  if (err?.refused) return DEVICE_REFUSED;
  return err?.message === FAILED ? FAILED : `${prefix}: ${err?.message || err}`;
};

/** Whether this session is a paired device; state.js hands in `isDevice` (it imports this file). */
let deviceSession = () => false;
export const setDeviceSession = (isDevice) => {
  deviceSession = isDevice;
};

/** Whether a person is signed in as far as this browser knows; state.js hands it in. */
let accountSession = () => false;
export const setAccountSession = (isAccount) => {
  accountSession = isAccount;
};

/**
 * Whether `/auth/me` said this server is public and nobody is signed in; state.js hands it in
 * when it reads `/auth/me`. A paired device is never a guest, whatever the server says: it
 * browses as its account, and its personal calls must reach that account.
 */
let publicAnonymous = false;
export const setGuestSession = (on) => {
  publicAnonymous = on === true;
};
export const guestSession = () => publicAnonymous && !deviceSession();

/** The guest store's `{status, body}` read the way `request()` reads a response. */
function guestAnswer({ status, body }) {
  if (status < 200 || status > 299) {
    throw new ApiError(errorText(status, body), {
      status,
      unsupported: status === 404 || status === 405,
      reason: typeof body?.reason === "string" ? body.reason : null,
    });
  }
  return body ?? null;
}

/**
 * The cards behind a guest answer's `refs`, in order, from /api/auswahl (which a guest may
 * read). `missing` slots are dropped, as the server drops a card that has gone. The selection
 * route takes at most 20 refs, so a longer list goes in batches; `enough` stops early once
 * that many cards are in hand.
 */
async function lookUp(refs, enough = Infinity) {
  const cards = [];
  for (let i = 0; i < refs.length && cards.length < enough; i += 20) {
    const body = await request("GET", `/api/auswahl?ids=${refs.slice(i, i + 20).join(",")}`);
    for (const item of body?.items ?? []) if (item && !item.missing) cards.push(item);
  }
  return cards;
}

/** How many cards "Zuletzt angesehen" shows; src/core/interactions.ts RECENT_LIMIT. */
const RECENT_LIMIT = 20;

/**
 * A guest answer with `refs` turned into the body the server would send, cards and all.
 * Outing cards get the guest's own fields laid over them, as every other corpus read does.
 */
async function hydrate(path, answer) {
  const body = guestAnswer(answer);
  if (!answer.refs?.length) return body;
  const [p] = path.split("?");
  if (p === "/api/interactions/recent") {
    const at = new Map((answer.recent ?? []).map((r) => [r.ref, r.at]));
    const cards = await lookUp(answer.refs, RECENT_LIMIT);
    return {
      ...body,
      items: cards.slice(0, RECENT_LIMIT).map((item) => ({
        ...item,
        card: item.kind === "outing" ? guestOverlay(item.card) : item.card,
        at: at.get(item.ref) ?? null,
        deviceName: null,
        recordedBy: null,
      })),
    };
  }
  const cards = await lookUp(answer.refs);
  if (p === "/api/bookmarks") {
    // `listBookmarks`, src/core/bookmarks.ts:89: the event cards, soonest first.
    const items = cards.filter((c) => c.kind === "event")
      .map((c) => ({ ...c.card, recordedBy: null, via: null, viaName: null }))
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
    return { ...body, items };
  }
  if (p === "/api/discarded") {
    const byId = new Map(cards.filter((c) => c.kind === "outing").map((c) => [c.card.id, c.card]));
    return {
      ...body,
      items: (body?.items ?? []).map((d) => {
        const card = byId.get(d.id);
        return card ? { ...d, slug: card.slug ?? null, name: card.name ?? null, municipality: card.municipality ?? null } : d;
      }),
    };
  }
  // A list's members: outing cards, in the list's order.
  return { ...body, items: guestOverlay(cards.filter((c) => c.kind === "outing").map((c) => c.card)) };
}

/** How long the server may stay silent before a read has failed, and before an entry is parked. */
const READ_TIMEOUT = 10_000;
const WRITE_TIMEOUT = 20_000;

/** The body, piece by piece: `alive` is called for each, so slow is told apart from stuck. */
async function readText(res, alive) {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    alive();
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * `timeout` is on for every read. Of the writes only the outbox's own pass one, because only
 * they may safely be sent again: a list that was made but never answered would be made twice.
 */
async function request(method, path, body, { timeout = method === "GET" ? READ_TIMEOUT : 0 } = {}) {
  if (guestSession()) {
    const answer = guestRoute(method, path, body);
    if (answer) return hydrate(path, answer);
  }
  let res;
  let text;
  const controller = new AbortController();
  let timer = null;
  const wait = () => {
    clearTimeout(timer);
    if (timeout) timer = setTimeout(() => controller.abort(), timeout);
  };
  wait();
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    text = await readText(res, wait);
  } catch {
    if (controller.signal.aborted) throw new ApiError("Das dauert gerade zu lange. Versucht es noch einmal.", { timeout: true });
    throw new ApiError("Keine Verbindung.", { offline: true });
  } finally {
    clearTimeout(timer);
  }

  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }

  if (res.status === 401 && deviceSession()) {
    // "Bitte anmelden." is no use to a wall tablet: nobody signs in on it.
    throw new ApiError(DEVICE_GONE, { status: 401, gone: true });
  }
  if (!res.ok) {
    // A 404 on a documented-but-unbuilt endpoint is a capability gap, not a failure of
    // this request: callers degrade rather than show an error.
    throw new ApiError(errorText(res.status, payload), {
      status: res.status,
      unsupported: res.status === 404 || res.status === 405,
      reason: typeof payload?.reason === "string" ? payload.reason : null,
    });
  }
  return payload;
}

// ── outbox ────────────────────────────────────────────────────────────────────────

const readOutbox = () => {
  try {
    const items = JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]");
    return Array.isArray(items) ? items : [];
  } catch { return []; }
};

/** Whether the browser took it. The corpus copy makes room for an entry: it can be fetched again. */
const writeOutbox = (items) => {
  const text = JSON.stringify(items);
  try { localStorage.setItem(OUTBOX_KEY, text); return true; } catch { /* full or blocked */ }
  try {
    localStorage.removeItem("wg.corpus.v1");
    localStorage.setItem(OUTBOX_KEY, text);
    return true;
  } catch { return false; }
};

/** Read, change, write back in one go, so an entry added in the meantime is never overwritten. */
const removeParked = (id) => writeOutbox(readOutbox().filter((item) => item.id !== id));

/** Whether a bell set or taken off here has not reached the server yet. */
export const bellsWaiting = () => readOutbox().some((item) => subjectOf(item)?.startsWith("bell "));

export const pendingWrites = () => readOutbox().length;

/**
 * Throws every parked write away and returns how many there were. For a household change: what
 * was written for the old household must not be replayed into the new one.
 */
export function dropOutbox() {
  const count = readOutbox().length;
  try { localStorage.removeItem(OUTBOX_KEY); } catch { /* blocked storage: nothing was parked */ }
  return count;
}

/**
 * A write that must survive no signal. Returns `{queued:true}` when it was parked.
 *
 * Only the writes the family authors themselves are queued — a visit, a snooze, an answered
 * question. Collection edits and discards need a server id back, so they surface the error.
 *
 * `typed` is for what somebody wrote: it is parked also when the session has run out, because
 * signing in loads a new page and the text would be gone. The answer then says `signIn` too.
 * The next sign-in sends it if it is the same household's (`loadViewer`).
 */
async function durableWrite(method, path, body, label, { typed = false } = {}) {
  // A guest's write lands in this browser and cannot be cut off by a lost signal; there is
  // nothing to park, and a guest's write must never be replayed to the server later.
  if (guestSession()) return request(method, path, body);
  const item = { id: newClientRef(), method, path, body, label, at: Date.now() };
  const subject = subjectOf(item);
  const word = giveWord(subject, item.id);
  try {
    const answer = await sendOrPark(item, subject, word, typed);
    word.settle(true);
    return answer;
  } catch (err) {
    word.settle(false);
    throw err;
  }
}

async function sendOrPark(item, subject, word, typed) {
  const { method, path, body } = item;
  const signal = hasSignal();
  try {
    const answer = await request(method, path, body, { timeout: WRITE_TIMEOUT });
    const parked = readOutbox();
    if (parked.some((x) => subject !== null && subjectOf(x) === subject)) {
      // The newer word that waits counts from now, or the server would take it for the older one.
      writeOutbox(word.overtaken() ? countFromNow(parked, subject) : withoutSuperseded(parked, item));
    }
    return answer;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    const signIn = typed && err.status === 401 && accountSession();
    if (!unreached(err) && !signIn) throw err;
    const arrived = mayHaveArrived(err, signal);
    // The newer word was sent or is parked: this one would only come after it and win.
    if (await word.replaced()) {
      if (arrived) writeOutbox(countFromNow(readOutbox(), subject));
      return { superseded: true };
    }
    if (arrived) item.unsure = true;
    // Not the moment of the tap: an older word may have arrived while this one hung.
    item.at = Date.now();
    if (!writeOutbox([...withoutSuperseded(readOutbox(), item), item])) {
      if (signIn) throw err;
      throw new ApiError("Nicht gespeichert: Es gibt keine Verbindung, und der Speicher dieses Browsers ist voll oder gesperrt.", { offline: true, unsaved: true });
    }
    return signIn ? { queued: true, signIn } : { queued: true };
  }
}

/** The app behind the address was not reached: no connection, no answer, or its gateway said so. */
const unreached = (err) => err.offline || err.timeout || [502, 503, 504].includes(err.status);

/** False only when the phone itself knows that it has no connection at all. */
const hasSignal = () => globalThis.navigator?.onLine !== false;

/**
 * Whether the server may have taken an entry although nobody heard it say so. A connection that
 * breaks looks the same before the request has arrived and after; only a phone that had none to
 * begin with is sure.
 */
const mayHaveArrived = (err, signal) => (err.offline ? signal : ![401, 429].includes(err.status));

/** The server could not deal with it now. Says nothing about the entry, so the entry stays. */
const keeps = (err) => unreached(err) || [401, 408, 429].includes(err.status) || err.status >= 500;

/**
 * What an entry is the last word on: "weggelegt oder nicht" for a place, the bell for an event,
 * one answered question. A newer entry on the same thing replaces the older one, or a replay
 * would bring back what was undone in the meantime. Null for a visit: each one stands alone.
 */
function subjectOf({ path, body }) {
  const place = /^\/api\/outings\/(\d+)\/(?:un)?snooze$/.exec(path);
  if (place) return `snooze ${place[1]}`;
  const bell = /^\/api\/events\/(\d+)\/bookmark$/.exec(path);
  if (bell) return `bell ${bell[1]}`;
  if (/\/facts$/.test(path)) return `${path} ${Object.keys(body ?? {}).sort().join()}`;
  return null;
}

const withoutSuperseded = (items, newer) => {
  const subject = subjectOf(newer);
  return subject === null ? items : items.filter((item) => subjectOf(item) !== subject);
};

/** The parked word on a subject counts from now: the server just may have taken an older one. */
const countFromNow = (items, subject) =>
  items.map((x) => (subject !== null && subjectOf(x) === subject ? { ...x, at: Date.now() } : x));

/** The last word this page was given on each subject. */
const lastWord = new Map();

/**
 * Notes a word on a subject before it is sent, so an older one still under way can tell that it
 * was overtaken. `settle(false)` takes a word back that was refused: the one before it counts again.
 */
function giveWord(subject, id) {
  let settled;
  const word = { id, prev: lastWord.get(subject), ok: null, done: new Promise((resolve) => { settled = resolve; }) };
  if (subject !== null) lastWord.set(subject, word);
  const last = () => lastWord.get(subject) ?? word;
  word.overtaken = () => last() !== word;
  /** Whether a newer word reached the server or the outbox; waits for one that is under way. */
  word.replaced = async () => {
    while (word.overtaken()) if (await last().done) return true;
    return false;
  };
  word.settle = (ok) => {
    word.ok = ok;
    if (ok) word.prev = undefined;
    while (lastWord.get(subject)?.ok === false) lastWord.set(subject, lastWord.get(subject).prev);
    settled(ok);
  };
  return word;
}

/** An entry as it is sent late: an answer says how long ago it was given. */
const lateBody = ({ path, body, at }) =>
  (/\/facts$/.test(path) && at ? { ...body, ageMs: Math.max(0, Date.now() - at) } : body);

let flushing = null;

/**
 * Replays parked writes oldest-first.
 *
 * An entry leaves the outbox when the server took it, or refused it for good (a 4xx about the
 * entry itself); a refused one is counted and reported, because silently losing something the
 * family typed is exactly the failure the outbox exists to prevent. Everything else keeps it:
 * with the server out of reach the replay stops, and an entry the server chokes on (a 500) is
 * passed over so it cannot hold up the rest.
 *
 * Only one replay runs at a time. Boot and the `online` event can fire together, and two
 * loops over the same entries would send every parked write twice.
 */
export function flushOutbox() {
  if (!flushing) flushing = flushNow().finally(() => { flushing = null; });
  return flushing;
}

async function flushNow() {
  let sent = 0;
  const dropped = [];
  // In a guest session `request` answers from the guest store: an account's entry would land there.
  if (guestSession()) return { sent, left: pendingWrites(), dropped };
  // Entries parked before they carried an id.
  if (readOutbox().some((item) => !item.id)) {
    writeOutbox(readOutbox().map((item) => (item.id ? item : { ...item, id: newClientRef() })));
  }
  const passed = new Set();
  for (;;) {
    const item = readOutbox().find((x) => !passed.has(x.id));
    if (!item) break;
    // Whatever becomes of it, once per replay: a browser that cannot write cannot remove either.
    passed.add(item.id);
    const signal = hasSignal();
    try {
      const answer = await request(item.method, item.path, lateBody(item), { timeout: WRITE_TIMEOUT });
      // A visit taken back before anybody knew its number (`removeVisit`): this is the number.
      if (item.undone && answer?.id) await deleteVisit(answer.id);
      sent += 1;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (keeps(err)) {
        if (mayHaveArrived(err, signal)) writeOutbox(readOutbox().map((x) => (x.id === item.id ? { ...x, unsure: true } : x)));
        if (err.status >= 500 && !unreached(err)) continue;
        break;
      }
      // Removing what is not there is what was asked for.
      if (item.method === "DELETE" && err.status === 404) sent += 1;
      else dropped.push(item.label || "Eintrag");
    }
    removeParked(item.id);
  }
  return { sent, left: pendingWrites(), dropped };
}

// ── reads ─────────────────────────────────────────────────────────────────────────

/** In a guest session the roster block is the guest's own; the server's is nobody's. */
export async function getMeta() {
  const body = await request("GET", "/api/meta");
  return guestSession() && body ? { ...body, family: metaFamily() } : body;
}

/** Who this session is: `{mode, viewer}`, where `viewer.kind` is "user" or "device". */
export const getMe = () => request("GET", "/auth/me");

const qs = (params) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    p.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  return p.toString();
};

/**
 * Places matching a filter, nearest first; several `payoff` tags mean any of them.
 *
 * `total` is the size of the whole matching set, not of this page: a guest is served at most
 * fifty at a time whatever `limit` says.
 */
export async function listOutings(filter = {}) {
  const guest = guestSession();
  if (guest && filter.visitedOnly) return guestVisited(filter);
  const exclude = guest
    // A guest's snoozes and discards live in this browser, so the server is told which ids to
    // leave out: what it would leave out for a member (snoozes only without `includeSnoozed`).
    ? excludedIds({ includeSnoozed: Boolean(filter.includeSnoozed), unvisitedOnly: Boolean(filter.unvisitedOnly) })
    : [];
  const body = await request("GET", `/api/outings?${qs({
    maxDrive: filter.maxDriveMinutes,
    ring: filter.ring,
    payoff: filter.payoff,
    unvisited: filter.unvisitedOnly ? 1 : undefined,
    visited: filter.visitedOnly ? 1 : undefined,
    lookAtOnly: filter.includeLookAtOnly ? 1 : undefined,
    snoozed: filter.includeSnoozed ? 1 : undefined,
    cool: filter.cool ? 1 : undefined,
    indoor: filter.indoor ? 1 : undefined,
    q: filter.q,
    limit: filter.limit,
    offset: filter.offset,
    exclude: exclude.length ? exclude : undefined,
  })}`);
  // `search` says which mechanism answered: "semantic" when the local model was reachable,
  // "name" when it was not. Passed through so the interface can say which, rather than
  // quietly getting worse when Ollama is off. `read_as` is there when an everyday word was taken
  // for something else, and says for what.
  return {
    items: guest ? guestOverlay(body.items) : body.items,
    total: body.total, mode: body.search ?? null, readAs: body.read_as ?? [],
  };
}

/**
 * Every match, up to `max`: the first page says how many there are and how many the server
 * hands out at a time, the rest is asked for side by side.
 */
export async function listAllOutings(filter = {}, max = 6000) {
  const first = await listOutings({ ...filter, limit: 1000, offset: 0 });
  const size = first.items.length;
  const offsets = [];
  for (let at = size; size > 0 && at < Math.min(first.total, max); at += size) offsets.push(at);
  const rest = [];
  // Six at a time, as many as a browser sends at once: a page waiting its turn behind the others
  // would use up its time limit before it was even asked for.
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (offsets.length) {
      const offset = offsets.shift();
      // By its place in the list, not by when it arrived: the order is the server's.
      rest[offset / size - 1] = await listOutings({ ...filter, limit: size, offset });
    }
  }));
  const items = new Map([first, ...rest].flatMap((page) => page.items).map((o) => [o.id, o]));
  return { items: [...items.values()], total: first.total };
}

/** "Nur Bekanntes" for a guest: the server cannot see their visits, so its answer is sifted here. */
async function guestVisited({ visitedOnly, limit, offset = 0, ...filter }) {
  if (!hasVisits()) return { items: [], total: 0, mode: null };
  const known = (await listAllOutings(filter)).items.filter((o) => o.visits > 0);
  return { items: known.slice(offset, limit ? offset + limit : undefined), total: known.length, mode: null };
}

/** Everything laid aside with "Nicht heute", past the first page too. */
export async function listSnoozed() {
  if (guestSession()) {
    const cards = await lookUp(snoozedIds().map((id) => `o${id}`));
    return guestOverlay(cards.map((c) => c.card));
  }
  const { items } = await listAllOutings({ includeSnoozed: true, includeLookAtOnly: true });
  return items.filter((o) => o.snoozed_until);
}

export async function getOuting(idOrSlug) {
  const body = await request("GET", `/api/outings/${encodeURIComponent(idOrSlug)}`);
  return guestSession() && body ? guestOverlay(body) : body;
}

/**
 * What is on, soonest first.
 *
 * A failure is thrown, never answered with an empty list: "nichts eingetragen" is a statement
 * about the region, and a dead connection does not support it.
 */
export async function listEvents(filter = {}) {
  const body = await request("GET", `/api/events?${qs({
    maxDrive: filter.maxDriveMinutes,
    days: filter.withinDays,
    limit: filter.limit,
    // Absent by default, so a caller that has not thought about it cannot put a sold-out
    // workshop on the deck. The calendar asks for them and badges the row.
    includeFull: filter.includeFull ? 1 : undefined,
    // One Veranstalter's Termine. The narrowing happens in SQL, so a `limit` still comes
    // back full rather than being eaten by other organisers' rows.
    host: filter.hostId || undefined,
  })}`);
  return body?.items ?? [];
}

/**
 * Who puts Termine on, with a count each.
 *
 * Same window parameters as `listEvents`, because the number printed beside a name has to be
 * the number of rows the family gets when they tap it — the server asks both questions
 * through one window so the two cannot drift.
 *
 * Thrown like `listEvents`: the calendar can do without its organiser list and says so itself.
 */
export async function listHosts(filter = {}) {
  const body = await request("GET", `/api/hosts?${qs({
    maxDrive: filter.maxDriveMinutes,
    days: filter.withinDays,
    includeFull: filter.includeFull ? 1 : undefined,
  })}`);
  return {
    kinds: body?.kinds ?? [],
    items: body?.items ?? [],
    total: body?.total ?? 0,
    withEvents: body?.withEvents ?? 0,
    events: body?.events ?? 0,
  };
}

/**
 * What the sky is doing, from DWD via Bright Sky.
 *
 * Soft, and deliberately so: the daylight panel it feeds is built around the sunset, which is
 * local arithmetic and always there. A weather service that is down costs the family the
 * weather line and nothing else — so this resolves to null rather than throwing, and the
 * panel goes back to saying it does not know.
 *
 * Every field the source did not state comes back null, and the caller must render the gap
 * rather than filling it. See ADR 0002.
 */
export async function weather() {
  try {
    return await request("GET", "/api/weather");
  } catch {
    return null;
  }
}

/** One event, by id. An event whose day has passed 404s — see src/api/app.ts. */
export const getEvent = (id) => request("GET", `/api/events/${encodeURIComponent(id)}`);

/** The places and events one selection link names, in its order (`#/auswahl/o12,e5`). */
export const getSelection = (refs) => request("GET", `/api/auswahl?ids=${refs.join(",")}`);

/**
 * What was opened or shown, for "Zuletzt angesehen" (`src/core/interactions.ts`).
 *
 * Fire and forget: `keepalive` so a detail page left at once still reports, and every failure
 * swallowed — a lost entry in a browsing log is nothing, a page that waits for it is something.
 * Never queued in the outbox for the same reason.
 */
export function recordInteraction(kind, items) {
  if (!items.length) return;
  if (guestSession()) {
    // The guest's own history, in this browser; `fetch` would only earn a 401.
    try { guestRoute("POST", "/api/interactions", { kind, items: items.slice(0, 20) }); } catch { /* no storage, no log */ }
    return;
  }
  try {
    fetch("/api/interactions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, items: items.slice(0, 20) }),
      keepalive: true,
    }).catch(() => {});
  } catch { /* no fetch, no log */ }
}

/**
 * What this household hid for good, newest first: `slug`, `name`, `reason`, `permanent`.
 *
 * The server's list also holds every place the pipeline sorted out for everybody, some three
 * hundred bus stops and private driveways nobody here ever saw. `own` tells them apart.
 */
export async function listDiscarded() {
  const { items } = await request("GET", "/api/discarded?limit=5000");
  return items.filter((d) => d.own);
}

/** The last opened places and events, as cards with `at` and `deviceName`. */
export async function recentlyViewed() {
  const body = await request("GET", "/api/interactions/recent");
  return body?.items ?? [];
}

/**
 * Vorgemerkte Termine — the bell.
 *
 * Household-wide and on the server (ADR 0003), not per phone: the point of marking a Termin
 * is that the other parent finds out about it, and the evening-before reminder is generated
 * server-side from exactly this table.
 *
 * `durableWrite` rather than `request`, for the same reason as a visit: the bell gets tapped
 * in a car park with one bar, and a mark that quietly evaporated would be worse than one that
 * lands late. The server treats a repeated mark as the same mark, so a replay is safe.
 */
export async function listBookmarks() {
  const body = await request("GET", "/api/bookmarks");
  return { ids: (body?.ids ?? []).map(Number), items: body?.items ?? [] };
}

export const addBookmark = (id) =>
  durableWrite("POST", `/api/events/${encodeURIComponent(id)}/bookmark`, {}, "Vorgemerkt");

export const removeBookmark = (id) =>
  // No body on the DELETE, matching the other delete endpoints; the id is the whole request.
  durableWrite("DELETE", `/api/events/${encodeURIComponent(id)}/bookmark`, undefined, "Vormerkung entfernt");

/** The household roster. */
export async function listPeople() {
  const body = await request("GET", "/api/people");
  const people = body?.people ?? [];
  knownPeople = new Set(people.map((p) => p.id));
  return people;
}

export async function listCollections() {
  const body = await request("GET", "/api/collections");
  return body.collections;
}

/** A collection's members, as cards. */
export async function collectionItems(id) {
  return (await request("GET", `/api/collections/${id}/items`)).items;
}

// ── writes ────────────────────────────────────────────────────────────────────────

const newClientRef = () => (crypto.randomUUID
  // `crypto.randomUUID` only exists in a secure context, and the family reaches this app over
  // plain http on the home wifi. The fallback is not cryptographic, and does not need to be:
  // it only has to be unique among the handful of visits one phone can queue.
  ? crypto.randomUUID()
  : `wg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

/**
 * Records a visit.
 *
 * `clientRef` and `visitedOn` are minted here rather than on the server, because this write
 * can be parked in the outbox: a replay must land as the same visit, on the day it actually
 * happened, not the day the phone found a signal again.
 *
 * The answer carries the `clientRef` along, which is what `removeVisit` knows a visit by that has
 * no number from the server yet.
 */
export async function addVisit(visit) {
  const body = {
    clientRef: newClientRef(),
    // The LOCAL day. The comment above promises "the day it actually happened", and the
    // UTC day is not that day between midnight and 02:00 Berlin -- a visit logged on the
    // way home from a late Saturday would be filed as Friday, permanently.
    visitedOn: todayKey(),
    ...visit,
  };
  return { ...await durableWrite("POST", "/api/visits", body, "Besuch", { typed: true }), clientRef: body.clientRef };
}

/**
 * Takes a visit back, by its number or, while this phone still holds it, by its `clientRef`. One
 * that is gone already is a success: that is what was asked for. Without a signal the removal
 * waits in the outbox like any other entry.
 */
export async function removeVisit({ id, clientRef, outingId }) {
  if (id) return durableWrite("DELETE", `/api/visits/${id}`, undefined, "Besuch gelöscht").catch(goneIsFine);
  // A replay under way may be sending it right now.
  while (flushing) await flushing.catch(() => {});
  const parked = readOutbox().find((item) => item.body?.clientRef === clientRef);
  if (parked && !parked.unsure) {
    removeParked(parked.id);
    return { ok: true };
  }
  // Sent, or perhaps sent: the same visit again answers with its number. The wish is written down
  // first, so a replay that starts meanwhile takes the visit back as well.
  const undone = {
    id: newClientRef(), method: "POST", path: "/api/visits", body: { clientRef, outingId }, at: Date.now(), ...parked,
    label: "Besuch gelöscht", undone: true,
  };
  const others = () => readOutbox().filter((item) => item.id !== undone.id);
  const waits = writeOutbox([...others(), undone]);
  try {
    const { id: known } = await request("POST", undone.path, undone.body, { timeout: WRITE_TIMEOUT });
    if (known) await deleteVisit(known);
  } catch (err) {
    if (waits && err instanceof ApiError && unreached(err)) {
      return readOutbox().some((item) => item.id === undone.id) ? { queued: true } : { ok: true };
    }
    writeOutbox(parked ? [...others(), parked] : others());
    throw err;
  }
  removeParked(undone.id);
  return { ok: true };
}

const goneIsFine = (err) => {
  if (err.status === 404) return { ok: true };
  throw err;
};

const deleteVisit = (id) => request("DELETE", `/api/visits/${id}`, undefined, { timeout: WRITE_TIMEOUT }).catch(goneIsFine);

export const snooze = (id, days, reason) =>
  durableWrite("POST", `/api/outings/${id}/snooze`, { days, reason }, "Nicht heute");

export const unsnooze = (id) =>
  durableWrite("POST", `/api/outings/${id}/unsnooze`, {}, "Zurückgeholt");

/**
 * Empty the whole "Nicht heute" pile in one request, and answer with how many that was.
 *
 * `request`, not `durableWrite`: queueing this offline would replay it against whatever the
 * pile looks like whenever the phone next finds a signal, which could be a week and several
 * swipes later. Every other durable write names one outing and means the same thing however
 * late it arrives; this one does not, so it is only allowed to happen while we can see the
 * answer.
 */
export const unsnoozeAll = () => request("POST", "/api/outings/unsnooze-all", {});

export const discard = (id, reason, note) =>
  request("POST", `/api/outings/${id}/discard`, { reason, ...(note ? { note } : {}) });

export const undiscard = (id) => request("POST", `/api/outings/${id}/undiscard`, {});

export const createCollection = (name, kind = "list") =>
  request("POST", "/api/collections", { name, kind });

/** The account's favourites list, made on first use; `{ id }`. A paired device may call it too. */
export const ensureFavourites = () => request("POST", "/api/favourites", {});

export const renameCollection = (id, name) => request("PATCH", `/api/collections/${id}`, { name });

/** The list and what is on it; the places themselves stay. */
export const deleteCollection = (id) => request("DELETE", `/api/collections/${id}`);

export const addToCollection = (collectionId, outingId) =>
  request("POST", `/api/collections/${collectionId}/items`, { outingId });

export const removeFromCollection = (collectionId, outingId) =>
  request("DELETE", `/api/collections/${collectionId}/items/${outingId}`);

/**
 * Roster edits go straight to the server and are never parked in the outbox.
 *
 * Two reasons, both about ids. A create has to come back with the server's id before the
 * day's selection can name the new person, and a parked create would leave `setup.present`
 * pointing at somebody who does not exist yet. And a patch replayed an hour later would
 * quietly overwrite whatever the other phone typed in between — for a roster of five people
 * that is worse than being told it did not work. The roster is edited on the sofa on wifi;
 * a rating is the write that has to survive a car park, and it still does.
 */
export async function createPerson(person) {
  // Saved again after an attempt nobody answered: it may have arrived all the same. What was
  // changed in the form since is then a change to that person.
  if (unheard !== null && unheard.sent.name === person.name && unheard.sent.role === person.role) {
    const { sent, before } = unheard;
    const there = (await listPeople()).find((p) => !before.has(p.id)
      && Object.keys(sent).every((key) => JSON.stringify(p[key]) === JSON.stringify(sent[key])));
    const answer = there && await updatePerson(there.id, person);
    unheard = null;
    if (answer) return answer;
  }
  try {
    return await request("POST", "/api/people", person);
  } catch (err) {
    if (unreached(err)) unheard = { sent: person, before: knownPeople };
    throw err;
  }
}

/** The person whose saving was cut off, as they were sent, and who was on the roster before. */
let unheard = null;

/** Everybody on the roster when it was last read: one of them is not who was being added. */
let knownPeople = new Set();

export const updatePerson = (id, patch) => request("PATCH", `/api/people/${id}`, patch);

export const deletePerson = (id) => request("DELETE", `/api/people/${id}`);

/**
 * Devices ("Geräte"): tablets that browse as this account. Online only, never queued — a
 * pairing code is worth something for fifteen minutes, and a removal must happen now or visibly
 * not at all. `addDevice` and `repairDevice` answer the code once; nothing can fetch it again.
 */
export const listDevices = () => request("GET", "/api/devices");

export const addDevice = (name) => request("POST", "/api/devices", { name });

export const repairDevice = (id) => request("POST", `/api/devices/${id}/pairing`);

export const removeDevice = (id) => request("DELETE", `/api/devices/${id}`);

/**
 * Writes a fact the family established on the ground, with authority `human`.
 *
 * `null` is a legitimate value here and is how an answer is taken back: the field returns
 * to unknown, which is the correct state for something nobody has checked (ADR 0002).
 */
export const patchFacts = (id, fields) =>
  durableWrite("PATCH", `/api/outings/${id}/facts`, fields, "Antwort", { typed: true });

// ── the shared household (`src/api/household.ts`) ──────────────────────────────────
// A signed-in person only: a device session is refused all of these.

export const getHousehold = () => request("GET", "/api/household");

export const createInvite = () => request("POST", "/api/household/invites", {});

export const withdrawInvite = (id) => request("DELETE", `/api/household/invites/${id}`);

/** The code travels in the body only, never in the path or the query. */
export const previewInvite = (code) => request("POST", "/api/household/invite/preview", { code });

export const joinHousehold = (code) => request("POST", "/api/household/join", { code, confirm: true });

export const leaveHousehold = () => request("POST", "/api/household/leave", {});

export const removeMember = (userId) => request("DELETE", `/api/household/members/${userId}`);

export const createAssistKey = (name) => request("POST", "/api/household/assist-keys", { name });

export const revokeAssistKey = (id) => request("DELETE", `/api/household/assist-keys/${id}`);

// ── photo uploads (`src/core/submissions.ts`) ─────────────────────────────────────
// A Google-signed-in person only: a guest is answered `401 {reason:"guest"}` and a paired
// device 403. Online only, never queued — a photograph is megabytes, and the consent ticked
// with it belongs to that moment, not to a replay an hour later.

/**
 * Sends one picture: `blob` as the raw body, the rest in the query. Answers `{id, status}`.
 *
 * `onProgress(fraction)` gets 0…1 while the bytes go out. Only XMLHttpRequest can report an
 * upload's progress, so it is used when there is a listener and the browser has one; otherwise
 * plain fetch. A refusal comes back as an ApiError carrying the server's `reason`. `signal`
 * cancels the upload (the sheet closed); that rejects with `aborted` set.
 */
export async function uploadPhoto(outingId, blob, { licence, author, own, people }, onProgress, signal) {
  if (guestSession()) {
    throw new ApiError("Fotos beitragen geht nur mit Google-Anmeldung.", { status: 401, reason: "guest" });
  }
  const path = `/api/outings/${outingId}/photos?${qs({
    licence, author, own: own === true ? "1" : null, people: people === true ? "1" : null,
  })}`;
  const type = blob?.type || "image/jpeg";
  const { status, text } = onProgress && typeof XMLHttpRequest !== "undefined"
    ? await sendWithProgress(path, blob, type, onProgress, signal)
    : await fetch(path, { method: "POST", headers: { "content-type": type }, body: blob, signal })
      .then(async (res) => ({ status: res.status, text: await res.text() }), () => {
        throw signal?.aborted ? aborted() : new ApiError("Keine Verbindung.", { offline: true });
      });
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  if (status < 200 || status > 299) {
    throw new ApiError(errorText(status, payload), {
      status,
      unsupported: status === 404 && !payload?.reason,
      reason: typeof payload?.reason === "string" ? payload.reason : null,
    });
  }
  return payload;
}

const aborted = () => Object.assign(new ApiError("Abgebrochen."), { aborted: true });

function sendWithProgress(path, blob, type, onProgress, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(aborted()); return; }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.setRequestHeader("content-type", type);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new ApiError("Keine Verbindung.", { offline: true }));
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => reject(aborted());
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

/** This account's own uploads, any status: `[{id, outing_id, outing_name, status, created_at, reject_reason}]`. */
export const myPhotos = () => request("GET", "/api/photos/mine");

/** Takes back one of this account's uploads while it still waits for review. */
export const withdrawPhoto = (id) => request("DELETE", `/api/photos/${id}`);

/** Owner only: the uploads waiting for review, oldest first. */
export const pendingPhotos = () => request("GET", "/api/photos/pending");

/** Owner only: publishes the upload as a `community` picture; `{image_id}`. */
export const approvePhoto = (id) => request("POST", `/api/photos/${id}/approve`, {});

/** Owner only: refuses the upload and deletes its file; the reason is shown to the uploader. */
export const rejectPhoto = (id, reason) =>
  request("POST", `/api/photos/${id}/reject`, reason ? { reason } : {});
