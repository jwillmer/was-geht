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
const { offersAssistant, readAsLine } = await import("./karte.js");

test("the assistant is offered after a sentence, not after a word, and never once it was declined", () => {
  for (const [query, offered] of [
    ["Drachenturm", false],
    ["Höhle, Regen", false],
    ["  Höhle - Regen ", false],
    ["Höhle bei Regen", true],
    ["wo können die Kinder klettern?", true],
  ]) assert.equal(offersAssistant(query), offered, query);

  stored.set("wg.ai.hint.v1", "off");
  assert.equal(offersAssistant("Höhle bei Regen"), false);
});

test("the search says what it took a word for, and nothing when it took it as said", () => {
  for (const [readAs, line] of [
    [[{ word: "schwimmbad", as: "Freibad oder Hallenbad" }], "Gesucht nach: Freibad, Hallenbad"],
    [[{ word: "regen", as: "als drinnen erfasst" }, { word: "klo", as: "Toilette am Ort oder in der Nähe erfasst" }],
      "Gesucht nach: drinnen, Toilette am Ort oder in der Nähe"],
    [[{ word: "burg", as: "Burg" }, { word: "ritter", as: "Burg" }], "Gesucht nach: Burg"],
    [[{ word: "spielplatz", as: "Spielplatz" }], null],
    [undefined, null],
  ]) assert.equal(readAsLine(readAs), line);
});
