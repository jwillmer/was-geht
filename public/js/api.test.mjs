import test from "node:test";
import assert from "node:assert/strict";
import {
  addBookmark, addToCollection, addVisit, ApiError, collectionItems, createCollection, createPerson, deletePerson,
  discard, dropOutbox, ensureFavourites, getMeta, getOuting, guestSession, listBookmarks, listCollections,
  listDiscarded, listOutings, listPeople, patchFacts, pendingWrites, recentlyViewed, recordInteraction,
  removeBookmark, removeFromCollection, setDeviceSession, setGuestSession, snooze, undiscard, unsnooze,
  unsnoozeAll, updatePerson,
} from "./api.js";
import { DEVICE_GONE } from "./device.js";
import { clear as clearGuest } from "./guest.js";

/** A 401 means different things to a person (sign in) and to a wall tablet (pair it again). */

const answer401 = async () => new Response(JSON.stringify({ error: "Bitte anmelden." }), { status: 401 });

test("on a paired device a 401 says the device is no longer paired", async (t) => {
  t.mock.method(globalThis, "fetch", answer401);
  setDeviceSession(() => true);
  t.after(() => setDeviceSession(() => false));
  await assert.rejects(getMeta(), (err) => err.status === 401 && err.gone === true && err.message === DEVICE_GONE);
});

test("for a person a 401 stays the server's own line", async (t) => {
  t.mock.method(globalThis, "fetch", answer401);
  setDeviceSession(() => false);
  await assert.rejects(getMeta(), (err) => err.status === 401 && !err.gone && err.message === "Bitte anmelden.");
});

/** A household change throws the parked writes away, and says how many there were. */
test("dropping the outbox empties it and counts what was in it", (t) => {
  const store = new Map([["wg.outbox.v1", JSON.stringify([{ path: "/api/visits" }, { path: "/api/visits" }])]]);
  const fake = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true, writable: true });
  t.after(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  });
  assert.equal(pendingWrites(), 2);
  assert.equal(dropOutbox(), 2);
  assert.equal(pendingWrites(), 0);
  assert.equal(dropOutbox(), 0);
});

// ── guests ────────────────────────────────────────────────────────────────────────
// A visitor on a public server, not signed in: personal calls are answered by the guest store
// in this browser (guest.js), never by the server, and nothing reaches the outbox.

const storage = new Map();
const fakeStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};

/** A fresh guest session over an empty browser; `fetch` fails the test unless a test answers it. */
function asGuest(t, answer = () => assert.fail("a guest's personal call reached the network")) {
  storage.clear();
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true, writable: true });
  // The browser's store is made on first use and keeps the storage it found; this test file's
  // first guest call is after the line above, so that is `fakeStorage`.
  clearGuest();
  setDeviceSession(() => false);
  setGuestSession(true);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(String(url));
    return answer(String(url), init);
  });
  t.after(() => {
    setGuestSession(false);
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  });
  return calls;
}

const json = (body) => new Response(JSON.stringify(body), { status: 200 });

test("in a guest session every personal call goes to the guest store and never fetches", async (t) => {
  const calls = asGuest(t);
  assert.equal(guestSession(), true);

  const person = await createPerson({ name: "Anna", role: "adult" });
  assert.equal(person.name, "Anna");
  assert.ok(person.id < 0, "guest ids are negative");
  await updatePerson(person.id, { note: "fährt" });
  assert.deepEqual((await listPeople()).map((p) => p.note), ["fährt"]);

  const { id: favId } = await ensureFavourites();
  await addToCollection(favId, 12);
  const { id: listId } = await createCollection("Sommer");
  await addToCollection(listId, 13);
  await removeFromCollection(listId, 13);
  assert.deepEqual((await listCollections()).map((c) => [c.kind, c.count]), [["favourites", 1], ["list", 0]]);
  assert.deepEqual(await collectionItems(listId), [], "an empty list needs no lookup");

  await addVisit({ outingId: 12, rating: 5 });
  await snooze(12, 7, "zu weit");
  await unsnooze(12);
  await snooze(14, 7);
  assert.deepEqual(await unsnoozeAll(), { cleared: 1 });
  await discard(15, "dull_for_kids");
  await undiscard(15).catch(() => {}); // a hard reason may refuse; either way, not the network
  await patchFacts(12, { toilets: true });
  await addBookmark(5);
  await removeBookmark(5);
  assert.deepEqual(await listBookmarks(), { ids: [], items: [] });
  recordInteraction("opened", ["o12"]);
  await createPerson({ name: "Ben", role: "kid" });
  await deletePerson(person.id).catch((err) => assert.equal(err.status, 409));

  assert.deepEqual(calls, []);
  assert.equal(pendingWrites(), 0, "the outbox is untouched");
  assert.ok(storage.get("wg.guest.v1"), "the guest store holds it");
});

test("a guest's writes do not wait for a signal and are never parked", async (t) => {
  asGuest(t, async () => { throw new TypeError("offline"); });
  const visit = await addVisit({ outingId: 3 });
  assert.notEqual(visit?.queued, true);
  await snooze(3, 7);
  await patchFacts(3, { toilets: false });
  assert.equal(pendingWrites(), 0);
});

test("a guest's refusal reads like the server's", async (t) => {
  asGuest(t);
  await assert.rejects(createPerson({ role: "kid" }), (err) => err instanceof ApiError && err.status === 400);
  await assert.rejects(addToCollection(-99, 1), (err) => err.status === 404 && err.unsupported);
});

