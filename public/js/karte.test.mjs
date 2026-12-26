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
const { offersAssistant } = await import("./karte.js");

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
