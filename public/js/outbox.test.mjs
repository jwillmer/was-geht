import test from "node:test";
import assert from "node:assert/strict";
import {
  addVisit, createPerson, flushOutbox, getMeta, listPeople, patchFacts, pendingWrites, removeBookmark, removeVisit, addBookmark, setDeviceSession,
  setAccountSession, setGuestSession, snooze, unsnooze,
} from "./api.js";

/**
 * The outbox promises "wird übertragen, sobald ihr wieder Netz habt". These hold it to that: an
 * entry leaves it only when the server took it or refused that entry itself.
 */

const KEY = "wg.outbox.v1";

function phone(t, answer) {
  const store = new Map();
  const net = { answer, sent: [], full: false };
  const fake = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      if (net.full) throw new DOMException("full", "QuotaExceededError");
      store.set(k, String(v));
    },
    removeItem: (k) => store.delete(k),
  };
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true, writable: true });
  setGuestSession(false);
  setDeviceSession(() => false);
  setAccountSession(() => true);
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const call = { method: init.method, url: String(url), body: init.body ? JSON.parse(init.body) : null, signal: init.signal };
    const result = await net.answer(call);
    if (typeof result === "number") {
      if (result >= 200 && result < 300) net.sent.push(call);
      return new Response(JSON.stringify(result < 300 ? { ok: true } : { error: `E${result}` }), { status: result });
    }
    return result;
  });
  t.after(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  });
  net.parked = () => JSON.parse(store.get(KEY) ?? "[]");
  net.store = store;
  return net;
}

const offline = () => { throw new TypeError("offline"); };

/** The phone itself knows that it has no signal, so nothing it sends now can arrive. */
const noSignal = (t) => {
  t.mock.getter(globalThis, "navigator", () => ({ onLine: false }));
};

for (const status of [401, 408, 429, 500, 502, 503, 504]) {
  test(`a ${status} during the replay keeps the entry, and a later replay sends it`, async (t) => {
    const net = phone(t, offline);
    await addVisit({ outingId: 3 });
    net.answer = () => status;
    assert.deepEqual(await flushOutbox(), { sent: 0, left: 1, dropped: [] });
    net.answer = () => 201;
    assert.deepEqual(await flushOutbox(), { sent: 1, left: 0, dropped: [] });
    assert.equal(net.sent[0].body.outingId, 3);
  });
}

test("an entry the server refuses is dropped and named, the ones around it are sent", async (t) => {
  const net = phone(t, offline);
  await addVisit({ outingId: 1 });
  await snooze(2, 28, "nicht heute");
  await addVisit({ outingId: 3 });
  net.answer = (c) => (c.url.includes("/2/") ? 400 : 201);
  assert.deepEqual(await flushOutbox(), { sent: 2, left: 0, dropped: ["Nicht heute"] });
});

test("one entry the server chokes on does not hold up the others, and stays", async (t) => {
  const net = phone(t, offline);
  await addVisit({ outingId: 1 });
  await addVisit({ outingId: 2 });
  net.answer = (c) => (c.body.outingId === 1 ? 500 : 201);
  assert.deepEqual(await flushOutbox(), { sent: 1, left: 1, dropped: [] });
  assert.equal(net.parked()[0].body.outingId, 1);
});

test("an entry added while a replay runs survives it, whether the replay succeeds or fails", async (t) => {
  for (const [status, left] of [[201, 0], [503, 2]]) {
    const net = phone(t, offline);
    await addVisit({ outingId: 1 });
    let first = true;
    net.answer = async () => {
      if (first) {
        first = false;
        const was = net.answer;
        net.answer = offline;
        await addVisit({ outingId: 2 });
        net.answer = was;
      }
      return status;
    };
    await flushOutbox();
    assert.equal(pendingWrites(), left, `after ${status}`);
  }
});

test("an entry parked by an older version of the app, without an id, is sent once and removed", async (t) => {
  const net = phone(t, () => 201);
  net.store.set(KEY, JSON.stringify([{ method: "POST", path: "/api/visits", body: { outingId: 9 }, label: "Besuch" }]));
  assert.deepEqual(await flushOutbox(), { sent: 1, left: 0, dropped: [] });
  assert.equal(net.sent.length, 1);
});

test("a full storage is reported as not saved", async (t) => {
  const net = phone(t, offline);
  net.full = true;
  await assert.rejects(addVisit({ outingId: 1 }), (err) => err.unsaved === true && /nicht gespeichert/i.test(err.message));
  assert.equal(pendingWrites(), 0);
});

test("more than a hundred entries are all kept", async (t) => {
  phone(t, offline);
  for (let i = 0; i < 105; i += 1) await addVisit({ outingId: i });
  assert.equal(pendingWrites(), 105);
});