test("a guest's list asks the server to leave out snoozes and discards, and lays the guest's own fields over it", async (t) => {
  const calls = asGuest(t, () => json({ items: [{ id: 9, name: "Bach", visits: 4 }, { id: 11, name: "Hang" }], total: 2 }));
  await snooze(5, 7);
  await discard(7, "not_an_outing");
  await addVisit({ outingId: 9, rating: 4 });

  const page = await listOutings({ maxDriveMinutes: 30 });
  assert.equal(new URL(calls[0], "http://x").searchParams.get("exclude"), "5,7");
  assert.equal(page.items[0].visits, 1, "the guest's visits, not the server's nobody");
  assert.equal(page.items[0].avg_rating, 4);
  assert.equal(page.items[1].visits, 0);

  // The map and the counts ask with `includeSnoozed`: snoozed places stay, discards never.
  await listOutings({ includeSnoozed: true, limit: 1 });
  assert.equal(new URL(calls[1], "http://x").searchParams.get("exclude"), "7");
});

test("a guest with nothing to leave out sends no exclude", async (t) => {
  const calls = asGuest(t, () => json({ items: [], total: 0 }));
  await listOutings({});
  assert.equal(new URL(calls[0], "http://x").searchParams.has("exclude"), false);
});

test("a guest's detail and meta carry the guest's own household", async (t) => {
  asGuest(t, (url) => (url.startsWith("/api/meta")
    ? json({ tags: [{ key: "wasser" }], family: { kids: [], ages: [], people: [] } })
    : json({ id: 9, name: "Bach", visits: 0, visitLog: [] })));
  await addVisit({ outingId: 9, rating: 3, note: "nass" });
  await createPerson({ name: "Mia", role: "kid", bornYear: 2022 });

  const detail = await getOuting(9);
  assert.equal(detail.visits, 1);
  assert.equal(detail.visitLog[0].note, "nass");

  const meta = await getMeta();
  assert.deepEqual(meta.tags, [{ key: "wasser" }], "the server's corpus answer stays");
  assert.deepEqual(meta.family.kids.map((k) => k.name), ["Mia"]);
  assert.equal(meta.family.people.length, 1);
});

test("a guest's card reads look their cards up through /api/auswahl, in batches of 20", async (t) => {
  const card = (ref) => (ref[0] === "o"
    ? { ref, kind: "outing", card: { id: Number(ref.slice(1)), name: `Ort ${ref}`, slug: `ort-${ref.slice(1)}`, municipality: "Eningen" } }
    : { ref, kind: "event", card: { id: Number(ref.slice(1)), title: `T ${ref}`, starts_at: ref === "e2" ? "2027-01-01" : "2026-12-24" } });
  const calls = asGuest(t, (url) => {
    const ids = new URL(url, "http://x").searchParams.get("ids").split(",");
    return json({ items: ids.map((ref) => (ref === "o3" ? { ref, missing: true } : card(ref))) });
  });

  const { id: favId } = await ensureFavourites();
  for (const id of [4, 3, 6]) await addToCollection(favId, id);
  await addVisit({ outingId: 6 });
  const members = await collectionItems(favId);
  assert.deepEqual(members.map((o) => o.id), [4, 6], "in the list's order, a gone place dropped");
  assert.equal(members[1].visits, 1, "overlaid");

  await addBookmark(2);
  await addBookmark(1);
  const marks = await listBookmarks();
  assert.deepEqual(marks.ids, [1, 2]);
  assert.deepEqual(marks.items.map((e) => e.id), [1, 2], "soonest first");
  assert.equal(marks.items[0].recordedBy, null);

  await discard(4, "dull_for_kids");
  const gone = await listDiscarded();
  assert.equal(gone[0].name, "Ort o4");
  assert.equal(gone[0].slug, "ort-4");

  calls.length = 0;
  for (let i = 100; i < 125; i += 1) recordInteraction("opened", [`o${i}`]);
  const recent = await recentlyViewed();
  assert.equal(recent.length, 20);
  assert.equal(recent[0].ref, "o124", "newest first");
  assert.ok(recent[0].at);
  assert.equal(calls.length, 1, "stops once 20 cards are in hand");
  assert.ok(calls.every((u) => u.startsWith("/api/auswahl?ids=")));
});

test("a paired device is never a guest, whatever the server says", async (t) => {
  const calls = asGuest(t, () => json({ people: [] }));
  setDeviceSession(() => true);
  t.after(() => setDeviceSession(() => false));
  assert.equal(guestSession(), false);
  await listPeople();
  assert.deepEqual(calls, ["/api/people"]);
});

test("a signed-in session goes to the server as before: no exclude, no overlay, offline writes parked", async (t) => {
  storage.clear();
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true, writable: true });
  t.after(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  });
  setGuestSession(false);
  setDeviceSession(() => false);
  const calls = [];
  let offline = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    if (offline) throw new TypeError("offline");
    return json({ items: [{ id: 9, visits: 4 }], total: 1 });
  });
  const page = await listOutings({ maxDriveMinutes: 30 });
  assert.equal(new URL(calls[0], "http://x").searchParams.has("exclude"), false);
  assert.equal(page.items[0].visits, 4);
  offline = true;
  assert.deepEqual(await snooze(9, 7), { queued: true });
  assert.equal(pendingWrites(), 1);
  assert.equal(storage.has("wg.guest.v1"), false, "the guest store is not touched");
});
