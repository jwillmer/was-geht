import test from "node:test";
import assert from "node:assert/strict";
import { CORRUPT_KEY, GUEST_KEY, IMPORT_CAP, createGuestStore } from "./guest.js";

/**
 * The guest store answers every personal call in the server's own words. The expected bodies
 * below are literals read off the server code, cited file:line on origin/main 9c8a447.
 */

const NOW = new Date("2026-12-11T10:00:00Z");

function memory(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function store({ storage = memory(), now = () => NOW } = {}) {
  let n = 0;
  return { storage, g: createGuestStore({ storage, now, uuid: () => `uuid-${(n += 1)}` }) };
}

test("nothing is written until the guest does something", () => {
  const { storage, g } = store();
  assert.equal(g.isEmpty(), true);
  assert.deepEqual(g.excludedIds(), []);
  assert.equal(storage.map.size, 0);
});

test("the document lives under one key, with one importId kept across writes", () => {
  const { storage, g } = store();
  g.favourite(5);
  g.snooze(6);
  const doc = JSON.parse(storage.getItem(GUEST_KEY));
  assert.equal(doc.importId, "uuid-1");
  assert.deepEqual(doc.favourites, [5]);
  assert.equal(doc.snoozes[0].outingId, 6);
  // A second store over the same storage reads the same document.
  assert.equal(createGuestStore({ storage, now: () => NOW }).exportForImport().payload.importId, "uuid-1");
});

test("what is added after the store was offered to an account goes under the next id", () => {
  const { g } = store();
  const id = () => g.exportForImport().payload.importId;
  g.favourite(5);
  assert.equal(id(), "uuid-1");
  assert.equal(id(), "uuid-1");
  g.favourite(6);
  g.favourite(7);
  assert.equal(id(), "uuid-1.2");
  g.favourite(8);
  assert.equal(id(), "uuid-1.3");

  // Looking around, or doing what is done already, adds nothing: the old answer still holds.
  g.recordInteraction({ kind: "opened", items: ["o1"] });
  g.favourite(8);
  g.deleteVisit(-99);
  assert.equal(id(), "uuid-1.3");
});

test("favourites: ensure, add, list, remove (app.ts, outings.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.listCollections(), { status: 200, body: { collections: [] } });
  assert.deepEqual(g.ensureFavourites(), { status: 200, body: { id: -1 } });
  assert.deepEqual(g.addToCollection(-1, 7), { status: 201, body: { ok: true } });
  assert.deepEqual(g.addToCollection(-1, 7), { status: 201, body: { ok: true } }, "already on it is a success");
  assert.deepEqual(g.listCollections().body.collections, [
    { id: -1, name: "Favoriten", slug: "favoriten", kind: "favourites", count: 1 },
  ]);
  assert.deepEqual(g.overlay([{ id: 7 }])[0].favourite, true);
  assert.deepEqual(g.unfavourite(7), { status: 200, body: { ok: true } });
  assert.equal(g.overlay([{ id: 7 }])[0].favourite, false);
});

