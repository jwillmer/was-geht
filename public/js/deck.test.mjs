import test from "node:test";
import assert from "node:assert/strict";

/**
 * What the stack, the lists and the map show after a place changed, over a small stand-in for
 * the server: it keeps snoozes and hidden places, and hands out `PAGE` places at a time.
 */

const PAGE = 5;
const stored = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  writable: true,
  value: {
    getItem: (k) => stored.get(k) ?? null,
    setItem: (k, v) => stored.set(k, String(v)),
    removeItem: (k) => stored.delete(k),
  },
});

const api = await import("./api.js");
const { clear: clearGuest } = await import("./guest.js");
const state = await import("./state.js");
const { decide, deck, ensureDeck, fetchStack, invalidateDeck, isSoon, loadMore, position } = await import("./deck.js");

function server(t, { places = 12, events = [], guest = false } = {}) {
  const all = Array.from({ length: places }, (_, i) => ({
    id: i + 1, slug: `ort-${i + 1}`, name: `Ort ${i + 1}`, drive_minutes: i, endorsement: 0, visits: 0, snoozed_until: null,
  }));
  const world = { all, hidden: new Set(), snoozed: new Set(), calls: [], down: false, eventsDown: false };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, searchParams: q } = new URL(String(url), "http://x");
    world.calls.push(`${init.method} ${pathname}`);
    if (world.down) throw new TypeError("offline");
    if (pathname === "/api/outings") {
      const exclude = new Set((q.get("exclude") ?? "").split(",").map(Number));
      const hits = world.all.filter((o) => !world.hidden.has(o.id) && !exclude.has(o.id)
        && (q.get("snoozed") === "1" || !world.snoozed.has(o.id))
        && (q.get("indoor") !== "1" || o.indoor === 1)
        && (q.get("unvisited") !== "1" || !o.visits) && (q.get("visited") !== "1" || o.visits > 0));
      const at = Number(q.get("offset") ?? 0);
      return json({
        total: hits.length,
        items: hits.slice(at, at + PAGE).map((o) => ({ ...o, snoozed_until: world.snoozed.has(o.id) ? "2999-01-01" : null })),
      });
    }
    if (pathname === "/api/events") return world.eventsDown ? json({ error: "kaputt" }, 500) : json({ items: events });
    if (pathname === "/api/bookmarks") return json({ items: world.marks ?? [] });
    if (/^\/api\/events\/\d+\/bookmark$/.test(pathname)) return json({ ok: true });
    if (pathname === "/api/auswahl") {
      return json({ items: q.get("ids").split(",").map((ref) => {
        const card = world.all.find((o) => `o${o.id}` === ref);
        return card ? { ref, kind: "outing", card } : { ref, missing: true };
      }) });
    }
    if (pathname === "/api/discarded") {
      return json({ items: [
        { id: 900, name: "Bushaltestelle", reason: "not_an_outing", permanent: 1, note: "anchor tagged highway=bus_stop", own: false },
        ...[...world.hidden].map((id) => ({ id, name: `Ort ${id}`, reason: "too_far", permanent: 0, note: "zu viele Treppen", own: true })),
      ] });
    }
    const [, id, verb] = /^\/api\/outings\/(\d+)\/(\w+)$/.exec(pathname) ?? [];
    if (verb === "snooze") world.snoozed.add(Number(id));
    else if (verb === "unsnooze") world.snoozed.delete(Number(id));
    else if (verb === "discard") world.hidden.add(Number(id));
    else if (verb === "undiscard") world.hidden.delete(Number(id));
    else if (pathname === "/api/visits") world.all.find((o) => o.id === JSON.parse(init.body).outingId).visits += 1;
    else return json({ error: `no ${pathname}` }, 404);
    return json({ ok: true });
  });

  stored.clear();
  clearGuest();
  api.setGuestSession(guest);
  t.after(() => api.setGuestSession(false));
  state.resetSetup();
  state.setSetup({ wishes: [] });
  state.invalidateCorpus();
  invalidateDeck();
  return world;
}

const ids = () => deck.list.map((c) => (c.kind === "event" ? `e${c.id}` : c.id));

