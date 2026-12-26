import assert from "node:assert/strict";
import { test } from "node:test";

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

const { notifications, pushMessage } = await import("./notifs.js");
const { refreshMarks } = await import("./state.js");

test("the bell says that a marked Termin is off, although the calendar no longer lists it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-04T09:00:00") });
  const marked = { kind: "event", id: 7, title: "Markt", next_occurrence: "2026-09-05", starts_at: "2026-09-05T10:00:00", cancelled: true };
  t.mock.method(globalThis, "fetch", async (url) =>
    new Response(JSON.stringify(String(url).startsWith("/api/bookmarks") ? { ids: [7], items: [marked] } : { items: [] })));
  await refreshMarks();
  const [item] = await notifications({ force: true });
  assert.equal(item.title, "Markt: Fällt aus");
});

test("a switch that went back says why in plain words, for every reason push-client.js throws", () => {
  for (const [thrown, ios, said] of [
    ["Dieser Browser kann keine Benachrichtigungen empfangen.", false, /Dieser Browser kann keine Erinnerungen/],
    ["Dieser Browser kann keine Benachrichtigungen empfangen.", true, /Home-Bildschirm/],
    ["Benachrichtigungen brauchen die https-Adresse.", false, /mit https beginnt/],
    ["Benachrichtigungen wurden nicht erlaubt.", false, /in seinen Einstellungen/],
    ["Auf dem Server sind keine Push-Schlüssel hinterlegt.", false, /noch nicht eingerichtet/],
    ["GET /api/push/config -> 502", false, /in ein paar Minuten/],
  ]) assert.match(pushMessage(new Error(thrown), ios), said);
});