test("lists: create, refuse, rename, items, delete (app.ts, outings.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.createCollection("  "), { status: 400, body: { error: "name required" } });
  const made = g.createCollection("Regentage");
  assert.deepEqual(made, { status: 201, body: { id: -2 } });
  assert.deepEqual(g.createCollection("regentage!"), {
    status: 409, body: { error: "Im Haushalt gibt es schon eine Liste mit diesem Namen." },
  });
  g.ensureFavourites();
  assert.deepEqual(g.createCollection("x", "favourites"), {
    status: 409, body: { error: "Im Haushalt gibt es schon eine Favoriten-Liste." },
  });
  assert.deepEqual(g.addToCollection(-99, 1), { status: 404, body: { error: "no such collection" } });
  g.addToCollection(-2, 3);
  g.addToCollection(-2, 4);
  assert.deepEqual(g.collectionItems(-2), { status: 200, body: { items: [] }, refs: ["o3", "o4"] });
  assert.deepEqual(g.collectionItems(-99).refs, []);
  assert.deepEqual(g.renameCollection(-2, "Sommer"), { status: 200, body: { id: -2, name: "Sommer" } });
  assert.equal(g.renameCollection(-2, "FAVORITEN").status, 409);
  assert.equal(g.renameCollection(-1, "Sterne").status, 400);
  assert.equal(g.deleteCollection(-1).status, 400);
  assert.deepEqual(g.listCollections().body.collections.map((c) => [c.kind, c.name, c.count]), [
    ["favourites", "Favoriten", 0], ["list", "Sommer", 2],
  ]);
  assert.deepEqual(g.removeFromCollection(-2, 3), { status: 200, body: { ok: true } });
  assert.deepEqual(g.deleteCollection(-2), { status: 200, body: { ok: true } });
  assert.deepEqual(g.deleteCollection(-2), { status: 404, body: { error: "no such collection" } });
  assert.deepEqual(g.createCollection("Neu").body, { id: -3 }, "a deleted list's id is not handed out again");
});

test("a list named Favoriten is the favourites list, as favouritesCollection reads it (outings.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.createCollection("Favoriten"), { status: 201, body: { id: -1 } });
  assert.deepEqual(g.ensureFavourites().body, { id: -1 });
  assert.deepEqual(g.listCollections().body.collections.map((c) => c.id), [-1]);
});

test("visits: 201 then a duplicate 200 on the same clientRef (app.ts, outings.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.addVisit({}), { status: 400, body: { error: "outingId required" } });
  const first = g.addVisit({ outingId: 9, clientRef: "r1", visitedOn: "2026-12-10", rating: 4 });
  assert.deepEqual(first, { status: 201, body: { id: -1, duplicate: false } });
  assert.deepEqual(g.addVisit({ outingId: 9, clientRef: "r1" }), { status: 200, body: { id: -1, duplicate: true } });
  g.addVisit({ outingId: 9, clientRef: "r2", visitedOn: "2026-12-11", rating: null });
  g.addVisit({ outingId: 9, clientRef: "r3", visitedOn: "2026-11-01", rating: 5 });
  const [o] = g.overlay([{ id: 9, visits: 0, last_visit: null, avg_rating: null }]);
  assert.equal(o.visits, 3);
  assert.equal(o.last_visit, "2026-12-11");
  assert.equal(o.avg_rating, 4.5);
});

test("a visit without kidsAges takes the roster's ages as kidAgesFrom does (people.ts)", () => {
  const { g } = store();
  g.createPerson({ name: "Anna", role: "adult", bornYear: 1988 });
  g.createPerson({ name: "Ben", role: "kid", bornYear: 2020 });
  g.createPerson({ name: "Mia", role: "kid", bornYear: 2025 });
  g.createPerson({ name: "Nobirth", role: "kid" });
  g.createPerson({ name: "Cousin", role: "kid", bornYear: 2018, guest: true });
  g.addVisit({ outingId: 1, clientRef: "k" });
  const visit = g.exportForImport().payload.visits[0];
  assert.deepEqual(visit.kidsAges, [1, 6], "youngest first; no year and guests left out");
  assert.equal(visit.visitedOn, "2026-12-11", "the server's default: the UTC day");
  assert.deepEqual(g.metaFamily().ages, [1, 6]);
  assert.deepEqual(g.metaFamily().kids.map((k) => k.name), ["Ben", "Mia", "Nobirth"]);
});

test("a guest deletes the visit the page shows, and only that one", () => {
  const { g } = store();
  g.route("POST", "/api/visits", { outingId: 2, clientRef: "a", visitedOn: "2026-12-01" });
  g.route("POST", "/api/visits", { outingId: 2, clientRef: "b", visitedOn: "2026-12-02" });
  const log = () => g.overlay({ id: 2, visitLog: [] }).visitLog;
  const { id } = log().find((v) => v.visited_on === "2026-12-01");
  assert.deepEqual(g.route("DELETE", `/api/visits/${id}`), { status: 200, body: { ok: true } });
  assert.deepEqual(log().map((v) => v.visited_on), ["2026-12-02"]);
  assert.equal(g.route("DELETE", `/api/visits/${id}`).status, 404);
});