test("a gateway that is down at the first attempt parks the entry; a refusal does not", async (t) => {
  for (const status of [502, 503, 504]) {
    const net = phone(t, () => status);
    assert.equal((await addVisit({ outingId: 1 })).queued, true, String(status));
    assert.equal(net.parked().length, 1);
  }
  for (const status of [400, 403, 500]) {
    phone(t, () => status);
    await assert.rejects(addVisit({ outingId: 1 }), (err) => err.status === status);
    assert.equal(pendingWrites(), 0);
  }
});

test("the last word on a place wins: an older parked entry never overrules a newer one", async (t) => {
  const net = phone(t, offline);
  await snooze(7, 28, "nicht heute");
  net.answer = () => 200;
  await unsnooze(7);
  assert.equal(pendingWrites(), 0, "the older snooze is gone once the newer answer arrived");

  net.answer = offline;
  await addBookmark(5);
  await removeBookmark(5);
  await patchFacts(7, { toilets: true });
  await patchFacts(7, { shade: true });
  await patchFacts(7, { toilets: false });
  assert.deepEqual(net.parked().map((e) => [e.method, e.body]), [
    ["DELETE", undefined], ["PATCH", { shade: true }], ["PATCH", { toilets: false }],
  ]);
  // Taking a bell off that never reached the server is what was asked for, not a refusal.
  net.answer = (c) => (c.method === "DELETE" ? 404 : 200);
  assert.deepEqual(await flushOutbox(), { sent: 3, left: 0, dropped: [] });
});

test("a guest session never replays an account's entries into the guest store", async (t) => {
  const net = phone(t, offline);
  await addVisit({ outingId: 1 });
  setGuestSession(true);
  t.after(() => setGuestSession(false));
  assert.deepEqual(await flushOutbox(), { sent: 0, left: 1, dropped: [] });
  assert.equal(net.store.has("wg.guest.v1"), false);
});

// ── a server that never answers ───────────────────────────────────────────────────

const stalled = (call) => new Promise((_resolve, reject) => {
  call.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
});

test("a read that gets no answer ends after ten seconds and says so", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  phone(t, stalled);
  const read = assert.rejects(getMeta(), (err) => err.timeout === true && !err.offline);
  t.mock.timers.tick(10_000);
  await read;
});

test("a visit that gets no answer is parked", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  phone(t, stalled);
  const saved = addVisit({ outingId: 1 });
  t.mock.timers.tick(20_000);
  assert.equal((await saved).queued, true);
});

test("a slow answer is not a missing one: every piece that arrives gives it more time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pipe;
  phone(t, () => new Response(new ReadableStream({ start: (c) => { pipe = c; } })));
  const read = getMeta();
  const turn = () => new Promise((done) => setImmediate(done));
  for (const piece of ['{"tags"', ":[", "]}"]) {
    await turn();
    t.mock.timers.tick(9_000);
    pipe.enqueue(new TextEncoder().encode(piece));
  }
  await turn();
  pipe.close();
  assert.deepEqual((await read).tags, []);
});

const said = (status, body) => new Response(JSON.stringify(body), { status });

test("a visit taken back before it left the phone is never sent", async (t) => {
  const net = phone(t, offline);
  noSignal(t);
  const { clientRef, queued } = await addVisit({ outingId: 3 });
  assert.equal(queued, true);
  await removeVisit({ clientRef, outingId: 3 });
  net.answer = () => 201;
  assert.deepEqual(await flushOutbox(), { sent: 0, left: 0, dropped: [] });
});

test("a visit the server already has is deleted there, also when the phone never heard its number", async (t) => {
  // No answer the first time: the server may have it. Asked again it names the visit.
  const net = phone(t, () => 504);
  const { clientRef } = await addVisit({ outingId: 3 });
  const calls = [];
  net.answer = ({ method, url, body }) => {
    calls.push(`${method} ${url} ${body?.clientRef === clientRef}`);
    return said(200, method === "POST" ? { id: 41, duplicate: true } : { ok: true });
  };
  await removeVisit({ clientRef, outingId: 3 });
  assert.deepEqual(calls, ["POST /api/visits true", "DELETE /api/visits/41 false"]);
  assert.equal(pendingWrites(), 0);
});

test("a visit sent by the replay in the meantime is still taken back", async (t) => {
  const net = phone(t, offline);
  const { clientRef } = await addVisit({ outingId: 3 });
  net.answer = ({ method }) => said(200, method === "POST" ? { id: 41 } : { ok: true });
  const replay = flushOutbox();
  const calls = [];
  const undo = removeVisit({ clientRef, outingId: 3 });
  net.answer = ({ method, url }) => { calls.push(`${method} ${url}`); return said(200, method === "POST" ? { id: 41, duplicate: true } : { ok: true }); };
  await Promise.all([replay, undo]);
  assert.equal(calls.at(-1), "DELETE /api/visits/41");
});

