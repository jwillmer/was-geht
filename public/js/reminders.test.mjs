import assert from "node:assert/strict";
import { test } from "node:test";

const stored = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) },
});

/** The browser this phone is. */
const browser = { userAgent: "Android", maxTouchPoints: 5, standalone: undefined };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: browser });

const { setGuestSession } = await import("./api.js");
const { checkPhone, kindOn, markedLine, markHint, pushMessage, reminderWay, switchKind } = await import("./reminders.js");

/**
 * What the family reads after "Vormerken", for each kind of phone. The one sentence that must
 * never appear on a phone that will not ring is a promise to remind.
 */

const NOW = new Date(2026, 11, 10, 9);
const ev = { id: 7, title: "Markt", next_occurrence: "2026-12-14" };
const READY = { enabled: true, supported: true, secureOrigin: true, permission: "default", subscribed: false, toggles: null };

async function phoneIs(state, { userAgent = "Android", maxTouchPoints = 5 } = {}) {
  Object.assign(browser, { userAgent, maxTouchPoints });
  globalThis.wgPush = { state: async () => ({ ...READY, ...state }) };
  await checkPhone({ force: true });
}

test("„erinnern“ is offered or promised only as far as this phone can", async () => {
  const IPHONE = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" };
  const IPAD = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 };
  const MAC = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 };
  const ON = { subscribed: true, permission: "granted" };
  for (const [state, device, way, text, offer] of [
    [{}, {}, "ask", /Sollen wir euch am Vortag um 18 Uhr auf diesem Telefon erinnern\?/, "ask"],
    [{ ...ON, toggles: { vorgemerkt: true } }, {}, "on", /Wir erinnern euch am Vortag um 18 Uhr\./, null],
    // Registered, for other messages only.
    [{ ...ON, toggles: { vorgemerkt: false, neu: true } }, {}, "on", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    // Permission was taken back in the phone's settings; the subscription is still there.
    [{ ...ON, permission: "denied", toggles: { vorgemerkt: true } }, {}, "blocked", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    [{ supported: false }, IPHONE, "ios", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    [{ supported: false }, IPAD, "ios", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    [{ supported: false }, MAC, "browser", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    [{ supported: false, secureOrigin: false }, {}, "http", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    // A server without push offers it to nobody, whatever the phone could do.
    [{ enabled: false }, {}, "off", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
    [{ enabled: false, supported: false }, IPHONE, "off", /^Vorgemerkt\. Steht unter Listen\.$/, "calendar"],
  ]) {
    await phoneIs(state, device);
    assert.equal(reminderWay(), way);
    const line = markedLine(ev, NOW);
    assert.match(line.text, text, way);
    assert.equal(line.offer, offer, way);
  }
});

test("nothing is promised about a Termin that is off, runs today, or whose reminder has passed", async () => {
  await phoneIs({ subscribed: true, permission: "granted", toggles: { vorgemerkt: true } });
  for (const [change, now, offer] of [
    [{ cancelled: true }, NOW, null],
    // The server has no calendar file for these two.
    [{ next_occurrence: "2026-12-10", full: true }, NOW, null],
    [{ next_occurrence: "2026-12-10", drive_minutes: 75 }, NOW, null],
    [{ next_occurrence: "2026-12-10" }, NOW, "calendar"],
    [{ next_occurrence: "2026-12-11" }, new Date(2026, 11, 10, 19), "calendar"],
  ]) assert.deepEqual(markedLine({ ...ev, ...change }, now), { text: "Vorgemerkt. Steht unter Listen.", offer });
  assert.match(markedLine({ ...ev, next_occurrence: "2026-12-11" }, NOW).text, /heute um 18 Uhr/);
});

test("a guest is told where the Termin stands, never that the app reminds", async () => {
  await phoneIs({ subscribed: true, permission: "granted", toggles: { vorgemerkt: true } });
  setGuestSession(true);
  try {
    assert.deepEqual(markedLine(ev, NOW), { text: "Vorgemerkt. Steht unter Listen.", offer: "calendar" });
    assert.equal(markHint({ ...ev, next_occurrence: "2999-01-01" }), "steht dann unter Listen");
  } finally {
    setGuestSession(false);
  }
});

test("the first switch registers for that kind alone, and one that is refused goes back", async () => {
  await phoneIs({});
  const sent = [];
  globalThis.wgPush.setToggles = async (kinds) => { sent.push(kinds); return kinds; };
  await switchKind("vorgemerkt", true);
  assert.deepEqual(sent, [{ vorgemerkt: true, tagesueberblick: false, neu: false }]);
  assert.equal(reminderWay(), "on");

  globalThis.wgPush.setToggles = async () => { throw new Error("network down"); };
  await assert.rejects(switchKind("neu", true));
  assert.equal(kindOn("neu"), false);
  assert.equal(kindOn("vorgemerkt"), true);
});

test("after a failure the next bell asks again, after a no it does not", async () => {
  for (const [thrown, offer] of [
    ["Registration failed - push service error", "ask"],
    ["GET /api/push/config -> 502", "ask"],
    ["Benachrichtigungen wurden nicht erlaubt.", "calendar"],
  ]) {
    stored.clear();
    await phoneIs({});
    globalThis.wgPush.setToggles = async () => { throw new Error(thrown); };
    await assert.rejects(switchKind("vorgemerkt", true));
    assert.equal(markedLine(ev, NOW).offer, offer, thrown);
  }
});

test("a phone that cannot be asked about keeps what was known, and promises nothing new", async () => {
  await phoneIs({});
  globalThis.wgPush = { state: async () => { throw new Error("offline"); } };
  await checkPhone({ force: true });
  assert.equal(reminderWay(), "ask");
});

test("a switch that went back says why in plain words, for every reason push-client.js throws", () => {
  for (const [thrown, said] of [
    ["Dieser Browser kann keine Benachrichtigungen empfangen.", /Dieser Browser kann keine Erinnerungen/],
    ["Benachrichtigungen brauchen die https-Adresse.", /mit https beginnt/],
    ["Benachrichtigungen wurden nicht erlaubt.", /in seinen Einstellungen/],
    ["Auf dem Server sind keine Push-Schlüssel hinterlegt.", /noch nicht eingerichtet/],
    ["GET /api/push/config -> 502", /in ein paar Minuten/],
  ]) assert.match(pushMessage(new Error(thrown)), said);
});

test("the last switch off takes this phone off the server", async () => {
  await phoneIs({ subscribed: true, permission: "granted", toggles: { vorgemerkt: true } });
  let gone = 0;
  globalThis.wgPush.unsubscribe = async () => { gone += 1; return true; };
  await switchKind("vorgemerkt", false);
  assert.equal(gone, 1);
  assert.equal(reminderWay(), "ask");
});

test("an answer that was on its way before a tap on a switch does not undo it", async () => {
  await phoneIs({});
  let answer;
  globalThis.wgPush = { state: () => new Promise((resolve) => { answer = resolve; }), setToggles: async (kinds) => kinds };
  const check = checkPhone({ force: true, patient: true });
  await switchKind("vorgemerkt", true);
  answer(READY);
  await check;
  assert.equal(reminderWay(), "on");
  assert.equal(kindOn("vorgemerkt"), true);
});