test("a note longer than an account may keep is refused while it can still be shortened", () => {
  const { g } = store();
  assert.deepEqual(g.addVisit({ outingId: 9, clientRef: "r1", note: "x".repeat(5_001) }),
    { status: 400, body: { error: "Notiz: höchstens 5000 Zeichen." } });
  assert.deepEqual(g.addVisit({ outingId: 9, clientRef: "r1", weather: "x".repeat(5_001) }),
    { status: 400, body: { error: "Wetter: höchstens 5000 Zeichen." } });
  assert.equal(g.addVisit({ outingId: 9, clientRef: "r1", note: "x".repeat(5_000) }).status, 201);
});

test("snooze answers {until}, and an expired one is ignored on read (app.ts, outings.ts)", () => {
  let clock = NOW;
  const { g } = store({ now: () => clock });
  assert.deepEqual(g.snooze(4, 2), { status: 200, body: { until: "2026-12-13T10:00:00.000Z" } });
  assert.deepEqual(g.snooze(5).body, { until: "2027-02-09T10:00:00.000Z" }, "60 days by default");
  assert.deepEqual(g.excludedIds(), [4, 5]);
  assert.equal(g.overlay([{ id: 4 }])[0].snoozed_until, "2026-12-13T10:00:00.000Z");
  clock = new Date("2026-12-14T00:00:00Z");
  assert.deepEqual(g.excludedIds(), [5]);
  assert.equal(g.overlay([{ id: 4 }])[0].snoozed_until, null);
  assert.deepEqual(g.exportForImport().payload.snoozes.map((s) => s.outingId), [5], "expired ones are not exported");
  assert.deepEqual(g.unsnooze(5), { status: 200, body: { ok: true } });
  g.snooze(6);
  assert.deepEqual(g.unsnoozeAll(), { status: 200, body: { cleared: 2 } }, "the expired row counts too (outings.ts)");
});

test("discard and undiscard as a non-owner (app.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.discard(3, "bogus"), {
    status: 400,
    body: { error: "unknown reason", allowed: ["not_an_outing", "dull_for_kids", "no_public_access", "gone", "too_far", "unverifiable", "junk_source"] },
  });
  assert.deepEqual(g.discard(3, "too_far"), { status: 200, body: { groupId: "uuid-2", keysWritten: 1 } });
  g.discard(8, "not_an_outing");
  assert.deepEqual(g.excludedIds(), [3, 8]);
  assert.deepEqual(g.listDiscarded().body.items.find((d) => d.id === 8), {
    id: 8, slug: null, name: null, municipality: null, reason: "not_an_outing", permanent: 0, note: null,
    own: true, decided_at: NOW.toISOString(),
  });
  assert.deepEqual(g.undiscard(8), { status: 200, body: { ok: true, removed: 1 } }, "whatever the reason was");
  g.discard(3, "gone", "abgerissen");
  g.discard(3, "too_far");
  assert.equal(g.listDiscarded().body.items.find((d) => d.id === 3).note, "abgerissen", "a repeat keeps the note");
  assert.deepEqual(g.undiscard(3), { status: 200, body: { ok: true, removed: 1 } });
  assert.deepEqual(g.undiscard(3), {
    status: 403, body: { error: "Das wurde für alle aussortiert — das lässt sich hier nicht zurückholen." },
  });
});

test("why a place was sorted out goes along to the account, as long as the import takes it", () => {
  const { g } = store();
  g.discard(3, "too_far", "zu steil");
  g.discard(4, "too_far", "x".repeat(300));
  g.discard(5, "too_far");
  assert.deepEqual(g.exportForImport().payload.discards.map((d) => d.note), ["zu steil", "x".repeat(200), undefined]);
});

