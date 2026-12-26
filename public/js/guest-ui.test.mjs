import test from "node:test";
import assert from "node:assert/strict";
import { setGuestSession } from "./api.js";
import {
  capListItems, guardPush, importCounts, importedLine, importQuestion, isGuestRefusal, overCapLine, postImport, refusalLine, runImport, savedText,
} from "./guest-ui.js";

/**
 * The guest's side of the account, as far as it can be read without a browser: what the import
 * question counts, what each answer of POST /api/guest/import does to the guest store, and
 * which refusals count as "needs an account".
 */

test("places are the favourites and every list's places, each once; visits are counted as they are", () => {
  const payload = {
    favourites: [1, 2],
    lists: [{ id: -2, name: "Sommer", items: [2, 3] }, { id: -3, name: "Regen", items: [4] }],
    visits: [{ clientRef: "a", outingId: 1 }, { clientRef: "b", outingId: 5 }],
  };
  assert.deepEqual(importCounts(payload), { places: 4, visits: 2 });
  assert.deepEqual(importCounts({}), { places: 0, visits: 0 });
});

test("the question names what it counts, and stays general when it counts nothing", () => {
  assert.equal(importQuestion({ places: 3, visits: 1 }), "3 Orte, 1 Besuch aus diesem Browser übernehmen?");
  assert.equal(importQuestion({ places: 1, visits: 0 }), "1 Ort aus diesem Browser übernehmen?");
  assert.equal(importQuestion({ places: 0, visits: 0 }), "Deine Einträge aus diesem Browser übernehmen?");
});

test("what the caps leave out is said before sending; nothing left out says nothing", () => {
  assert.equal(overCapLine({}), null);
  assert.equal(overCapLine({ visits: 0 }), null);
  const line = overCapLine({ visits: 12, listItems: 1 });
  assert.match(line, /12 Besuche/);
  assert.match(line, /1 Listeneintrag/);
});

test("a 200 clears the store and hands back the result", async () => {
  let cleared = 0;
  // The ImportResult shape of src/core/guest-types.ts: `unknown`/`invalid` are counts per kind.
  const result = {
    importId: "x",
    householdId: 7,
    imported: { favourites: 2, lists: 1, listItems: 1, visits: 3, snoozes: 0, discards: 0, people: 0, facts: 0, bookmarks: 0, recent: 0 },
    skipped: {
      unknown: { favourites: 2, listItems: 0, visits: 1 },
      invalid: { facts: 1 },
      expiredSnoozes: 1,
      duplicateVisits: 0,
      duplicatePeople: 0,
    },
  };
  const outcome = await runImport({ version: 1 }, {
    post: async () => ({ status: 200, body: result }),
    clear: () => { cleared += 1; },
  });
  assert.equal(outcome.kind, "done");
  assert.equal(cleared, 1);
  assert.equal(importedLine(outcome.result), "Übernommen: 3 Orte auf Listen, 3 Besuche. 5 übersprungen (nicht mehr vorhanden oder schon da).");
});

test("a 4xx keeps the store and says why", async () => {
  for (const [status, body, expect] of [
    [413, { reason: "too_large" }, /zu viel/],
    [400, { error: "unknown version", reason: "version" }, /nicht mehr aktuell/],
    [400, { error: "favourites must be a list", reason: "payload" }, /nicht geklappt \(400\)/],
  ]) {
    let cleared = 0;
    const outcome = await runImport({}, { post: async () => ({ status, body }), clear: () => { cleared += 1; } });
    assert.equal(outcome.kind, "refused", String(status));
    assert.equal(outcome.status, status);
    assert.doesNotMatch(outcome.line, /must be|unknown version/);
    assert.match(outcome.line, expect);
    assert.equal(cleared, 0);
  }
});

test("no connection or a server fault keeps the store for the next boot", async () => {
  let cleared = 0;
  const clear = () => { cleared += 1; };
  const offline = await runImport({}, { post: async () => { throw new TypeError("Failed to fetch"); }, clear });
  assert.equal(offline.kind, "later");
  const broken = await runImport({}, { post: async () => ({ status: 503, body: null }), clear });
  assert.equal(broken.kind, "later");
  assert.equal(cleared, 0);
});

test("the import is a JSON POST to /api/guest/import, and a non-JSON answer still has its status", async () => {
  let seen = null;
  const answer = await postImport({ version: 1, importId: "u" }, async (url, init) => {
    seen = { url, init };
    return { status: 502, json: async () => { throw new SyntaxError("not json"); } };
  });
  assert.equal(seen.url, "/api/guest/import");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(seen.init.body), { version: 1, importId: "u" });
  assert.deepEqual(answer, { status: 502, body: null });
});

test("only a 401 with reason guest counts as needing an account", () => {
  assert.equal(isGuestRefusal({ status: 401, reason: "guest" }), true);
  assert.equal(isGuestRefusal({ status: 401, reason: null }), false);
  assert.equal(isGuestRefusal({ status: 403, reason: "guest" }), false);
  assert.equal(isGuestRefusal(undefined), false);
  assert.equal(refusalLine(401, null).includes("abgelaufen"), true);
});

test("a guest's push switch registers nothing; a signed-in one goes through", async () => {
  const calls = [];
  const push = { setToggles: async (kinds, options) => { calls.push(options); return "real"; } };
  guardPush(push);
  guardPush(push); // installed once
  setGuestSession(false);
  assert.equal(await push.setToggles({}, { register: false }), "real");
  setGuestSession(true);
  try {
    // A register in a guest session would toast; turning off needs no toast and no server.
    assert.equal(await push.setToggles({}, { register: false }), null);
  } finally {
    setGuestSession(false);
  }
  assert.equal(calls.length, 1);
});

test("the places of all lists together are capped at 2000, oldest left out and counted", () => {
  const big = (from, n) => Array.from({ length: n }, (_, i) => from + i);
  const payload = { version: 1, lists: [{ id: -2, name: "A", items: big(1, 1100) }, { id: -3, name: "B", items: big(5000, 1100) }] };
  const { payload: sent, overCap } = capListItems(payload, { visits: 3 });
  assert.equal(sent.lists[0].items.length + sent.lists[1].items.length, 2000);
  assert.equal(sent.lists[0].items[0], 201);
  assert.equal(sent.lists[1].items.length, 1100);
  assert.deepEqual(overCap, { visits: 3, listItems: 200 });
  // Under the cap nothing changes.
  const small = { lists: [{ id: -2, name: "A", items: [1, 2] }] };
  assert.equal(capListItems(small, {}).payload, small);
});

test("a guest hears once that an entry stays on this device, a member never", (t) => {
  const stored = new Map();
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) },
  });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete globalThis.localStorage;
    setGuestSession(false);
  });
  setGuestSession(false);
  assert.equal(savedText(), "Gespeichert.");
  setGuestSession(true);
  assert.equal(savedText(), "Gespeichert. Das bleibt auf diesem Gerät.");
  assert.equal(savedText(), "Gespeichert.");
});
