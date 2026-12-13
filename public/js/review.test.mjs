import test from "node:test";
import assert from "node:assert/strict";
import { approvePhoto, myPhotos, pendingPhotos, rejectPhoto, withdrawPhoto } from "./api.js";
import { STATUS, decide, licenceLabel, pendingLine, sizeLabel } from "./review.js";
import { REFUSALS, refusalText } from "./upload.js";

/**
 * The review page's calls and lines without a browser: the owner's verdicts reach the contract's
 * routes (docs: "Photo upload routes"), and what the owner reads about an upload is complete.
 */

function server(t, answer = () => new Response(null, { status: 204 })) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return answer(String(url));
  });
  return calls;
}

test("Freigeben posts to the approve route", async (t) => {
  const calls = server(t, () => new Response(JSON.stringify({ image_id: -3 }), { status: 200 }));
  assert.deepEqual(await decide(41, "approve"), { image_id: -3 });
  assert.deepEqual(calls, [{ url: "/api/photos/41/approve", method: "POST", body: {} }]);
});

test("Ablehnen posts to the reject route, with the reason only when one was typed", async (t) => {
  const calls = server(t);
  await decide(41, "reject", "  Kinder erkennbar ");
  await decide(42, "reject", "   ");
  await decide(43, "reject");
  assert.deepEqual(calls, [
    { url: "/api/photos/41/reject", method: "POST", body: { reason: "Kinder erkennbar" } },
    { url: "/api/photos/42/reject", method: "POST", body: {} },
    { url: "/api/photos/43/reject", method: "POST", body: {} },
  ]);
});

test("the list and withdraw calls use the contract's routes", async (t) => {
  const calls = server(t, (url) => new Response(url.endsWith("/9") ? null : "[]", { status: url.endsWith("/9") ? 204 : 200 }));
  await pendingPhotos();
  await myPhotos();
  await withdrawPhoto(9);
  await approvePhoto(1);
  await rejectPhoto(2, "unscharf");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    "GET /api/photos/pending",
    "GET /api/photos/mine",
    "DELETE /api/photos/9",
    "POST /api/photos/1/approve",
    "POST /api/photos/2/reject",
  ]);
});

test("a refused verdict surfaces as an error with its own German line", async (t) => {
  for (const [reason, status, call, line] of [
    ["not_owner", 403, () => decide(41, "approve"), REFUSALS.not_owner],
    ["not_pending", 409, () => decide(41, "reject", "x"), REFUSALS.not_pending],
    ["not_yours", 403, () => withdrawPhoto(41), REFUSALS.not_yours],
    ["not_pending", 409, () => withdrawPhoto(41), REFUSALS.not_pending],
  ]) {
    t.mock.restoreAll();
    server(t, () => new Response(JSON.stringify({ error: "nein", reason }), { status }));
    await assert.rejects(call(), (err) => err.status === status && err.reason === reason
      && refusalText(err, "Ging nicht") === line);
  }
  assert.equal(refusalText({ status: 500, message: "Server antwortete 500." }, "Ging nicht"), "Ging nicht: Server antwortete 500.");
});

test("the owner reads author, licence, pixels, size and day for each upload", () => {
  const line = pendingLine({
    author_name: "Jens W.", licence: "CC BY-SA 4.0", width: 2560, height: 1920, bytes: 1_572_864,
    created_at: "2026-12-11T09:30:00Z",
  });
  assert.equal(line, "Foto von Jens W. · CC BY-SA 4.0 · 2560×1920 · 1,5 MB · 11. Dez. 2026");
});

test("either spelling of a licence reads the same, and sizes read in kB or MB", () => {
  assert.equal(licenceLabel("CC-BY-4.0"), "CC BY 4.0");
  assert.equal(licenceLabel("CC BY 4.0"), "CC BY 4.0");
  assert.equal(licenceLabel("CC0-1.0"), "CC0");
  assert.equal(licenceLabel("CC0 1.0"), "CC0");
  assert.equal(licenceLabel(null), "Lizenz unbekannt");
  assert.equal(sizeLabel(830 * 1024), "830 kB");
  assert.equal(sizeLabel(0), null);
});

test("every status an upload can have has a German label", () => {
  for (const s of ["pending", "approved", "rejected"]) assert.ok(STATUS[s]);
});