test("facts answer like setFacts and overlay the card (facts.ts, outings.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.patchFacts(1, { nope: 1 }), {
    status: 400,
    body: { error: "nothing writable in that patch", updated: [], cleared: [], rejected: [{ field: "nope", why: "not a writable fact" }] },
  });
  assert.deepEqual(g.patchFacts(1, { shade: "ja", cost_child_cents: 250.4, age_min: -1 }), {
    status: 200,
    body: { updated: ["shade", "cost_child_cents"], cleared: [], rejected: [{ field: "age_min", why: "must not be negative" }] },
  });
  const [card] = g.overlay([{ id: 1, cost_child_cents: null, field_layers: { name: "osm" } }]);
  assert.equal(card.cost_child_cents, 250);
  assert.deepEqual(card.field_layers, { name: "osm", shade: "human", cost_child_cents: "human" });
  const detail = g.overlay({ id: 1, facts: null, visitLog: [] });
  assert.deepEqual(detail.facts, { outing_id: 1, shade: 1, cost_child_cents: 250 });
  assert.deepEqual(g.patchFacts(1, { shade: null }).body.cleared, ["shade"]);
  assert.deepEqual(g.exportForImport().payload.facts, [
    { outingId: 1, fact: "cost_child_cents", value: 250, answeredAt: NOW.toISOString() },
  ]);
});

test("bookmarks (app.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.addBookmark(12), { status: 201, body: { bookmarked: true, event: null } });
  g.addBookmark(3);
  assert.deepEqual(g.listBookmarks(), { status: 200, body: { ids: [3, 12], items: [] }, refs: ["e3", "e12"] });
  assert.deepEqual(g.removeBookmark(12), { status: 200, body: { bookmarked: false } });
  assert.deepEqual(g.removeBookmark(12), { status: 404, body: { bookmarked: false } });
});

test("people: CRUD with the server's validation and refusals (people.ts)", () => {
  const { g } = store();
  assert.deepEqual(g.createPerson({ name: "Anna" }), { status: 400, body: { error: "role is required" } });
  assert.deepEqual(g.createPerson({ name: "A", role: "adult", bornyear: 1 }), {
    status: 400, body: { error: "bornyear is not a person field" },
  });
  const anna = g.createPerson({ name: " anna ", role: "adult", bornYear: 1988, likes: ["wasser", "wasser"] });
  assert.deepEqual(anna, {
    status: 201,
    body: { id: -1, name: "anna", role: "adult", bornYear: 1988, age: 38, guest: 0, likes: ["wasser"], note: null, initial: "A", recordedBy: null },
  });
  assert.deepEqual(g.deletePerson(-1), { status: 409, body: { error: "the household cannot be empty" } });
  g.createPerson({ name: "Ben", role: "kid", bornYear: 2020 });
  assert.deepEqual(g.updatePerson(-1, { role: "kid" }), {
    status: 409, body: { error: "at least one adult has to stay in the household" },
  });
  assert.deepEqual(g.deletePerson(-1), { status: 409, body: { error: "at least one adult has to stay in the household" } });
  assert.deepEqual(g.updatePerson(-9, { name: "x" }), { status: 404, body: { error: "no such person" } });
  assert.deepEqual(g.updatePerson(-2, {}), { status: 400, body: { error: "nothing to update" } });
  assert.equal(g.updatePerson(-2, { note: "mag Rutschen", age: 99 }).body.note, "mag Rutschen", "derived fields are ignored");
  assert.deepEqual(g.deletePerson(-2), { status: 204, body: null });
  assert.deepEqual(g.listPeople().body.people.map((p) => p.name), ["anna"]);
});

