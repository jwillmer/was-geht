/**
 * The stack behind "Wohin heute?": which cards are in it, and what has been decided.
 *
 * No drawing here (that is heute.js), so its rules can be tested without a browser.
 */

import * as api from "./api.js";
import { budgetCap, dayDiff, withinBudget } from "./format.js";
import { onPlaceChanged, setup, stackFilter } from "./state.js";

/**
 * How many events the deck will hold in front. A deck that opens with twenty cards of things
 * with a date has stopped answering "was geht heute". Six is a glance.
 */
const EVENT_SLOTS = 6;

/**
 * A week holds today, tomorrow and the weekend, whatever day it is; `isSoon` picks from it. The
 * list comes in order of start, so a short one would end before the weekend. 200 is the most a
 * guest is given.
 */
const EVENT_ASK = { withinDays: 7, limit: 200 };

export const isEvent = (card) => card?.kind === "event";

/**
 * Whether a Termin answers "Wohin heute?": it is on today, tomorrow, or at this week's weekend,
 * also when it begins before that (Friday to Sunday, asked on a Wednesday).
 * Everything later is in the calendar, which is where somebody planning ahead looks.
 */
export function isSoon(ev, now = new Date()) {
  const first = dayDiff(ev.next_occurrence, now);
  if (first === null || first < 0) return false;
  const last = Math.max(first, dayDiff(ev.end_day, now) ?? first);
  const sunday = (7 - now.getDay()) % 7;
  return first <= 1 || (first <= sunday && last >= sunday - 1);
}

/** A Termin that is off, moved or gone from its calendar is news for a bell, never a tip. */
const isOn = (ev) => !ev.cancelled && !ev.postponed && !ev.withdrawn;
const refOf = (card) => (isEvent(card) ? `e${card.id}` : `o${card.id}`);

export const deck = {
  /** The cards still to be decided on, top first. */
  list: [],
  /** How many were decided on. Those leave `list`, so only this can make the counter climb. */
  seen: 0,
  /** What was decided for which card ("weg" | "ja"), so a refetch does not deal it again. */
  decided: new Map(),
  key: null,
  /** The same settings, but the cards may be out of date: ask again before the next look. */
  stale: false,
  total: 0,
  /** How many of the decided ones no longer match ("weg"), and so left `total`. */
  removed: 0,
  /** The server has matches that are not in hand yet. */
  more: false,
  /** The events could not be asked for: said on the deck, or it would read as "keine". */
  eventsFailed: false,
};

const filterKey = () => JSON.stringify([stackFilter(), setup.budget]);

/**
 * The first page of the stack, ordered.
 *
 * With "Entdecken" chosen the ordering is inverted against every recommender instinct:
 * least-endorsed first, because the unknown is the product and the well-documented places
 * are the ones the family already knows about.
 */
export async function fetchStack() {
  const filter = stackFilter();
  let eventsFailed = false;
  // In parallel, and the events may fail alone: a stack with nothing in front of it is a worse
  // answer than one with, but it is still an answer.
  const [{ items, total }, ahead] = await Promise.all([
    api.listOutings(filter),
    api.listEvents({ maxDriveMinutes: filter.maxDriveMinutes, ...EVENT_ASK })
      .catch(() => { eventsFailed = true; return []; }),
  ]);

  const cap = budgetCap(setup.budget);
  const list = arrange(items);
  const events = ahead.filter((ev) => isSoon(ev) && isOn(ev));

  // SPLICED IN FRONT, not merged into the sort above. An event is ranked on how soon it is
  // and an outing on how good it is; interleaving them would need one comparison that answers
  // both, and there isn't one. "Nur Bekanntes" is asking for places the family has been to,
  // which no event can be, so the front of the deck is empty then.
  //
  // Standing in front of the stack is not standing outside the filter. The ring is already
  // applied server-side (`maxDriveMinutes` above, and "Zwei Stunden" is folded into it by
  // `stackFilter`), and the budget is applied here for the same reason it is applied to the
  // places: only this side knows that an event with no fee recorded is UNKNOWN, not free.
  //
  // The wishes and "kühle Orte" deliberately do NOT filter events, and that is not an
  // oversight. An event card carries no payoff tags and no shade fact — 25 of the 32 upcoming
  // Termine have no outing behind them to borrow either from. A rule that cannot tell a
  // Wasser-Termin from a Wald-Termin must decline to judge both rather than delete both.
  const front = setup.novelty === "bekannt" ? [] : events.filter((ev) => withinBudget(ev, cap)).slice(0, EVENT_SLOTS);

  // What the counter is allowed to claim. Without a cap the server's total is the whole
  // matching set. With one, only the page we hold has been priced, so the number is a floor
  // and the wording has to say which of the two it is rather than passing a page off as a total.
  const capped = cap !== null;
  return {
    list: [...front, ...list],
    count: (capped ? list.length : total) + front.length,
    more: total > items.length,
    eventsFailed,
    note: [
      capped && total > items.length ? `Auf den Preis geprüft sind erst ${items.length} von ${total} Orten.` : null,
      capped && events.some((ev) => !withinBudget(ev, cap)) ? "Termine ohne Preisangabe fehlen hier." : null,
    ].filter(Boolean).join(" ") || null,
  };
}

