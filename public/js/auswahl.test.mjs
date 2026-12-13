import test from "node:test";
import assert from "node:assert/strict";
import { MAX_SELECTION, parseSelection } from "./auswahl.js";

/**
 * The selection link as the page reads it. The renderers need a browser, which this repo's
 * test run does not have; what can go wrong without one is which link counts as readable.
 */

test("a selection link is read in its order, without repeats", () => {
  assert.deepEqual(parseSelection("o12,e5,o7"), ["o12", "e5", "o7"]);
  assert.deepEqual(parseSelection("o12,e5,o12,e05"), ["o12", "e5"]);
});

test("a link the page cannot read is no selection at all, not a part of one", () => {
  for (const arg of [null, undefined, "", "o12,", ",o12", "x1", "O12", "o-1", "o1.5", "o12;e5", "o 12", "o"]) {
    assert.equal(parseSelection(arg), null, String(arg));
  }
  const many = Array.from({ length: MAX_SELECTION + 1 }, (_, i) => `o${i + 1}`).join(",");
  assert.equal(parseSelection(many), null);
  assert.equal(parseSelection(many.split(",").slice(0, MAX_SELECTION).join(","))?.length, MAX_SELECTION);
});