test("recently opened is kept newest first, deduplicated", () => {
  let clock = NOW;
  const { g } = store({ now: () => clock });
  assert.deepEqual(g.recordInteraction({ kind: "opened", items: ["x1"] }), {
    status: 400, body: { error: "items must look like o12 or e5" },
  });
  assert.deepEqual(g.recordInteraction({ kind: "opened", items: ["o1", "e2"] }), { status: 204, body: null });
  clock = new Date("2026-12-11T11:00:00Z");
  g.recordInteraction({ kind: "opened", items: ["o1"] });
  g.recordInteraction({ kind: "shown", items: ["o5"] });
  assert.deepEqual(g.recentlyViewed().refs, ["o1", "e2"]);
  g.recordInteraction({ kind: "opened", items: ["o7", "o7"] });
  assert.deepEqual(g.recentlyViewed().refs, ["o7", "o1", "e2"], "a repeat inside one request is one entry");
  assert.equal(g.isEmpty(), true, "browsing alone is nothing to import");
});

test("a corrupt document is moved aside and a fresh one begun, never thrown", () => {
  const storage = memory({ [GUEST_KEY]: "{not json" });
  const { g } = store({ storage });
  assert.equal(g.isEmpty(), true);
  assert.equal(storage.getItem(CORRUPT_KEY), "{not json");
  assert.equal(storage.getItem(GUEST_KEY), null);
  g.favourite(1);
  assert.deepEqual(JSON.parse(storage.getItem(GUEST_KEY)).favourites, [1]);

  const wrong = memory({ [GUEST_KEY]: "[1,2]" });
  store({ storage: wrong }).g.read();
  assert.equal(wrong.getItem(CORRUPT_KEY), "[1,2]", "valid JSON that is not a guest document counts as corrupt");
});

test("malformed rows are dropped or repaired, not thrown", () => {
  const storage = memory({ [GUEST_KEY]: JSON.stringify({ importId: "x", lists: [{ id: -2, name: "a" }, { name: 3 }], people: [{ id: -1, name: "B", role: "adult" }], visits: [{ outingId: 1 }] }) });
  const { g } = store({ storage });
  assert.deepEqual(g.listCollections().body.collections.map((c) => [c.id, c.count]), [[-2, 0]]);
  assert.equal(g.listPeople().body.people[0].likes.length, 0);
  assert.equal(g.overlay([{ id: 1 }])[0].visits, 0);
});

test("blocked storage (no localStorage at all) starts empty and keeps going", () => {
  const g = createGuestStore({ storage: null, now: () => NOW });
  assert.equal(g.isEmpty(), true);
  g.addBookmark(2);
  assert.deepEqual(g.listBookmarks().body.ids, [2]);
  g.clear();
});

test("storage that refuses writes keeps the guest going for this page", () => {
  const storage = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} };
  const { g } = store({ storage });
  g.favourite(4);
  assert.deepEqual(g.exportForImport().payload.favourites, [4]);
});

