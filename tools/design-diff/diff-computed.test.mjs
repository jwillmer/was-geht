import { test } from "node:test";
import assert from "node:assert/strict";
import { diffCaptures, pair } from "./diff-computed.mjs";

/** A capture element, with only the properties a test cares about. */
function el(depth, tag, text, style = {}, box = { w: 0, h: 0 }) {
  return { depth, tag, text, style, box };
}

function capture(elements) {
  return { href: "test", root: "body", captured: "", elements };
}

const propsOf = (result) => result.changed.flatMap((c) => c.diffs.map((d) => d.prop));

// ── pairing ───────────────────────────────────────────────────────────────────────

test("elements pair on their text, across a different tree shape", () => {
  // The same German string identifies the same element far better than position: the mock has
  // an extra wrapper here, so "Kalender" sits at a different depth on the two sides.
  const ref = [el(3, "span", "Heute und nur heute"), el(4, "button", "Kalender →")];
  const app = [el(3, "span", "Heute und nur heute"), el(6, "button", "Kalender →")];
  const { pairs, unpairedRef, unpairedApp } = pair(ref, app);
  assert.deepEqual(pairs, [[0, 0], [1, 1]]);
  assert.deepEqual([unpairedRef, unpairedApp], [[], []]);
});

test("a textless element pairs on depth and tag when it is the only candidate", () => {
  const ref = [el(2, "div", ""), el(3, "i", "")];
  const app = [el(2, "div", ""), el(3, "i", "")];
  assert.deepEqual(pair(ref, app).pairs, [[0, 0], [1, 1]]);
});

test("the same text appearing an unequal number of times is declined", () => {
  // "bis" twice in the mock and once in the app: there is no way to know which one it is, and
  // pairing the first of each reports a difference between two elements that are not the same
  // element. Nothing downstream can tell them apart either, so nothing is paired.
  const ref = [el(4, "span", "bis"), el(4, "span", "bis")];
  const app = [el(4, "span", "bis")];
  const { pairs, unpairedRef, unpairedApp } = pair(ref, app);
  assert.deepEqual(pairs, []);
  assert.deepEqual([unpairedRef, unpairedApp], [[0, 1], [0]]);
});

test("a declined text group is still rescued when depth and tag are unambiguous", () => {
  // Same "bis" twice, but only one of them sits at the app's depth, so that pairing is safe.
  const ref = [el(4, "span", "bis"), el(9, "span", "bis")];
  const app = [el(9, "span", "bis")];
  const { pairs, unpairedRef } = pair(ref, app);
  assert.deepEqual(pairs, [[1, 0]]);
  assert.deepEqual(unpairedRef, [0]);
});

test("the same text appearing equally often pairs in document order", () => {
  const ref = [el(4, "span", "bis"), el(9, "span", "bis")];
  const app = [el(3, "span", "bis"), el(7, "span", "bis")];
  assert.deepEqual(pair(ref, app).pairs, [[0, 0], [1, 1]]);
});

test("an ambiguous depth and tag group is declined, not guessed", () => {
  // Two candidates on each side and nothing to tell them apart. Guessing here lines up
  // elements that are not the same element and reports every property as drift.
  const ref = [el(2, "div", ""), el(2, "div", "")];
  const app = [el(2, "div", ""), el(2, "div", "")];
  const { pairs, unpairedRef, unpairedApp } = pair(ref, app);
  assert.deepEqual(pairs, []);
  assert.deepEqual([unpairedRef, unpairedApp], [[0, 1], [0, 1]]);
});

test("elements whose text is data, not chrome, still pair by depth and tag", () => {
  // The mock's invented event title and the app's real one are the same element.
  const ref = [el(5, "h3", "Kinderflohmarkt & Dorffest", { "font-size": "18px" })];
  const app = [el(5, "h3", "Was wächst auf dem Dach?", { "font-size": "17px" })];
  assert.deepEqual(pair(ref, app).pairs, [[0, 0]]);
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app))), ["font-size"]);
});

test("what cannot be paired is reported but does not fail", () => {
  // The mock listed four invented rows where the app has two real ones.
  const ref = [el(4, "li", "Row A"), el(4, "li", "Row B"), el(4, "li", "Row C")];
  const app = [el(4, "li", "Row A")];
  const result = diffCaptures(capture(ref), capture(app));
  assert.equal(result.changed.length, 0);
  assert.equal(result.unpairedRef.length, 2);
  assert.equal(result.unpairedApp.length, 0);
});

// ── what is reported ──────────────────────────────────────────────────────────────

test("a size, weight or letter-spacing difference is reported", () => {
  const ref = [el(7, "button", "Kalender", { "font-size": "11px", "font-weight": "400", "letter-spacing": "0.66px" })];
  const app = [el(7, "button", "Kalender", { "font-size": "10.5px", "font-weight": "600", "letter-spacing": "0.84px" })];
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app))), ["font-size", "font-weight", "letter-spacing"]);
});

test("spelling of the same computed value is not reported", () => {
  const ref = [el(7, "span", "x", { color: "rgb(29, 32, 36)", padding: "0px" })];
  const app = [el(7, "span", "x", { color: "#1D2024", padding: "0" })];
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app))), []);
});

test("box size is ignored by default and compared behind the flag", () => {
  // Real data makes legitimately different widths, so width is not evidence on its own.
  const ref = [el(5, "p", "", {}, { w: 320, h: 40 })];
  const app = [el(5, "p", "", {}, { w: 288, h: 40 })];
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app))), []);
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app), { box: true })), ["box.w"]);
});

test("--ignore drops a named property and nothing else", () => {
  const ref = [el(7, "span", "x", { "font-family": '"IBM Plex Mono", monospace', "font-size": "11px" })];
  const app = [el(7, "span", "x", { "font-family": '"Plex Mono", ui-monospace', "font-size": "10.5px" })];
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app))), ["font-family", "font-size"]);
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app), { ignore: ["font-family"] })), ["font-size"]);
});

test("a property missing from the app side is reported, not skipped", () => {
  const ref = [el(7, "span", "x", { "text-align": "center" })];
  const app = [el(7, "span", "x", {})];
  const result = diffCaptures(capture(ref), capture(app));
  assert.deepEqual(result.changed[0].diffs, [{ prop: "text-align", want: "center", have: null }]);
});

test("a property missing from the MOCK side is reported too", () => {
  // A stale fixture captured before a property was added to the capture list would otherwise
  // stop covering that property silently, while the tool still printed no drift.
  const ref = [el(7, "span", "x", {})];
  const app = [el(7, "span", "x", { "border-radius": "999px" })];
  const result = diffCaptures(capture(ref), capture(app));
  assert.deepEqual(result.changed[0].diffs, [{ prop: "border-radius", want: null, have: "999px" }]);
});

test("--ignore reaches box keys as well as style keys", () => {
  const ref = [el(5, "p", "", { display: "block" }, { w: 320, h: 40 })];
  const app = [el(5, "p", "", { display: "flex" }, { w: 288, h: 40 })];
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app), { box: true })), ["display", "box.w"]);
  assert.deepEqual(propsOf(diffCaptures(capture(ref), capture(app), { box: true, ignore: ["box.w"] })), ["display"]);
});

test("the pair count is reported, so a run that compared nothing cannot look clean", () => {
  const ref = [el(4, "li", "Row A"), el(4, "li", "Row B")];
  const app = [el(9, "section", "Something else")];
  const result = diffCaptures(capture(ref), capture(app));
  assert.equal(result.paired, 0);
  assert.equal(result.changed.length, 0);
});