test("deleting a visit waits for a signal, and one that is gone already counts as deleted", async (t) => {
  const net = phone(t, offline);
  assert.deepEqual(await removeVisit({ id: 7, outingId: 3 }), { queued: true });
  net.answer = () => 404;
  assert.deepEqual(await flushOutbox(), { sent: 1, left: 0, dropped: [] });
  assert.deepEqual(await removeVisit({ id: 7, outingId: 3 }), { ok: true });
});

test("a replay without an answer may have arrived, so the visit is deleted on the server too", async (t) => {
  const net = phone(t, offline);
  const { clientRef } = await addVisit({ outingId: 3 });
  net.answer = () => 504;
  await flushOutbox();
  const calls = [];
  net.answer = ({ method, url }) => { calls.push(`${method} ${url}`); return said(200, method === "POST" ? { id: 41, duplicate: true } : { ok: true }); };
  await removeVisit({ clientRef, outingId: 3 });
  assert.deepEqual(calls, ["POST /api/visits", "DELETE /api/visits/41"]);
});

test("what somebody typed waits for the next sign-in when the session has run out", async (t) => {
  const net = phone(t, () => 401);
  assert.equal((await addVisit({ outingId: 3, note: "schön" })).signIn, true);
  assert.deepEqual(await patchFacts(4, { cost_note: "Spende" }), { queued: true, signIn: true });
  net.answer = () => 201;
  assert.deepEqual(await flushOutbox(), { sent: 2, left: 0, dropped: [] });
  assert.equal(net.sent[0].body.note, "schön");

  // The server said no, so it has nothing: taken back here is taken back.
  net.answer = () => 401;
  const { clientRef } = await addVisit({ outingId: 3 });
  assert.deepEqual(await removeVisit({ clientRef, outingId: 3 }), { ok: true });
  assert.equal(pendingWrites(), 0);
});

test("a tap can be made again after the sign-in, and nobody signs in on a tablet or never had an account", async (t) => {
  phone(t, () => 401);
  await assert.rejects(snooze(2, 28), { status: 401 });
  setAccountSession(() => false);
  await assert.rejects(addVisit({ outingId: 3 }), { status: 401 });
  setDeviceSession(() => true);
  await assert.rejects(addVisit({ outingId: 3 }), { gone: true });
  setDeviceSession(() => false);
  assert.equal(pendingWrites(), 0);
});

/** A server that keeps visits, reached over a line that can break after a request has arrived. */
function household(net) {
  const visits = new Map();
  let next = 41;
  const line = { breaks: false };
  net.answer = ({ method, url, body }) => {
    let answer;
    if (method === "POST") {
      const duplicate = visits.has(body.clientRef);
      if (!duplicate) visits.set(body.clientRef, next++);
      answer = said(duplicate ? 200 : 201, { id: visits.get(body.clientRef), duplicate });
    } else {
      const ref = [...visits].find(([, id]) => url === `/api/visits/${id}`)?.[0];
      answer = said(visits.delete(ref) ? 200 : 404, { ok: true });
    }
    if (line.breaks) offline();
    return answer;
  };
  return { visits, line };
}

for (const where of ["the first attempt", "a replay"]) {
  test(`a visit is deleted on the server too when the connection broke after ${where} arrived`, async (t) => {
    const net = phone(t, offline);
    if (where === "a replay") t.mock.getter(globalThis, "navigator", () => ({ onLine: net.signal !== false }));
    net.signal = where !== "a replay";
    const first = where === "a replay" ? await addVisit({ outingId: 3 }) : null;
    const { visits, line } = household(net);
    net.signal = true;
    line.breaks = true;
    const { clientRef } = first ?? await addVisit({ outingId: 3 });
    if (first) await flushOutbox();
    assert.equal(visits.size, 1);
    line.breaks = false;
    await removeVisit({ clientRef, outingId: 3 });
    assert.equal(visits.size, 0);
    assert.equal(pendingWrites(), 0);
  });
}

test("a visit that may have arrived can be taken back without a signal, and is gone after the replay", async (t) => {
  const net = phone(t, offline);
  const { visits, line } = household(net);
  line.breaks = true;
  const { clientRef } = await addVisit({ outingId: 3 });
  assert.deepEqual(await removeVisit({ clientRef, outingId: 3 }), { queued: true });
  assert.equal(pendingWrites(), 1);

  // The line breaks again half way through the replay: still both to do.
  await flushOutbox();
  assert.equal(pendingWrites(), 1);
  line.breaks = false;
  assert.deepEqual(await flushOutbox(), { sent: 1, left: 0, dropped: [] });
  assert.equal(visits.size, 0);
});