/** GuestImportPayload v1, src/core/guest-types.ts on w/guest-import (e1aade3): every field, nothing more. */
function assertImportPayload(p) {
  const int = (v) => assert.ok(Number.isInteger(v), `integer: ${v}`);
  const iso = (v) => assert.ok(typeof v === "string" && !Number.isNaN(Date.parse(v)), `ISO time: ${v}`);
  const keys = (o, required, optional = []) => {
    for (const k of required) assert.ok(k in o, `missing ${k}`);
    for (const k of Object.keys(o)) assert.ok(required.includes(k) || optional.includes(k), `unexpected ${k}`);
  };
  keys(p, ["version", "importId", "favourites", "lists", "visits", "snoozes", "discards", "people", "facts", "bookmarks", "recent"]);
  assert.equal(p.version, 1);
  assert.ok(typeof p.importId === "string" && p.importId.length > 0 && p.importId.length <= 100);
  p.favourites.forEach(int);
  p.bookmarks.forEach(int);
  for (const l of p.lists) {
    keys(l, ["id", "name", "items"]);
    assert.ok(l.id < 0);
    assert.equal(typeof l.name, "string");
    l.items.forEach(int);
  }
  for (const v of p.visits) {
    keys(v, ["clientRef", "outingId", "visitedOn"], ["rating", "note", "weather", "kidsAges"]);
    assert.equal(typeof v.clientRef, "string");
    int(v.outingId);
    assert.match(v.visitedOn, /^\d{4}-\d{2}-\d{2}$/);
  }
  for (const s of p.snoozes) { keys(s, ["outingId", "until"]); int(s.outingId); iso(s.until); }
  for (const d of p.discards) { keys(d, ["outingId", "reason"], ["note"]); int(d.outingId); }
  for (const x of p.people) {
    keys(x, ["name", "role"], ["bornYear", "guest", "likes", "note"]);
    assert.ok(x.role === "kid" || x.role === "adult");
  }
  for (const f of p.facts) {
    keys(f, ["outingId", "fact", "value"], ["answeredAt"]);
    assert.ok(["number", "string", "boolean"].includes(typeof f.value));
    if ("answeredAt" in f) iso(f.answeredAt);
  }
  for (const r of p.recent) {
    keys(r, ["at"], ["outingId", "eventId"]);
    assert.equal(("outingId" in r) + ("eventId" in r), 1, "exactly one of outingId / eventId");
    iso(r.at);
  }
  for (const k of ["favourites", "lists", "visits", "snoozes", "discards", "people", "facts", "bookmarks", "recent"]) {
    assert.ok(p[k].length <= IMPORT_CAP, `${k} within the cap`);
  }
}

test("a full export satisfies GuestImportPayload v1", () => {
  const { g } = store();
  g.favourite(1);
  g.createCollection("Regen");
  g.addToCollection(-2, 2);
  g.addVisit({ outingId: 3, clientRef: "c", rating: 5, note: "toll", weather: "sonnig", kidsAges: [3] });
  g.snooze(4);
  g.discard(5, "gone", "abgerissen");
  g.createPerson({ name: "Anna", role: "adult" });
  g.patchFacts(6, { toilets: true, opening_hours: "9-17" });
  g.addBookmark(7);
  g.recordInteraction({ kind: "opened", items: ["o8", "e9"] });
  const { payload, overCap } = g.exportForImport();
  assertImportPayload(payload);
  assert.deepEqual(overCap, {});
  assert.deepEqual(payload.recent, [{ outingId: 8, at: NOW.toISOString() }, { eventId: 9, at: NOW.toISOString() }]);
  assert.deepEqual(payload.lists, [{ id: -2, name: "Regen", items: [2] }]);
  assert.deepEqual(payload.people, [{ name: "Anna", role: "adult", bornYear: null, guest: 0, likes: [], note: null }]);
  assert.equal(g.isEmpty(), false);
});

test("the export caps each array at 2000, keeps the newest, and counts what did not fit", () => {
  const { storage, g } = store();
  g.favourite(1);
  const doc = JSON.parse(storage.getItem(GUEST_KEY));
  doc.favourites = Array.from({ length: IMPORT_CAP + 5 }, (_, i) => i + 1);
  doc.lists = [{ id: -2, name: "Groß", items: Array.from({ length: IMPORT_CAP + 3 }, (_, i) => i + 1) }];
  doc.visits = Array.from({ length: IMPORT_CAP + 1 }, (_, i) => ({
    id: -(i + 1), clientRef: `v${i}`, outingId: 1, visitedOn: "2026-01-01", rating: null, note: null, weather: null, kidsAges: [],
  }));
  storage.setItem(GUEST_KEY, JSON.stringify(doc));
  const { payload, overCap } = g.exportForImport();
  assertImportPayload(payload);
  assert.deepEqual(overCap, { favourites: 5, listItems: 3, visits: 1 });
  assert.equal(payload.favourites[0], 6, "the oldest are the ones left out");
  assert.equal(payload.lists[0].items.length, IMPORT_CAP);
  assert.equal(payload.visits.at(-1).clientRef, `v${IMPORT_CAP}`);
});

