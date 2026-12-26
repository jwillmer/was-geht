import test from "node:test";
import assert from "node:assert/strict";
import { setGuestSession } from "./api.js";
import { pictures } from "./format.js";
import { loadViewer } from "./state.js";

/**
 * The upload sheet as far as it can be read without a browser: who gets the control, what has
 * to be ticked before anything is sent, what goes over the wire, and the German line for each
 * refusal. A fresh copy of upload.js per test (a new query string is a new module instance), so
 * its once-per-page `/auth/me` answer does not leak from one test into the next.
 */

let fresh = 0;
const load = () => import(`./upload.js?t=${fresh++}`);

/** Just enough DOM for `h()`: elements that keep their children, text and listeners. */
function fakeDom(t) {
  const el = (tag) => ({
    tag, className: "", style: {}, children: [], attrs: {}, listeners: {}, nodeType: 1,
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(k, fn) { this.listeners[k] = fn; },
    append(...c) { this.children.push(...c); },
    get textContent() { return this.children.map((c) => c.textContent ?? c.text ?? "").join(""); },
  });
  globalThis.document = { createElement: el, createTextNode: (text) => ({ nodeType: 3, text }) };
  t.after(() => { delete globalThis.document; });
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** fetch answering `/auth/me` with `me` and recording every other call. */
function server(t, me, answer = () => json({ id: 7, status: "pending" }, 201)) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    return String(url) === "/auth/me" ? json(me) : answer(String(url), init);
  });
  return calls;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

const USER = { mode: "on", viewer: { kind: "user", name: "Jens W.", isOwner: false } };
const READY = { own: true, people: true, licence: "CC-BY-SA-4.0", author: "Jens W." };
const PHOTO = { name: "spielplatz.jpg", type: "image/jpeg", size: 3_000_000 };

// ── who gets the control ──────────────────────────────────────────────────────────

test("a signed-in Google account gets the Foto-beitragen control", async (t) => {
  fakeDom(t);
  server(t, USER);
  const { photoButton } = await load();
  const slot = photoButton({ id: 12, name: "Spielplatz" });
  await settle();
  assert.equal(slot.children.length, 1);
  assert.match(slot.children[0].textContent, /Foto beitragen/);
});

test("a guest gets no control, and nobody is asked", async (t) => {
  fakeDom(t);
  const calls = server(t, { mode: "on", viewer: null, public: true });
  setGuestSession(true);
  t.after(() => setGuestSession(false));
  const { photoButton } = await load();
  assert.equal(photoButton({ id: 12 }), null);
  assert.equal(calls.length, 0);
});

test("a paired tablet gets no control", async (t) => {
  fakeDom(t);
  server(t, { mode: "on", viewer: { kind: "device", deviceName: "Küche" } });
  await loadViewer();
  t.after(async () => {
    t.mock.restoreAll();
    server(t, USER);
    await loadViewer();
  });
  const { photoButton } = await load();
  assert.equal(photoButton({ id: 12 }), null);
});

test("with sign-in off nobody uploads, but the server's user curates", async () => {
  const { mayReview, mayUpload } = await load();
  assert.equal(mayUpload({ mode: "off", viewer: null }), false);
  assert.equal(mayUpload(USER, { guest: true }), false);
  assert.equal(mayUpload(USER, { device: true }), false);
  assert.equal(mayUpload(USER), true);
  assert.equal(mayReview({ mode: "off", viewer: null }), true);
  assert.equal(mayReview(USER), false);
  assert.equal(mayReview({ mode: "on", viewer: { kind: "user", isOwner: true } }), true);
  assert.equal(mayReview({ mode: "on", viewer: { kind: "device", isOwner: true } }), false);
  assert.equal(mayReview({ mode: "on", reviewer: true, viewer: { kind: "user", isOwner: false } }), true);
  assert.equal(mayReview({ mode: "on", reviewer: true, viewer: { kind: "device", isOwner: false } }), false);
});

test("with uploads switched off on the server nobody uploads or reviews", async () => {
  const { mayReview, mayUpload } = await load();
  assert.equal(mayUpload({ ...USER, photoUploads: false }), false);
  assert.equal(mayReview({ mode: "off", viewer: null, photoUploads: false }), false);
  assert.equal(mayReview({ mode: "on", reviewer: true, photoUploads: false, viewer: { kind: "user", isOwner: true } }), false);
});

test("the credit defaults to the account's display name", async () => {
  const { defaultAuthor } = await load();
  assert.equal(defaultAuthor(USER), "Jens W.");
  assert.equal(defaultAuthor({ viewer: { kind: "user", name: null } }), "");
});

// ── nothing goes before both ticks, a licence and a name ──────────────────────────

test("consent, licence and author are required before anything is sent", async (t) => {
  const calls = server(t, USER);
  const { REFUSALS, sendPhoto } = await load();
  const prepare = async (f) => f;
  for (const [form, reason] of [
    [{ ...READY, own: false }, "consent"],
    [{ ...READY, people: false }, "consent"],
    [{ ...READY, licence: null }, "licence"],
    [{ ...READY, licence: "CC-BY-NC-4.0" }, "licence"],
    [{ ...READY, author: "  " }, "author"],
    [{ ...READY, author: "x".repeat(61) }, "author"],
  ]) {
    await assert.rejects(sendPhoto({ outingId: 12, file: PHOTO, form, prepare }), { message: REFUSALS[reason] });
  }
  assert.equal(calls.length, 0);
});

