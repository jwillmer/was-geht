import test from "node:test";
import assert from "node:assert/strict";
import { createNav } from "./nav.js";

/**
 * A browser's history, as far as the app uses it: `go` answers later, as the real one does; a
 * new address drops what lay ahead and has no state; the events fire in the browser's order.
 */
function browser(start, entries = [{ hash: start, state: null }], at = entries.length - 1) {
  const listeners = { popstate: [], hashchange: [] };
  const fire = (name) => listeners[name].forEach((fn) => fn());
  const pending = [];
  const w = { left: false };
  const here = () => entries[at];
  w.history = {
    get state() { return here().state; },
    replaceState: (state) => { here().state = structuredClone(state); },
    pushState: (state) => { entries.splice(at + 1); entries.push({ hash: here().hash, state: structuredClone(state) }); at += 1; },
    go: (by) => pending.push(() => {
      if (at + by < 0) { w.left = true; return; }
      const was = here().hash;
      at += by;
      fire("popstate");
      if (here().hash !== was) fire("hashchange");
    }),
  };
  const open = (hash, replace) => {
    if (hash === here().hash) { here().state = null; fire("popstate"); return; }
    if (!replace) { entries.splice(at + 1); at += 1; }
    entries[at] = { hash, state: null };
    fire("popstate");
    pending.push(() => fire("hashchange"));
  };
  w.location = { get hash() { return here().hash; }, set hash(h) { open(h); }, replace: (h) => open(h, true) };
  w.addEventListener = (name, fn) => listeners[name].push(fn);
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) {
      await new Promise((done) => setImmediate(done));
      pending.shift()?.();
    }
  };
  return { w, entries, settle, userBack: async () => { w.history.go(-1); await settle(); }, userLink: async (h) => { open(h); await settle(); } };
}

function app(b) {
  const layers = [];
  const drawn = [];
  const nav = createNav({
    window: b.w,
    layerCount: () => layers.length,
    closeTopLayer: () => layers.pop()?.(),
    render: () => { layers.length = 0; drawn.push(b.w.location.hash); },
    home: () => "#/heute",
  });
  const open = (onClose = () => {}) => { layers.push(onClose); nav.layersChanged(); };
  const close = () => { layers.pop()(); nav.layersChanged(); };
  return { nav, layers, drawn, open, close };
}

test("the phone's back button closes the sheet and stays on the page", async () => {
  const b = browser("#/heute");
  const a = app(b);
  await b.userLink("#/termine");
  a.open();
  await b.settle();
  await b.userBack();
  assert.deepEqual([a.layers.length, b.w.location.hash, a.drawn], [0, "#/termine", ["#/termine"]]);
  await b.userBack();
  assert.equal(b.w.location.hash, "#/heute", "the next one leaves the page");
});

test("a sheet closed with its own button leaves nothing behind to go back through", async () => {
  const b = browser("#/heute");
  const a = app(b);
  await b.userLink("#/termine");
  a.open();
  await b.settle();
  a.close();
  await b.settle();
  await b.userBack();
  assert.equal(b.w.location.hash, "#/heute");
});

test("back closes the upper of two layers first, and a screen may reopen the sheet it came from", async () => {
  const b = browser("#/heute");
  const a = app(b);
  a.open();
  await b.settle();
  a.close();
  a.open(() => a.open()); // Einstellungen gives way to the household screen
  a.open(); // a person on top of it
  await b.settle();
  await b.userBack();
  assert.equal(a.layers.length, 1);
  await b.userBack();
  assert.equal(a.layers.length, 1, "Einstellungen are back");
  await b.userBack();
  assert.equal(a.layers.length, 0);
  assert.equal(b.w.left, false);
});

test("a link followed out of a screen goes back to the page the screen was opened on", async () => {
  const b = browser("#/heute");
  const a = app(b);
  a.open();
  await b.settle();
  a.nav.navigate("#/termin/7");
  await b.settle();
  assert.equal(b.w.location.hash, "#/termin/7");
  await b.userBack();
  assert.equal(b.w.location.hash, "#/heute");
});

test("„Zurück“ on a shared link goes to the start page, not out of the app", async () => {
  const b = browser("#/ort/see");
  const a = app(b);
  a.nav.back();
  await b.settle();
  assert.deepEqual([b.w.location.hash, b.w.left], ["#/heute", false]);
  // Back and forth does not add up to pages that were never there.
  await b.userBack();
  a.nav.back();
  await b.settle();
  assert.deepEqual([b.w.location.hash, b.w.left], ["#/heute", false]);
});

test("hiding a place closes its sheet and goes back one page", async () => {
  const b = browser("#/stapel");
  const a = app(b);
  await b.userLink("#/ort/see");
  a.open();
  await b.settle();
  a.close();
  a.nav.back();
  await b.settle();
  assert.equal(b.w.location.hash, "#/stapel");
});

test("a reload under an open sheet keeps the way back", async () => {
  const b = browser(null, [
    { hash: "#/heute", state: { i: 0, g: 0 } }, { hash: "#/termine", state: { i: 1, g: 0 } }, { hash: "#/termine", state: { i: 1, g: 1 } },
  ]);
  const a = app(b);
  await b.settle();
  a.nav.back();
  await b.settle();
  assert.equal(b.w.location.hash, "#/heute");
});

test("a link to the page already open does not lose the way back", async () => {
  const b = browser("#/heute");
  const a = app(b);
  await b.userLink("#/termine");
  await b.userLink("#/termine");
  a.nav.back();
  await b.settle();
  assert.equal(b.w.location.hash, "#/heute");
});
