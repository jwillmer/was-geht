import test from "node:test";
import assert from "node:assert/strict";

/**
 * state.js reads localStorage when it loads, so each test installs a browser first and then
 * imports a fresh copy of the module (a new query string is a new module instance).
 */

let fresh = 0;

function browser(t, stored = {}, answer = () => assert.fail("unexpected request")) {
  const store = new Map(Object.entries(stored).map(([k, v]) => [k, JSON.stringify(v)]));
  const fake = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true, writable: true });
  const reloads = [];
  globalThis.location = { reload: () => reloads.push(1) };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, { method = "GET" } = {}) => {
    calls.push(String(url));
    return new Response(JSON.stringify(await answer(String(url), method)), { status: 200 });
  });
  t.after(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
    delete globalThis.location;
  });
  return { store, calls, reloads, load: () => import(`./state.js?fresh=${(fresh += 1)}`) };
}

const ROSTER = {
  people: [
    { id: 1, name: "Anna", role: "adult", guest: 0 },
    { id: 2, name: "Ben", role: "kid", guest: 0 },
    { id: 3, name: "Oma", role: "adult", guest: 1 },
  ],
};

test("the default names nobody: no child's name ships in the code", async (t) => {
  const { load } = browser(t);
  const state = await load();
  assert.deepEqual(state.DEFAULT_SETUP.present, []);
});

test("a fresh install selects the whole household, guests left out", async (t) => {
  const { load } = browser(t, {}, () => ROSTER);
  const state = await load();
  await state.people();
  assert.deepEqual(state.setup.present, [1, 2]);
});

test("a phone that stored the old hand-written names keeps them, matched by name", async (t) => {
  const { load, store } = browser(t, { "wg.setup.v1": { present: ["erwachsene", "ben"] } }, () => ROSTER);
  const state = await load();
  await state.people();
  assert.deepEqual(state.setup.present, [2]);
  assert.deepEqual(JSON.parse(store.get("wg.setup.v1")).present, [2]);
});

test("old names that match nobody select everyone rather than no one", async (t) => {
  const { load } = browser(t, { "wg.setup.v1": { present: ["erwachsene", "zoe"] } }, () => ROSTER);
  const state = await load();
  await state.people();
  assert.deepEqual(state.setup.present, [1, 2]);
});

test("nobody chosen on purpose stays nobody; a reset brings everyone back", async (t) => {
  const { load } = browser(t, {}, () => ROSTER);
  const state = await load();
  await state.people();
  state.setSetup({ present: [] });
  assert.equal(state.setup.presentChosen, true);
  await state.people({ force: true });
  assert.deepEqual(state.setup.present, []);
  state.resetSetup();
  assert.deepEqual(state.setup.present, [1, 2]);
});

const MIRRORS = {
  "wg.people.v1": [{ id: 1, name: "Anna" }],
  "wg.collections.v1": { 4: [12] },
  "wg.marked.v1": [{ id: 5 }],
  "wg.discarded.v1": [{ id: 7 }],
  "wg.outbox.v1": [{ method: "POST", path: "/api/visits" }],
  "wg.corpus.v1": { at: 1, items: [{ id: 12, visits: 3 }] },
  "wg.guest.v1": { importId: "g-1", favourites: [12] },
  "wg.setup.v1": { ring: 25 },
};

test("signing out wipes the account's mirrors and outbox, never the guest store", async (t) => {
  const { load, store } = browser(t, { ...MIRRORS, "wg.viewer.v1": { kind: "user" } });
  const state = await load();
  state.forgetAccount();
  for (const key of ["wg.people.v1", "wg.collections.v1", "wg.marked.v1", "wg.discarded.v1", "wg.outbox.v1", "wg.corpus.v1"]) {
    assert.equal(store.has(key), false, `${key} is wiped`);
  }
  assert.ok(store.has("wg.guest.v1"), "the guest store stays");
  assert.ok(store.has("wg.setup.v1"), "the day's setup is this phone's and stays");
});

test("a session that ended elsewhere is noticed at boot: mirrors wiped, page reloaded, now a guest", async (t) => {
  const { load, store, reloads } = browser(t, { ...MIRRORS, "wg.viewer.v1": { kind: "user" } }, (url) => {
    if (url === "/auth/me") return { mode: "google", public: true, viewer: null, householdMembers: null };
    return ROSTER;
  });
  const state = await load();
  const api = await import("./api.js");
  await state.loadViewer();
  assert.equal(reloads.length, 1);
  assert.equal(store.has("wg.people.v1"), false);
  assert.equal(store.has("wg.outbox.v1"), false);
  assert.ok(store.has("wg.guest.v1"));
  assert.equal(api.guestSession(), true);
  t.after(() => api.setGuestSession(false));
});

