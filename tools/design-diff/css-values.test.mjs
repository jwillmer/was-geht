import { test } from "node:test";
import assert from "node:assert/strict";
import { normalise, sameValue } from "./css-values.mjs";

// ── spelling, which must be silenced ──────────────────────────────────────────────

test("a leading zero is optional, on a negative number too", () => {
  assert.ok(sameValue("-0.01em", "-.01em"));
  assert.ok(sameValue("0.5", ".5"));
});

test("a font stack differs by quoting and spacing, not by typeface", () => {
  assert.ok(sameValue('"Plex Mono", ui-monospace, Menlo', "'Plex Mono',ui-monospace,Menlo"));
});

test("hex and rgb() are the same colour, and a zero length is a zero length", () => {
  assert.ok(sameValue("rgb(255, 255, 255)", "#fff"));
  assert.ok(sameValue("0px", "0"));
});

test("an alpha the capture cannot tell apart is silenced", () => {
  // Measured in Chrome: `rgba(0,0,0,.045)` comes back out as `rgba(0, 0, 0, 0.043)`, because
  // both are 11/255. The capture cannot record a finer difference than that.
  assert.ok(sameValue("rgba(0, 0, 0, 0.043)", "rgba(0,0,0,.045)"));
});

// ── real differences, which must survive ──────────────────────────────────────────

test("a different size, weight or spacing is reported", () => {
  assert.ok(!sameValue("15px", "14px"));
  assert.ok(!sameValue("0.04em", "0.05em"));
  assert.ok(!sameValue("-0.01em", "-0.015em"));
  assert.ok(!sameValue("600", "700"));
});

test("a whole step of alpha is a real difference", () => {
  // 0.043 is 11/255 and 0.047 is 12/255.
  assert.ok(!sameValue("rgba(0, 0, 0, 0.043)", "rgba(0,0,0,.047)"));
});

test("a different colour is reported", () => {
  assert.ok(!sameValue("rgb(29, 32, 36)", "rgb(84, 87, 91)"));
});

test("an unset value is not the same as a set one", () => {
  assert.ok(!sameValue("normal", "14.91px"));
  assert.ok(!sameValue("15px", undefined));
});

test("normalise leaves a value it does not understand alone", () => {
  assert.equal(normalise("repeat(auto-fit, minmax(150px, 1fr))"), "repeat(auto-fit,minmax(150px,1fr))");
});