/** Hidden, snoozed, visited and brought back, for a member and for a guest alike. */
const WRITES = [
  ["hidden", async (id) => { await api.discard(id, "too_far"); state.placeChanged(id, { kind: "hidden" }); }, false],
  ["laid aside", (id) => state.snoozePlace(id), true],
  ["visited, with „nur Neues“", async (id) => { await api.addVisit({ outingId: id }); state.placeChanged(id, { kind: "visited" }); }, true],
];
for (const guest of [false, true]) {
  for (const [what, write, onMap] of WRITES) {
    test(`a place that was ${what} leaves the stack at once (${guest ? "guest" : "member"})`, async (t) => {
      server(t, { guest });
      await ensureDeck();
      await state.corpus();
      assert.equal(ids()[0], 1);
      await write(1);
      assert.ok(!ids().includes(1), "gone without asking the server again");
      await ensureDeck();
      assert.ok(!ids().includes(1));
      const onMapNow = (await state.corpus()).items.find((o) => o.id === 1);
      assert.equal(Boolean(onMapNow), onMap);
      if (what === "laid aside") assert.ok(onMapNow.snoozed_until, "the pin turns grey");
      if (what.startsWith("visited")) assert.equal(onMapNow.visits, 1);
    });
  }

  test(`a place fetched back is in the stack and on the map again (${guest ? "guest" : "member"})`, async (t) => {
    server(t, { guest });
    await ensureDeck();
    decide(deck.list[0], "weg");
    await state.snoozePlace(1);
    await api.discard(2, "too_far");
    state.placeChanged(2, { kind: "hidden" });
    await state.corpus();

    assert.deepEqual((await api.listSnoozed()).map((o) => o.id), [1]);
    assert.deepEqual((await api.listDiscarded()).map((d) => d.name), ["Ort 2"], "and none of the places the pipeline sorted out");

    await api.unsnooze(1);
    state.placeChanged(1, { kind: "back" });
    await api.undiscard(2);
    state.placeChanged(2, { kind: "back" });
    await ensureDeck();
    assert.ok(ids().includes(1) && ids().includes(2));
    const { items } = await state.corpus();
    assert.equal(items.find((o) => o.id === 1).snoozed_until, null);
    assert.ok(items.some((o) => o.id === 2));
  });
}

test("a visit taken back puts the place in the stack again, and off „war ich schon“", async (t) => {
  server(t, { guest: true });
  state.setSetup({ novelty: "neu" });
  await ensureDeck();
  await state.corpus();
  const { id, clientRef } = await api.addVisit({ outingId: 1 });
  state.placeChanged(1, { kind: "visited", on: "2026-12-05" });
  assert.ok(!ids().includes(1));
  await api.removeVisit({ id, clientRef, outingId: 1 });
  state.placeChanged(1, { kind: "unvisited" });
  await ensureDeck();
  assert.ok(ids().includes(1));
  const { visits, last_visit } = (await state.corpus()).items.find((o) => o.id === 1);
  assert.deepEqual([visits, last_visit], [0, null]);
});

test("a visit entered and taken back with no signal is not counted while something else still waits", async (t) => {
  const world = server(t);
  await state.corpus();
  world.down = true;
  const { clientRef } = await api.addVisit({ outingId: 1 });
  state.placeChanged(1, { kind: "visited", on: "2026-12-05", clientRef, queued: true });
  await state.snoozePlace(2);
  await api.removeVisit({ clientRef, outingId: 1 });
  state.placeChanged(1, { kind: "unvisited", clientRef, queued: false });
  world.down = false;
  state.invalidateCorpus();
  const { items } = await state.corpus();
  assert.equal(items.find((o) => o.id === 1).visits, 0);
  assert.ok(items.find((o) => o.id === 2).snoozed_until, "still waiting to be sent");
  api.dropOutbox();
});

test("a guest finds a laid-aside place that is not among the nearest", async (t) => {
  server(t, { places: 40, guest: true });
  await state.snoozePlace(33);
  assert.deepEqual((await api.listSnoozed()).map((o) => o.name), ["Ort 33"]);
});

test("„Nur Bekanntes“ finds a known place beyond the first page", async (t) => {
  for (const guest of [false, true]) {
    server(t, { places: 40, guest });
    await api.addVisit({ outingId: 33 });
    state.setSetup({ novelty: "bekannt" });
    await ensureDeck();
    assert.deepEqual([ids(), deck.total], [[33], 1]);
  }
});

test("the stack goes on until every match was seen, and skips none", async (t) => {
  server(t, { places: 12 });
  await ensureDeck();
  const seen = [];
  while (deck.list.length || deck.more) {
    if (!deck.list.length) { await loadMore(); continue; }
    const card = deck.list[0];
    seen.push(card.id);
    decide(card, card.id % 3 ? "weg" : "ja");
    if (card.id % 3) await state.snoozePlace(card.id);
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1), "each once");
  assert.equal(deck.seen, 12);
});