// The browser guest store is made on first use and keeps the storage it found; no earlier test
// in this file makes a guest call, so it is made here, over this test's browser.
test("a guest's roster comes from the guest store, not the server, and is not mirrored", async (t) => {
  const { load, store, calls } = browser(t, {
    "wg.guestsession.v1": true,
    "wg.guest.v1": { importId: "g-1", people: [{ id: -1, name: "Mia", role: "kid", bornYear: 2022, guest: 0, likes: [], sortOrder: 1 }] },
  });
  const state = await load();
  const api = await import("./api.js");
  t.after(() => api.setGuestSession(false));
  assert.equal(api.guestSession(), true, "the mirror makes an offline boot a guest too");
  const roster = await state.people();
  assert.deepEqual(roster.map((p) => p.name), ["Mia"]);
  assert.deepEqual(calls, []);
  assert.equal(store.has("wg.people.v1"), false);
});

test("a signed-in boot changes nothing about the guest flag or the mirrors", async (t) => {
  const { load, store, reloads } = browser(t, { ...MIRRORS, "wg.viewer.v1": { kind: "user" } }, () => (
    { mode: "google", public: true, viewer: { kind: "user", householdId: null } }
  ));
  const state = await load();
  const api = await import("./api.js");
  await state.loadViewer();
  assert.equal(api.guestSession(), false);
  assert.equal(reloads.length, 0);
  assert.ok(store.has("wg.people.v1"));
  assert.ok(store.has("wg.outbox.v1"));
});

test("an empty choice stored before this change stays a choice", async (t) => {
  const { load } = browser(t, { "wg.setup.v1": { present: [] } }, () => ROSTER);
  const state = await load();
  await state.people();
  assert.deepEqual(state.setup.present, []);
});

test("a removed tablet on a public server drops the household's mirrors and says what it lost", async (t) => {
  const { load, store, reloads } = browser(t, {
    ...MIRRORS, "wg.viewer.v1": { kind: "device", deviceName: "Küche" }, "wg.household.v1": { id: 4, members: 2 },
  }, () => ({ mode: "google", public: true, viewer: null }));
  const state = await load();
  const api = await import("./api.js");
  t.after(() => api.setGuestSession(false));
  await state.loadViewer();
  assert.equal(reloads.length, 1);
  assert.equal(store.has("wg.collections.v1"), false);
  assert.equal(JSON.parse(store.get("wg.household.dropped.v1")), 1, "the parked write is counted for the toast");
  assert.deepEqual(JSON.parse(store.get("wg.household.v1")), { id: null, members: 1 });
  assert.ok(store.has("wg.guest.v1"));
});

// ── entries not sent yet, across a session that ran out ───────────────────────────

const HOME = { "wg.household.v1": { id: 4, members: 2 }, "wg.viewer.v1": { kind: "user" } };

test("a session that ran out keeps what was not sent, and the same household's next sign-in still has it", async (t) => {
  const { load, store, reloads } = browser(t, { ...MIRRORS, ...HOME }, () => (
    { mode: "google", public: true, viewer: null }
  ));
  const api = await import("./api.js");
  t.after(() => api.setGuestSession(false));
  await (await load()).loadViewer();
  assert.equal(reloads.length, 1);
  assert.equal(store.has("wg.corpus.v1"), false, "the account's data is gone all the same");
  assert.ok(store.has("wg.outbox.v1"));
  assert.equal(store.has("wg.household.dropped.v1"), false);
});

for (const [who, householdId, kept] of [["the same household", 4, true], ["another household", 9, false]]) {
  test(`signing in again as ${who} ${kept ? "keeps" : "drops"} the waiting entries`, async (t) => {
    const { load, store } = browser(t, {
      ...MIRRORS, "wg.household.v1": HOME["wg.household.v1"], "wg.guestsession.v1": true,
    }, () => ({ mode: "google", public: true, viewer: { kind: "user" }, householdId }));
    const api = await import("./api.js");
    t.after(() => api.setGuestSession(false));
    await (await load()).loadViewer();
    assert.equal(store.has("wg.outbox.v1"), kept);
    assert.equal(store.has("wg.household.dropped.v1"), !kept);
  });
}

test("without guests, an entry typed after the session ran out is kept too; after signing out it is not", async (t) => {
  const { load, store } = browser(t, HOME, () => ({ mode: "google", public: false, viewer: null, expired: true }));
  const api = await import("./api.js");
  const state = await load();
  t.after(() => api.setAccountSession(() => false));
  await state.loadViewer();
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: "Bitte anmelden." }), { status: 401 }));
  assert.equal((await api.addVisit({ outingId: 3, note: "schön" })).signIn, true);
  assert.equal(JSON.parse(store.get("wg.outbox.v1")).length, 1);
  state.forgetAccount();
  await assert.rejects(api.addVisit({ outingId: 3 }), { status: 401 });
});

test("a page opened while a place is being saved shows it as saved", async (t) => {
  let there = false;
  const { load } = browser(t, {}, (url, method) => {
    // The list has the place only once the server got round to it.
    if (method === "POST") return new Promise((done) => { setTimeout(() => { there = true; done({ ok: true }); }, 5); });
    if (/\/items$/.test(url)) return { items: there ? [{ id: 7 }] : [] };
    return { collections: [{ id: 4, kind: "favourites", name: "Favoriten" }] };
  });
  const state = await load();
  const saving = state.setFavourite({ id: 7 }, true);
  assert.equal(await state.isFavourite({ id: 7 }), true);
  await saving;
});
