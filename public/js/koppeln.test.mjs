import test from "node:test";
import assert from "node:assert/strict";
import { DEVICE_GONE, boot, codeFromFragment, normaliseCode } from "./koppeln.js";
import { DEVICE_GONE as APP_DEVICE_GONE } from "./device.js";

/**
 * The pairing page as far as it can be read without a browser: which text counts as a code,
 * and in what form it is sent. The server applies the same reading (`src/api/devices.ts`);
 * the page only spares the family a round trip for a typo.
 */

test("a code is read the way Crockford base32 is meant to be read", () => {
  assert.equal(normaliseCode("ABCDE-FGHJK"), "ABCDE-FGHJK");
  assert.equal(normaliseCode("abcde fghjk"), "ABCDE-FGHJK");
  assert.equal(normaliseCode(" abcdefghjk "), "ABCDE-FGHJK");
  // O is zero, I and L are one: the letters people misread are not separate characters.
  assert.equal(normaliseCode("OOOOO-ILILI"), "00000-11111");
});

test("anything that cannot be one of our codes is no code", () => {
  for (const typed of [null, undefined, 42, "", "ABCDE", "ABCDE-FGHJKM", "ABCDE-FGHJU", "ABCDE_FGHJK", "ÄBCDE-FGHJK"]) {
    assert.equal(normaliseCode(typed), null, String(typed));
  }
});

test("the code comes from the fragment of the link, not from anywhere else", () => {
  assert.equal(codeFromFragment("#ABCDE-FGHJK"), "ABCDE-FGHJK");
  assert.equal(codeFromFragment("#abcde-fghjk"), "ABCDE-FGHJK");
  assert.equal(codeFromFragment(""), null);
  assert.equal(codeFromFragment("#"), null);
  assert.equal(codeFromFragment("#nicht-gut"), null);
});

/**
 * Just enough of a browser for `boot`: the page's elements by id, an address with a fragment, a
 * history that records `replaceState`, and a `fetch` that records what was sent.
 */
function fakePage(hash, answer = { status: 200, body: { ok: true } }, search = "") {
  const element = () => {
    const listeners = {};
    return {
      hidden: true,
      value: "",
      textContent: "",
      disabled: false,
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      fire: (type) => listeners[type]?.({ preventDefault() {} }),
    };
  };
  const ids = ["kp-form", "kp-code", "kp-submit", "kp-error", "kp-error-body", "kp-link-note", "kp-removed-note"];
  const els = Object.fromEntries(ids.map((id) => [id, element()]));
  const sent = [];
  const replaced = [];
  const env = {
    document: { getElementById: (id) => els[id] ?? null },
    location: { hash, search, pathname: "/koppeln", replace: (to) => replaced.push(to) },
    history: { replaceState: (_s, _t, to) => { env.location.hash = ""; env.replacedTo = to; } },
    isSecureContext: true,
    fetch: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: answer.status === 200, status: answer.status, json: async () => answer.body };
    },
  };
  return { env, els, sent, replaced };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a pairing link fills in the code and says what will happen, but sends nothing by itself", async () => {
  const { env, els, sent } = fakePage("#abcde-fghjk");
  boot(env);
  await settle();

  assert.equal(sent.length, 0, "opening a link must not pair the browser");
  assert.equal(els["kp-code"].value, "ABCDE-FGHJK");
  assert.equal(env.replacedTo, "/koppeln", "the code leaves the address bar at once");
  assert.equal(els["kp-link-note"].hidden, false);
  assert.equal(
    els["kp-link-note"].textContent,
    "Dieses Gerät wird als gemeinsames Gerät gekoppelt. Es zeigt dann die Daten des Kontos, das den Code erstellt hat.",
  );

  // Only the button pairs.
  els["kp-form"].fire("submit");
  await settle();
  assert.deepEqual(sent, [{ url: "/auth/device/redeem", body: { code: "ABCDE-FGHJK" } }]);
});

test("a browser somebody is signed in on is told to sign out first", async () => {
  const message = "Auf diesem Gerät ist jemand angemeldet. Bitte zuerst abmelden.";
  const { env, els, replaced } = fakePage("", { status: 409, body: { error: message, reason: "signed-in" } });
  boot(env);
  els["kp-code"].value = "ABCDE-FGHJK";
  els["kp-form"].fire("submit");
  await settle();
  await settle();

  assert.equal(replaced.length, 0, "the app is not opened");
  assert.equal(els["kp-error"].hidden, false);
  assert.equal(els["kp-error-body"].textContent, message);
});

test("a tablet sent here because its device was removed is told so", () => {
  const removed = fakePage("", undefined, "?grund=entfernt");
  boot(removed.env);
  assert.equal(removed.els["kp-removed-note"].hidden, false);
  assert.equal(
    removed.els["kp-removed-note"].textContent,
    "Dieses Gerät ist nicht mehr gekoppelt. Bitte in den Einstellungen neu koppeln.",
  );

  const plain = fakePage("");
  boot(plain.env);
  assert.equal(plain.els["kp-removed-note"].hidden, true);
});

test("the pairing page and the app say the same line about a removed device", () => {
  assert.equal(DEVICE_GONE, APP_DEVICE_GONE);
});