test("with a budget the wish page and the stack give one number, and it is the end of the stack", async (t) => {
  for (const guest of [false, true]) {
    const world = server(t, { places: 23, guest });
    for (const o of world.all) o.admission = o.id % 2 ? "free" : "usually_charged";
    state.setSetup({ budget: "frei" });
    const { count } = await fetchStack();
    await ensureDeck();
    assert.equal(count, 12);
    assert.equal(position(), "Vorschlag 1 von 12");
    let seen = 0;
    while (deck.list.length || deck.more) {
      if (!deck.list.length) { await loadMore(); continue; }
      assert.equal(position(), `Vorschlag ${seen + 1} von 12`);
      decide(deck.list[0], "ja");
      seen += 1;
    }
    assert.equal(seen, count);
  }
});

test("„Bei Regen“ asks for recorded facts, and a Termin has none", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-02T10:00:00") });
  const world = server(t, { events: [{ kind: "event", id: 7, title: "Markt", next_occurrence: "2026-09-02" }] });
  world.all[3].indoor = 1;
  state.setSetup({ rain: true });
  assert.equal((await fetchStack()).count, 1);
  await ensureDeck();
  assert.deepEqual(ids(), [4]);
});

test("„Kühle Orte“, left on in summer, does not narrow a winter day", (t) => {
  t.after(() => state.resetSetup());
  state.resetSetup();
  state.setSetup({ cool: true });
  for (const [day, cool] of [["2026-05-01", true], ["2026-09-30", true], ["2026-04-30", undefined], ["2026-12-26", undefined]]) {
    assert.equal(state.stackFilter(new Date(`${day}T12:00:00`)).cool, cool, day);
  }
});

test("coming back to the stack deals no card a second time, a new search does", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-02T10:00:00") });
  server(t, { events: [{ kind: "event", id: 7, title: "Markt", next_occurrence: "2026-09-02" }] });
  await ensureDeck();
  decide(deck.list[0], "weg"); // the event: nothing on the server says it was seen
  decide(deck.list[0], "ja");
  state.placeChanged(4, { kind: "visited" });
  state.placeChanged(5, { kind: "facts" });
  await ensureDeck();
  assert.ok(!ids().includes("e7") && !ids().includes(1));
  assert.equal(deck.seen, 2);
  invalidateDeck();
  await ensureDeck();
  assert.deepEqual([ids()[0], deck.seen], ["e7", 0]);
});

test("a Termin is a suggestion today, tomorrow and at this week's weekend", () => {
  for (const [now, days] of [
    ["2026-09-02", ["2026-09-02", "2026-09-03", "2026-09-05", "2026-09-06"]], // Wednesday
    ["2026-09-04", ["2026-09-04", "2026-09-05", "2026-09-06"]], // Friday
    ["2026-09-06", ["2026-09-06", "2026-09-07"]], // Sunday: not the weekend six days away
  ]) {
    const around = Array.from({ length: 13 }, (_, i) => `2026-09-${String(i + 1).padStart(2, "0")}`);
    assert.deepEqual(
      around.filter((day) => isSoon({ next_occurrence: day }, new Date(`${now}T22:30:00`))), days, now);
  }
  const wednesday = new Date("2026-09-02T10:00:00");
  for (const [from, to, soon] of [["2026-09-04", "2026-09-06", true], ["2026-09-04", "2026-09-04", false], ["2026-09-07", "2026-09-13", false]]) {
    assert.equal(isSoon({ next_occurrence: from, end_day: to }, wednesday), soon, `${from} to ${to}`);
  }
});

test("a Termin that is off, moved, gone or too far ahead is no card, and takes no place from one that is on", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-02T10:00:00") });
  const on = { kind: "event", next_occurrence: "2026-09-02" };
  server(t, { events: [
    { ...on, id: 1, cancelled: true }, { ...on, id: 2, postponed: true }, { ...on, id: 3, withdrawn: true },
    { ...on, id: 4, next_occurrence: "2026-09-04" }, { ...on, id: 5 }, { ...on, id: 6, next_occurrence: "2026-09-05" },
  ] });
  await ensureDeck();
  assert.deepEqual(ids().filter((id) => String(id).startsWith("e")), ["e5", "e6"]);
});