test("clear forgets the guest", () => {
  const { storage, g } = store();
  g.addBookmark(1);
  g.clear();
  assert.equal(storage.getItem(GUEST_KEY), null);
  assert.equal(g.isEmpty(), true);
});

test("route answers personal calls by method and path and leaves the rest to the network", () => {
  const { g } = store();
  assert.equal(g.route("GET", "/api/outings?limit=5"), null);
  assert.equal(g.route("GET", "/api/meta"), null);
  assert.deepEqual(g.route("POST", "/api/favourites", {}), { status: 200, body: { id: -1 } });
  assert.deepEqual(g.route("POST", "/api/collections/-1/items", { outingId: 4 }), { status: 201, body: { ok: true } });
  assert.deepEqual(g.route("GET", "/api/collections/-1/items").refs, ["o4"]);
  assert.deepEqual(g.route("DELETE", "/api/collections/-1/items/4"), { status: 200, body: { ok: true } });
  assert.equal(g.route("POST", "/api/visits", { outingId: 2, clientRef: "z" }).status, 201);
  assert.deepEqual(g.route("POST", "/api/outings/2/snooze", { days: 1 }).body, { until: "2026-12-12T10:00:00.000Z" });
  assert.deepEqual(g.route("POST", "/api/outings/2/unsnooze", {}), { status: 200, body: { ok: true } });
  assert.deepEqual(g.route("POST", "/api/outings/unsnooze-all", {}), { status: 200, body: { cleared: 0 } });
  assert.equal(g.route("POST", "/api/outings/2/discard", { reason: "gone" }).status, 200);
  assert.equal(g.route("POST", "/api/outings/2/undiscard", {}).status, 200);
  assert.equal(g.route("PATCH", "/api/outings/2/facts", { shade: true }).status, 200);
  assert.equal(g.route("POST", "/api/events/3/bookmark", {}).status, 201);
  assert.equal(g.route("DELETE", "/api/events/3/bookmark").status, 200);
  assert.equal(g.route("POST", "/api/people", { name: "A", role: "adult" }).status, 201);
  assert.equal(g.route("PATCH", "/api/people/-1", { note: "x" }).status, 200);
  assert.equal(g.route("POST", "/api/interactions", { kind: "opened", items: ["o2"] }).status, 204);
  assert.deepEqual(g.route("GET", "/api/people").body.people.length, 1);
});

test("'nur Neues' leaves out the places the guest has visited; other lists keep them", () => {
  const { g } = store();
  g.addVisit({ outingId: 9, clientRef: "v", visitedOn: "2026-12-01" });
  assert.deepEqual(g.excludedIds(), []);
  assert.deepEqual(g.excludedIds({ unvisitedOnly: true }), [9]);
});

test("a guest's own answer about admission decides the price label, and taking it back restores the server's", () => {
  const { g } = store();
  const label = () => g.overlay({ id: 1, admission: "usually_charged", cost_note: null }).admission;
  assert.equal(label(), "usually_charged");
  g.patchFacts(1, { cost_note: "kostenlos" });
  assert.equal(label(), "free");
  g.patchFacts(1, { cost_note: "kostet Eintritt" });
  assert.equal(label(), "price");
  g.patchFacts(1, { cost_note: null });
  assert.equal(label(), "usually_charged");
});

test("after an import only the store that was sent is cleared", () => {
  const { g } = store();
  g.addVisit({ clientRef: "a", outingId: 1 });
  const sent = g.exportForImport().payload.importId;
  g.addVisit({ clientRef: "b", outingId: 2 }); // from another tab, while the import runs
  g.clear(sent);
  assert.deepEqual(g.exportForImport().payload.visits.map((v) => v.clientRef), ["a", "b"]);
  g.clear(g.exportForImport().payload.importId);
  assert.equal(g.isEmpty(), true);
});
