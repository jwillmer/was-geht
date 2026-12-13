import test from "node:test";
import assert from "node:assert/strict";
import { PENDING_KEY, TARGET, boot, codeFromFragment } from "./haushalt.js";

/**
 * The invite page as far as it can be read without a browser: the code comes out of the fragment
 * and out of the address bar at once, waits in sessionStorage, and never travels in a URL.
 */

test("the code is read from `#code=` only", () => {
  assert.equal(codeFromFragment("#code=abcde-fghjk"), "ABCDE-FGHJK");
  assert.equal(codeFromFragment("#ABCDE-FGHJK"), null);
  assert.equal(codeFromFragment("#code=nicht-gut"), null);
  assert.equal(codeFromFragment(""), null);
});

function fakePage(hash, me) {
  const stored = new Map();
  const page = {
    replaced: [],
    went: null,
    fetched: [],
    note: { textContent: "", hidden: true },
    stored,
  };
  page.env = {
    location: {
      hash,
      pathname: "/haushalt",
      replace: (to) => { page.went = to; },
    },
    history: { replaceState: (_s, _t, url) => { page.replaced.push(url); page.env.location.hash = ""; } },
    sessionStorage: {
      setItem: (k, v) => stored.set(k, v),
      getItem: (k) => stored.get(k) ?? null,
      removeItem: (k) => stored.delete(k),
    },
    document: { getElementById: () => page.note },
    fetch: async (url) => {
      page.fetched.push(url);
      return { ok: true, json: async () => me };
    },
  };
  return page;
}

test("signed in: the code is cleared from the address, kept for the tab, and the app opens Haushalt", async () => {
  const page = fakePage("#code=ABCDE-FGHJK", { mode: "on", viewer: { kind: "user" } });
  await boot(page.env);
  assert.deepEqual(page.replaced, ["/haushalt"]);
  assert.equal(page.stored.get(PENDING_KEY), "ABCDE-FGHJK");
  assert.equal(page.went, TARGET);
  for (const url of [...page.fetched, page.went, ...page.replaced]) assert.doesNotMatch(url, /ABCDE/);
});

test("signed out: the page goes to the sign-in and back to /haushalt, without the code", async () => {
  const page = fakePage("#code=ABCDE-FGHJK", { mode: "on", viewer: null });
  await boot(page.env);
  assert.equal(page.went, "/login?weiter=%2Fhaushalt");
  assert.equal(page.stored.get(PENDING_KEY), "ABCDE-FGHJK");
});

test("back from the sign-in, the waiting code is still there and the app opens", async () => {
  const page = fakePage("", { mode: "on", viewer: { kind: "user" } });
  page.stored.set(PENDING_KEY, "ABCDE-FGHJK");
  await boot(page.env);
  assert.deepEqual(page.replaced, []);
  assert.equal(page.went, TARGET);
  assert.equal(page.stored.get(PENDING_KEY), "ABCDE-FGHJK");
});

test("a paired tablet cannot join and drops the code", async () => {
  const page = fakePage("#code=ABCDE-FGHJK", { mode: "on", viewer: { kind: "device" } });
  await boot(page.env);
  assert.equal(page.went, null);
  assert.equal(page.stored.has(PENDING_KEY), false);
  assert.equal(page.note.hidden, false);
});