test("the counter runs to the whole number of matches, not to the page in hand", async (t) => {
  server(t, { places: 12 });
  await ensureDeck();
  assert.equal(position(), "Vorschlag 1 von 12");
  for (let n = 1; n <= 12; n += 1) {
    if (!deck.list.length) await loadMore();
    assert.equal(position(), `Vorschlag ${n} von 12`);
    const card = deck.list[0];
    decide(card, n % 2 ? "weg" : "ja");
    if (n % 2) await state.snoozePlace(card.id);
  }
});

test("events that could not be loaded are said to be missing; the places still come", async (t) => {
  const world = server(t);
  world.eventsDown = true;
  await ensureDeck();
  assert.equal(deck.eventsFailed, true);
  assert.equal(ids()[0], 1);
});

test("with no signal a change made here still shows, and the map asks again once it can", async (t) => {
  const world = server(t);
  await state.corpus();
  world.down = true;
  await api.addVisit({ outingId: 3 });
  state.placeChanged(3, { kind: "visited", queued: true });
  await state.snoozePlace(4);
  const offline = await state.corpus();
  assert.equal(offline.stale, true);
  assert.equal(offline.items.find((o) => o.id === 3).visits, 1);
  assert.ok(offline.items.find((o) => o.id === 4).snoozed_until);

  world.down = false;
  await api.flushOutbox();
  const online = await state.corpus();
  assert.equal(online.stale, false);
  assert.equal(online.items.find((o) => o.id === 3).visits, 1, "counted once");
  assert.equal(online.items.length, 12);
});

test("a stored copy of the map is replaced as soon as the server answers again", async (t) => {
  const world = server(t);
  await state.corpus();
  const copy = stored.get("wg.corpus.v1");
  state.invalidateCorpus();
  stored.set("wg.corpus.v1", copy);
  world.down = true;
  assert.equal((await state.corpus()).stale, true);
  world.down = false;
  assert.equal((await state.corpus()).stale, false);
});

test("two callers share one load of the map", async (t) => {
  const world = server(t);
  await Promise.all([state.corpus(), state.corpus()]);
  assert.equal(world.calls.filter((c) => c === "GET /api/outings").length, 3, "12 places, 5 at a time");
});

test("a bell set with no signal is not taken off again by an older answer of the server", async (t) => {
  const world = server(t);
  world.down = true;
  state.toggleMark({ id: 7, title: "Markt" });
  await new Promise((done) => setImmediate(done));
  world.down = false;
  world.marks = [];
  await state.refreshMarks();
  assert.equal(state.isMarked(7), true);
  await api.flushOutbox();
  await state.refreshMarks();
  assert.equal(state.isMarked(7), false, "once it was sent, the server's list counts");
});

test("a roster that could not be read is not an empty household", async (t) => {
  const world = server(t);
  world.down = true;
  assert.deepEqual(await state.people({ force: true }), []);
  assert.equal(state.cache.people, null);
});

test("a calendar that cannot be read is a failure under the bell, and does not use up the news", async (t) => {
  const { notifications } = await import("./notifs.js");
  const events = [{ id: 1, title: "Markt" }];
  const world = server(t, { events });
  await notifications({ force: true }); // what is known from now on
  events.push({ id: 2, title: "Fest" });
  world.eventsDown = true;
  await assert.rejects(notifications({ force: true }));
  world.eventsDown = false;
  assert.deepEqual((await notifications({ force: true })).map((n) => n.title), ["Neu im Kalender: Fest"]);
});

test("on a connection that hangs, the places in hand are shown, and the page hears of the newer ones", async (t) => {
  const world = server(t);
  await state.corpus();
  state.placeChanged(3, { kind: "visited" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = globalThis.fetch;
  let go;
  const held = new Promise((resolve) => { go = resolve; });
  globalThis.fetch = async (...args) => { await held; return answer(...args); };
  t.after(() => { state.onCorpusArrived(() => {}); });
  const arrived = new Promise((resolve) => { state.onCorpusArrived(resolve); });

  const shown = state.corpus();
  t.mock.timers.tick(800);
  assert.equal((await shown).items.find((o) => o.id === 3).visits, 1);
  world.all[0].name = "Neu";
  go();
  await arrived;
  assert.equal((await state.corpus()).items[0].name, "Neu");
  globalThis.fetch = answer;
});

test("a guest's star stays on when the page is drawn again", async (t) => {
  server(t, { guest: true });
  const outing = { id: 1, favourite: false };
  await state.setFavourite(outing, true);
  assert.equal(await state.isFavourite(outing), true);
});