test("HEIC and other types are refused before any work, with the export hint", async (t) => {
  const calls = server(t, USER);
  const { fileProblem, sendPhoto } = await load();
  assert.match(fileProblem({ name: "IMG_1.HEIC", type: "" }), /als JPEG exportieren/);
  assert.match(fileProblem({ name: "a", type: "image/heif" }), /als JPEG exportieren/);
  assert.match(fileProblem({ name: "a.gif", type: "image/gif" }), /JPEG, PNG oder WebP/);
  for (const type of ["image/jpeg", "image/png", "image/webp"]) assert.equal(fileProblem({ name: "a", type }), null);
  let prepared = false;
  await assert.rejects(sendPhoto({
    outingId: 12, file: { name: "IMG_1.heic", type: "image/heic" }, form: READY,
    prepare: async (f) => { prepared = true; return f; },
  }));
  assert.equal(prepared, false);
  assert.equal(calls.length, 0);
});

test("a ready form sends the shrunk bytes raw, with licence, author and both consents in the query", async (t) => {
  const calls = server(t, USER);
  const { sendPhoto } = await load();
  const shrunk = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0])], { type: "image/jpeg" });
  const res = await sendPhoto({ outingId: 12, file: PHOTO, form: { ...READY, author: "  Jens W. " }, prepare: async () => shrunk });
  assert.deepEqual(res, { id: 7, status: "pending" });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url, "http://x");
  assert.equal(calls[0].method, "POST");
  assert.equal(url.pathname, "/api/outings/12/photos");
  assert.equal(url.searchParams.get("licence"), "CC-BY-SA-4.0");
  assert.equal(url.searchParams.get("author"), "Jens W.");
  assert.equal(url.searchParams.get("own"), "1");
  assert.equal(url.searchParams.get("people"), "1");
  assert.equal(calls[0].headers["content-type"], "image/jpeg");
  assert.equal(calls[0].body, shrunk);
});

// ── every refusal in plain German ─────────────────────────────────────────────────

test("each refusal reason the route can name comes back as its own German line", async (t) => {
  const { REFUSALS, sendPhoto } = await load();
  const reasons = ["consent", "licence", "author", "type", "unreadable", "too_large", "too_many", "not_found", "guest",
    "not_an_image", "pending_cap", "outing", "busy", "not_pending", "not_owner", "not_yours"];
  for (const reason of reasons) assert.ok(REFUSALS[reason], `no text for ${reason}`);
  assert.match(REFUSALS.unreadable, /HEIC/);
  assert.equal(REFUSALS.busy, "Gerade lädt schon ein Foto hoch. Bitte kurz warten und nochmal versuchen.");
  for (const [reason, status] of [["consent", 400], ["too_large", 413], ["too_many", 429], ["unreadable", 400],
    ["type", 400], ["not_found", 400], ["guest", 401], ["busy", 429]]) {
    t.mock.restoreAll();
    server(t, USER, () => json({ error: "nope", reason }, status));
    await assert.rejects(
      sendPhoto({ outingId: 12, file: PHOTO, form: READY, prepare: async (f) => f }),
      (err) => err.message === REFUSALS[reason] && err.reason === reason);
  }
});

test("without a named reason the status, the network or the server's message decides the line", async () => {
  const { REFUSALS, refusalText } = await load();
  assert.equal(refusalText({ status: 413 }), REFUSALS.too_large);
  assert.equal(refusalText({ status: 429 }), REFUSALS.too_many);
  assert.equal(refusalText({ status: 401 }), REFUSALS.guest);
  assert.match(refusalText({ status: 403 }), /Gerät/);
  assert.match(refusalText({ offline: true }), /nicht gesendet/);
  assert.equal(refusalText({ status: 404, unsupported: true }), "Dieser Server nimmt noch keine Fotos an.");
  assert.equal(refusalText({ status: 500, message: "Server antwortete 500." }), "Hochladen ging nicht: Server antwortete 500.");
});

// ── the credit once it is out ─────────────────────────────────────────────────────

test("an approved upload is labelled with its author, and only that", () => {
  const [shot] = pictures({ images: [{ url: "/media/abc-1080.webp", tier: "community", author: "Jens W.", licence: "CC BY-SA 4.0", rights: "free" }] });
  assert.equal(shot.kind, "Foto von Jens W.");
  const [anon] = pictures({ images: [{ url: "/media/abc-1080.webp", tier: "community", rights: "free" }] });
  assert.equal(anon.kind, "Foto");
  const [wiki] = pictures({ images: [{ url: "https://x/a.jpg", tier: "wikimedia", author: "Jens W.", rights: "free" }] });
  assert.equal(wiki.kind, "Foto · Wikimedia");
});

test("a cancelled upload stops the request and says it was cancelled, not refused", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return json({ id: 7, status: "pending" }, 201);
  });
  const { sendPhoto } = await load();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    sendPhoto({ outingId: 12, file: PHOTO, form: READY, prepare: async (f) => f, signal: controller.signal }),
    (err) => err.aborted === true);
});
