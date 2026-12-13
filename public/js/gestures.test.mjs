import test from "node:test";
import assert from "node:assert/strict";

/**
 * The swipe, tested against a stub DOM.
 *
 * There is no browser in this repo's test run and this is the one piece of front-end code
 * where that matters: every rule in it is a refusal, and a refusal that silently stops
 * refusing looks exactly like a working feature until the deck starts navigating away
 * mid-fling. So the handlers are driven directly, with the smallest DOM that can express
 * "this element is inside that one" and "this box scrolls sideways".
 */

// ── the smallest DOM that the module actually uses ────────────────────────────────

class El {
  constructor(sel = "", { scrollWidth = 0, clientWidth = 0, overflowX = "visible" } = {}) {
    this.sel = sel;                 // the selectors this element itself matches
    this.parentElement = null;
    this.children = [];
    this.style = {};
    this.scrollWidth = scrollWidth;
    this.clientWidth = clientWidth;
    this.overflowX = overflowX;
    this.id = "";
  }

  add(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  /** Only the shapes the module passes: a comma-separated list of simple selectors. */
  matches(selector) {
    return selector.split(",").some((raw) => {
      const s = raw.trim();
      // "#sheet-root > *" — any element whose parent carries that id.
      const child = /^#([\w-]+)\s*>\s*\*$/.exec(s);
      if (child) return this.parentElement?.id === child[1];
      // Class selectors only, which is all the module uses besides the child form above.
      return s.startsWith(".") && this.sel.split(" ").includes(s.slice(1));
    });
  }

  closest(selector) {
    for (let n = this; n; n = n.parentElement) if (n.matches(selector)) return n;
    return null;
  }

  contains(other) {
    for (let n = other; n; n = n.parentElement) if (n === this) return true;
    return false;
  }

  querySelector(selector) {
    for (const c of this.children) {
      if (c.matches(selector)) return c;
      const deep = c.querySelector(selector);
      if (deep) return deep;
    }
    return null;
  }
}

/** Install the module against a fresh stub world and return the handles a test needs. */
async function world({ deck = false } = {}) {
  const listeners = new Map();
  const view = new El("");
  view.id = "view";

  const doc = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    getElementById: (id) => (id === "view" ? view : null),
  };

  const back = [];
  const forward = [];
  const ctx = { back: () => back.push(1) };

  globalThis.document = doc;
  globalThis.window = { innerWidth: 400, history: { forward: () => forward.push(1) } };
  globalThis.getComputedStyle = (el) => ({ overflowX: el.overflowX });

  const { installSwipeNav } = await import(`./gestures.js?${Math.random()}`);
  installSwipeNav(ctx);

  if (deck) view.add(new El("deck-card")).add(new El("inner"));

  const fire = (type, event) => listeners.get(type)?.(event);
  const touch = (target, x, y) => ({
    touches: [{ clientX: x, clientY: y }],
    target,
    preventDefault() { this.prevented = true; },
    prevented: false,
  });

  /** One whole gesture: down at (x,y), a move to (x+dx, y+dy), then up. */
  const swipe = (target, x, y, dx, dy = 0) => {
    fire("touchstart", touch(target, x, y));
    const move = touch(target, x + dx, y + dy);
    fire("touchmove", move);
    fire("touchend", {});
    return move;
  };

  return { view, back, forward, swipe, fire, touch };
}

// ── what it must do ───────────────────────────────────────────────────────────────

test("a right swipe in the middle of an ordinary page goes back", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  w.swipe(page, 200, 300, 120);
  assert.deepEqual(w.back, [1]);
  assert.deepEqual(w.forward, []);
});

test("a left swipe asks the browser to go forward", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  w.swipe(page, 200, 300, -120);
  assert.deepEqual(w.forward, [1]);
  assert.deepEqual(w.back, []);
});

test("a nudge shorter than the trigger does nothing", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  w.swipe(page, 200, 300, 40);
  assert.deepEqual(w.back, []);
});

// ── what it must refuse ───────────────────────────────────────────────────────────

test("a swipe that starts in the phone's own edge band is never ours", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  for (const x of [0, 20, 39, 361, 380, 399]) {
    const move = w.swipe(page, x, 300, 150);
    // Not merely "does not navigate": it must not preventDefault either, or the system
    // gesture is fighting us for the same swipe.
    assert.equal(move.prevented, false, `x=${x} was intercepted`);
  }
  assert.deepEqual(w.back, [], "the edge band navigated");
});

test("a swipe that starts on a deck card belongs to the card", async () => {
  const w = await world({ deck: true });
  const card = w.view.querySelector(".deck-card");
  w.swipe(card.children[0], 200, 300, 150);
  assert.deepEqual(w.back, []);
});

test("on a screen with a deck on it, NO page swipe is ours — not even beside the card", async () => {
  const w = await world({ deck: true });
  // The empty space next to the card. A second meaning for the same gesture, a few
  // centimetres away from the first, is a coin toss rather than a feature.
  const beside = w.view.add(new El("deckwrap"));
  const move = w.swipe(beside, 200, 300, 150);
  assert.deepEqual(w.back, []);
  assert.equal(move.prevented, false);
});

test("the map keeps its own panning", async () => {
  const w = await world();
  const map = w.view.add(new El("maplibregl-map"));
  w.swipe(map.add(new El("maplibregl-canvas")), 200, 300, 150);
  assert.deepEqual(w.back, []);
});

test("a row of chips that scrolls sideways keeps its scroll", async () => {
  const w = await world();
  const chips = w.view.add(new El("chips", { scrollWidth: 800, clientWidth: 360, overflowX: "auto" }));
  w.swipe(chips.add(new El("chip")), 200, 300, 150);
  assert.deepEqual(w.back, []);
});

test("a box wider than its content is not a scroller and does not block the swipe", async () => {
  const w = await world();
  const box = w.view.add(new El("panel", { scrollWidth: 360, clientWidth: 360, overflowX: "auto" }));
  w.swipe(box.add(new El("p")), 200, 300, 150);
  assert.deepEqual(w.back, [1]);
});

test("a sheet over the page navigates nothing underneath it", async () => {
  const w = await world();
  const sheetRoot = new El("");
  sheetRoot.id = "sheet-root";
  const sheet = sheetRoot.add(new El("sheet"));
  w.swipe(sheet, 200, 300, 150);
  assert.deepEqual(w.back, []);
});

test("a mostly vertical drag is a scroll, whatever it does sideways later", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  w.fire("touchstart", w.touch(page, 200, 300));
  // The lock is decided here — 20 across, 60 down — and must not be revisited.
  w.fire("touchmove", w.touch(page, 220, 360));
  w.fire("touchmove", w.touch(page, 400, 380));
  w.fire("touchend", {});
  assert.deepEqual(w.back, []);
});

test("two fingers are a pinch, not a swipe", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  w.fire("touchstart", {
    touches: [{ clientX: 180, clientY: 300 }, { clientX: 260, clientY: 300 }],
    target: page,
    preventDefault() {},
  });
  w.fire("touchmove", w.touch(page, 330, 300));
  w.fire("touchend", {});
  assert.deepEqual(w.back, []);
});

test("once the gesture is ours the page stops scrolling under it", async () => {
  const w = await world();
  const page = w.view.add(new El("body"));
  const move = w.swipe(page, 200, 300, 150);
  assert.equal(move.prevented, true);
  // And it snaps back rather than leaving the view pushed sideways.
  assert.equal(w.view.style.transform, "");
});
