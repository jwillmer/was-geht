import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.location = { origin: "https://app.example" };
const browser = {};
Object.defineProperty(globalThis, "navigator", { configurable: true, value: browser });
const said = [];
const el = () => ({
  append() {}, replaceChildren() {}, remove() {}, select() {}, setAttribute() {}, addEventListener() {},
  classList: { add() {} }, style: {},
});
globalThis.document = {
  getElementById: () => el(),
  createElement: el,
  createTextNode: (text) => { said.push(text); return el(); },
  body: el(),
};

const { eventUrl, placeUrl, share } = await import("./share.js");

const named = (name) => Object.assign(new Error(name), { name });

test("a shared place or Termin is its name and a link others can open, nothing more", async () => {
  assert.equal(placeUrl({ slug: "höhle & co", id: 3 }), "https://app.example/ort/h%C3%B6hle%20%26%20co");
  assert.equal(eventUrl({ id: 12 }), "https://app.example/termine/12");
  let sent;
  browser.share = async (what) => { sent = what; };
  await share("Bärenhöhle", "https://app.example/ort/b");
  assert.deepEqual(sent, { title: "Bärenhöhle", text: "Bärenhöhle", url: "https://app.example/ort/b" });
});

test("without a share sheet the link is copied; closing the sheet copies nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [how, copies] of [
    [undefined, true],
    [async () => { throw named("NotAllowedError"); }, true],
    [async () => { throw named("AbortError"); }, false],
  ]) {
    let copied = null;
    browser.share = how;
    browser.clipboard = { writeText: async (text) => { copied = text; } };
    await share("Bärenhöhle", "https://app.example/ort/b");
    assert.equal(copied, copies ? "https://app.example/ort/b" : null);
  }
});