/**
 * One page of places as they go into the stack: over the budget out, then ranked.
 *
 * The budget cap is applied here rather than on the server. `/api/outings` has no price
 * filter, and giving it one would mean deciding server-side what an absent fee means — which
 * is exactly the judgement that differs between a place and an event (see `costOf`). So the
 * rule stays in one place: a place with no fee recorded is free and survives every cap; a
 * place whose source says "kostenpflichtig" without an amount cannot be shown to be under one
 * and does not.
 */
function arrange(items) {
  const cap = budgetCap(setup.budget);
  const discover = setup.wishes.includes("entdecken");
  const byDrive = (a, b) => (a.drive_minutes ?? 999) - (b.drive_minutes ?? 999);
  return items.filter((o) => cap === null || withinBudget(o, cap)).sort((a, b) => (discover
    ? (a.endorsement || 0) - (b.endorsement || 0)
    : (b.endorsement || 0) - (a.endorsement || 0)) || byDrive(a, b));
}

export async function ensureDeck() {
  const key = filterKey();
  const same = deck.key === key;
  if (same && !deck.stale) return;
  let page;
  try {
    page = await fetchStack();
  } catch (err) {
    // The cards in hand already had every change made here applied to them.
    if (same && deck.list.length) return;
    throw err;
  }
  if (!same) {
    deck.seen = 0;
    deck.removed = 0;
    deck.decided.clear();
  }
  deck.key = key;
  deck.stale = false;
  deck.list = page.list.filter((card) => !deck.decided.has(refOf(card)));
  // A place laid aside is not in the server's count any more; a Termin laid aside still is.
  deck.total = page.count - page.list.filter((card) => deck.decided.get(refOf(card)) === "weg").length;
  deck.more = page.more;
  deck.eventsFailed = page.eventsFailed;
}

/** A new search: the stack is dealt from the start, decided cards included. */
export function invalidateDeck() {
  deck.key = null;
}

/** The same search, asked again before the next look; what was decided stays decided. */
export function refreshDeck() {
  deck.stale = true;
}

/** The card is decided on and leaves the stack. */
export function decide(card, how) {
  deck.list = deck.list.filter((c) => c !== card);
  deck.decided.set(refOf(card), how);
  deck.seen += 1;
  // Laid aside, it no longer matches; taken, it still does.
  if (how === "weg") {
    deck.total = Math.max(0, deck.total - 1);
    deck.removed += 1;
  }
}

/**
 * "Vorschlag 3 von 180", over the whole stack and not only the page in hand. With a budget the
 * end is not known until every page has been priced, so then it is only "Vorschlag 3".
 */
export function position() {
  const at = `Vorschlag ${deck.seen + 1}`;
  if (!deck.more) return `${at} von ${deck.seen + deck.list.length}`;
  return budgetCap(setup.budget) === null ? `${at} von ${deck.total + deck.removed}` : at;
}

let loading = null;

/**
 * Adds the next matches to the stack. Resolves once there are some or the server has no more.
 *
 * Read from the start every time rather than from where the last page ended: a place laid aside
 * no longer matches, which moves every later one forward, and an offset would skip that many.
 */
export function loadMore() {
  if (!loading) loading = nextCards().finally(() => { loading = null; });
  return loading;
}

async function nextCards() {
  const { key } = deck;
  const held = new Set(deck.list.map(refOf));
  let offset = 0;
  for (;;) {
    const { items, total } = await api.listOutings({ ...stackFilter(), offset });
    // Another search meanwhile: these cards answer a question nobody is asking any more.
    if (deck.key !== key || filterKey() !== key) return;
    offset += items.length;
    deck.more = items.length > 0 && offset < total;
    const fresh = arrange(items.filter((o) => !deck.decided.has(refOf(o)) && !held.has(refOf(o))));
    if (fresh.length) {
      deck.list = [...deck.list, ...fresh];
      // With a budget only what is loaded has been priced, so the count grows with it.
      if (budgetCap(setup.budget) !== null) deck.total += fresh.length;
      return;
    }
    if (!deck.more) return;
  }
}

onPlaceChanged((id, { kind }) => {
  if (id === null) {
    for (const [ref, how] of deck.decided) if (how === "weg") deck.decided.delete(ref);
    deck.removed = 0;
    deck.stale = true;
    return;
  }
  const ref = `o${id}`;
  if (kind === "hidden" || kind === "snoozed" || (kind === "visited" && setup.novelty === "neu")) {
    if (deck.list.some((c) => refOf(c) === ref)) {
      deck.list = deck.list.filter((c) => refOf(c) !== ref);
      deck.total = Math.max(0, deck.total - 1);
    }
    deck.decided.set(ref, "weg");
    return;
  }
  if (kind === "back") deck.decided.delete(ref);
  if (kind !== "favourite") deck.stale = true;
});