test("a replay that starts while a visit is being taken back does not leave it on the server", async (t) => {
  const net = phone(t, () => 504);
  const { clientRef } = await addVisit({ outingId: 3 });
  const { visits, line } = household(net);
  const answer = net.answer;
  let fail;
  let asked = 0;
  // The first question hangs and fails in the end; the replay's own one gets through.
  net.answer = (call) => {
    asked += 1;
    return asked === 1 ? new Promise((_, reject) => { fail = () => reject(new TypeError("offline")); }) : answer(call);
  };
  const undo = removeVisit({ clientRef, outingId: 3 });
  while (!fail) await new Promise((done) => setImmediate(done));
  await flushOutbox();
  fail();
  await undo;
  assert.equal(line.breaks, false);
  assert.equal(visits.size, 0);
  assert.equal(pendingWrites(), 0);
});

test("a visit the server will not let go stays as it was", async (t) => {
  const net = phone(t, () => 504);
  const { clientRef } = await addVisit({ outingId: 3 });
  net.answer = () => 401;
  await assert.rejects(removeVisit({ clientRef, outingId: 3 }), { status: 401 });
  net.answer = ({ method }) => (method === "POST" ? 201 : assert.fail("nothing was taken back"));
  assert.deepEqual(await flushOutbox(), { sent: 1, left: 0, dropped: [] });
});

test("a child whose saving was never confirmed is not added twice", async (t) => {
  const net = phone(t, offline);
  const paul = { name: "Paul", role: "kid", bornYear: 2022, guest: 0, likes: ["wasser"], note: null };
  // A cousin of the same name was there before, and stays as he is.
  const roster = [{ ...paul, id: 1, guest: 1 }];
  const server = (cut) => ({ method, url, body }) => {
    if (method === "GET") return Response.json({ people: roster });
    if (method === "PATCH") return Response.json(Object.assign(roster.find((p) => url.endsWith(`/${p.id}`)), body));
    roster.push({ ...body, id: roster.length + 1, age: 4, initial: "P" });
    if (cut) throw new TypeError("cut off");
    return Response.json(roster.at(-1), { status: 201 });
  };
  const notes = () => roster.map((p) => p.note);
  net.answer = server(false);
  await listPeople();
  net.answer = server(true);
  await assert.rejects(createPerson(paul), { offline: true });
  net.answer = server(false);
  await listPeople(); // the household page, looked at in between
  assert.equal((await createPerson({ ...paul, note: "kurzer Weg" })).id, 2);
  assert.deepEqual(notes(), [null, "kurzer Weg"], "with what was changed in the form since");

  // It never arrived: then it is added, and nobody who was there is written over.
  net.answer = offline;
  await assert.rejects(createPerson({ ...paul, note: "zu Besuch" }));
  net.answer = server(false);
  assert.equal((await createPerson({ ...paul, note: "zu Besuch" })).id, 3);
  assert.deepEqual(notes(), [null, "kurzer Weg", "zu Besuch"]);
});

test("the later of two answers wins, whichever of the two is heard of first", async (t) => {
  const dead = () => { throw new TypeError("dead"); };
  // [the older, the newer, which of them waits in the outbox afterwards]
  for (const [first, second, parked] of [
    [dead, 200, []], [dead, dead, [false]], [200, dead, [false]], [200, 200, []],
    // The newer one was refused, so the older is the last word after all.
    [dead, 500, [true]],
  ]) {
    for (const firstEndsFirst of [false, true]) {
      const label = `${first.name || first}, ${second.name || second}, first ends first: ${firstEndsFirst}`;
      const net = phone(t, offline);
      let release;
      const gate = new Promise((done) => { release = done; });
      net.answer = async ({ body }) => {
        if (body.toilets !== firstEndsFirst) await gate;
        const how = body.toilets ? first : second;
        return typeof how === "function" ? how() : how;
      };
      const older = patchFacts(7, { toilets: true });
      const newer = patchFacts(7, { toilets: false }).catch((err) => err.status);
      if (firstEndsFirst && first === 200) await older;
      if (!firstEndsFirst && second !== 500) await newer;
      const heard = Date.now();
      release();
      await Promise.all([older, newer]);
      assert.deepEqual(net.parked().map((e) => e.body.toilets), parked, label);
      // Whatever the server may have taken of the older one, the one that waits is newer.
      for (const e of net.parked()) assert.ok(e.at >= heard, label);
    }
  }
});

test("an answer sent later says how long ago it was given", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-02T10:00:00Z") });
  const net = phone(t, offline);
  await patchFacts(7, { toilets: true });
  t.mock.timers.setTime(Date.parse("2026-09-04T10:00:00Z"));
  net.answer = () => 200;
  await flushOutbox();
  await patchFacts(7, { shade: true });
  assert.deepEqual(net.sent.map((c) => c.body), [{ toilets: true, ageMs: 2 * 86_400_000 }, { shade: true }]);
});
