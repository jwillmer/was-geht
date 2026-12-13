/**
 * REVIEW — the owner's look at uploaded photographs, and each uploader's view of their own.
 *
 * `#/fotos-pruefen` lists what waits for review with the private preview, and publishes or
 * refuses each one. Approval is the only way a family's upload becomes public (src/core/
 * submissions.ts); the server refuses these routes to anyone but the owner, and this page only
 * hides itself to match.
 *
 * `#/meine-fotos` is for anybody who uploaded: what is waiting, what is out, what was refused
 * and why, and a way to take back something still waiting.
 */

import * as api from "./api.js";
import { guestSession } from "./api.js";
import { LICENCES, mayReview, mayUpload, refusalText, whoAmI } from "./upload.js";
import { isDevice } from "./state.js";
import { clear, h, loadingBlock, section, stateBlock, toast } from "./ui.js";

const DAY = new Intl.DateTimeFormat("de-DE", { day: "numeric", month: "short", year: "numeric" });

const dateOf = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? DAY.format(d) : null;
};

/** Either spelling of a licence — the query's `CC-BY-SA-4.0` or the stored `CC BY-SA 4.0` — as one label. */
export const licenceLabel = (l) =>
  LICENCES.find((x) => x.value === l || x.label === l)?.label ?? (l === "CC0 1.0" ? "CC0" : l || "Lizenz unbekannt");

/** "2,4 MB" / "830 kB". */
export function sizeLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toLocaleString("de-DE", { maximumFractionDigits: 1 })} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

/** One pending upload's facts as a line: author, licence, pixels, size, day. */
export function pendingLine(p) {
  return [
    p.author_name ? `Foto von ${p.author_name}` : null,
    licenceLabel(p.licence),
    p.width && p.height ? `${p.width}×${p.height}` : null,
    sizeLabel(p.bytes),
    dateOf(p.created_at),
  ].filter(Boolean).join(" · ");
}

export const STATUS = {
  pending: "Wartet auf Prüfung",
  approved: "Freigegeben",
  rejected: "Abgelehnt",
};

/** The owner's verdict on one upload, through the contract's routes. */
export const decide = (id, verdict, reason) =>
  (verdict === "approve" ? api.approvePhoto(id) : api.rejectPhoto(id, String(reason ?? "").trim() || undefined));

const placeLink = (id, name) =>
  h("a", { href: `#/ort/${encodeURIComponent(id)}`, class: "upl-place" }, name || `Ort ${id}`);

/** A route that is not built on this server yet answers 404: said as such, not as a failure. */
function loadError(err, retry) {
  if (err?.unsupported) {
    return stateBlock("Noch nicht eingerichtet.", "Dieser Server nimmt noch keine Fotos an.");
  }
  return stateBlock(
    err?.offline ? "Kein Netz." : "Ging schief.",
    err?.offline ? "Die Liste kommt frisch vom Server." : err?.message,
    h("button.btn", { type: "button", onclick: retry }, "Nochmal"));
}

// ── owner: Fotos prüfen ───────────────────────────────────────────────────────────

export async function renderReview(root, ctx) {
  clear(root).append(loadingBlock(2));
  const redraw = () => renderReview(root, ctx);

  let me = null;
  try { me = await whoAmI(); } catch { /* unknown: treated as not the owner */ }
  if (!mayReview(me)) {
    clear(root).append(stateBlock("Nur für den Betreiber.", "Hochgeladene Fotos prüft der Betreiber dieser Seite."));
    return;
  }

  let items;
  try {
    items = await api.pendingPhotos();
  } catch (err) {
    clear(root).append(loadError(err, redraw));
    return;
  }
  items = Array.isArray(items) ? items : (items?.items ?? []);

  const pad = h("div.pad.stack-v", { style: "gap:var(--sp-9)" });
  const count = h("span.mono.dim");
  const recount = () => {
    const n = pad.querySelectorAll(".upl-card").length;
    count.textContent = n === 1 ? "1 wartet" : `${n} warten`;
    if (n === 0) pad.append(h("p.note.upl-empty", { style: "margin:0" }, "Nichts zu prüfen."));
  };

  pad.append(h("div.spread", h("span.kicker", "Hochgeladene Fotos"), count));
  for (const item of items) pad.append(reviewCard(item, recount));
  clear(root).append(pad);
  recount();
}

function reviewCard(item, recount) {
  const reason = h("input", {
    type: "text", maxlength: "500", placeholder: "Grund (optional) — sieht die Person, die es geschickt hat",
    "aria-label": "Grund für die Ablehnung",
  });
  const rejectBox = h("div.stack-v.upl-reject", { hidden: true, style: "gap:var(--sp-5)" }, reason);
  const approve = h("button.btn.primary", { type: "button" }, "Freigeben");
  const reject = h("button.btn.dangerq", { type: "button" }, "Ablehnen");
  const buttons = [approve, reject];

  const card = h("article.upl-card",
    h("img.upl-preview", {
      src: `/api/photos/${encodeURIComponent(item.id)}/preview`, alt: `Hochgeladenes Foto von ${item.outing_name || "einem Ort"}`,
      loading: "lazy", decoding: "async",
    }),
    h("div.stack-v", { style: "gap:var(--sp-3)" },
      placeLink(item.outing_id, item.outing_name),
      h("p.note", { style: "margin:0" }, pendingLine(item)),
      item.uploader_email ? h("p.mono.dim", { style: "margin:0" }, item.uploader_email) : null),
    rejectBox,
    h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:var(--sp-7)" }, ...buttons));

  const settle = async (verdict) => {
    for (const b of buttons) b.disabled = true;
    try {
      await decide(item.id, verdict, reason.value);
      card.remove();
      recount();
      toast(verdict === "approve"
        ? `Freigegeben. Steht jetzt bei „${item.outing_name}“ als „Foto von ${item.author_name}“.`
        : "Abgelehnt. Die Datei ist gelöscht.");
    } catch (err) {
      toast(refusalText(err, "Ging nicht"));
      // Decided elsewhere (the other phone, a second tab): the card has nothing left to do.
      if (err?.reason === "not_pending") {
        card.remove();
        recount();
        return;
      }
      for (const b of buttons) b.disabled = false;
    }
  };

  approve.addEventListener("click", () => settle("approve"));
  // Two taps for a refusal: the first opens the reason field, the second refuses.
  reject.addEventListener("click", () => {
    if (rejectBox.hidden) {
      rejectBox.hidden = false;
      reject.textContent = "Endgültig ablehnen";
      reason.focus();
      return;
    }
    settle("reject");
  });
  return card;
}

// ── anybody: Meine Fotos ──────────────────────────────────────────────────────────

export async function renderMyPhotos(root, ctx) {
  clear(root).append(loadingBlock(2));
  const redraw = () => renderMyPhotos(root, ctx);

  let me = null;
  try { me = await whoAmI(); } catch { /* unknown: treated as signed out */ }
  if (!mayUpload(me, { device: isDevice(), guest: guestSession() })) {
    clear(root).append(stateBlock("Nur mit Google-Anmeldung.", "Fotos beitragen und verfolgen geht nur mit einem eigenen Konto."));
    return;
  }

  let items;
  try {
    items = await api.myPhotos();
  } catch (err) {
    clear(root).append(loadError(err, redraw));
    return;
  }
  items = Array.isArray(items) ? items : (items?.items ?? []);

  const pad = h("div.pad.stack-v", { style: "gap:var(--sp-7)" });
  pad.append(h("div.spread", h("span.kicker", "Meine Fotos"), h("span.mono.dim", `${items.length}`)));
  if (!items.length) {
    pad.append(h("p.note", { style: "margin:0" },
      "Noch keins. Auf der Seite eines Ortes steht „Foto beitragen“."));
  }
  for (const item of items) pad.append(mineRow(item, redraw));
  clear(root).append(pad);
}

function mineRow(item, redraw) {
  const withdraw = item.status === "pending" ? h("button.btn.quiet", { type: "button" }, "Zurückziehen") : null;
  // Two taps, like Ablehnen: the first arms the button, the second deletes the upload.
  withdraw?.addEventListener("click", async () => {
    if (withdraw.dataset.armed !== "1") {
      withdraw.dataset.armed = "1";
      withdraw.textContent = "Wirklich zurückziehen?";
      return;
    }
    withdraw.disabled = true;
    try {
      await api.withdrawPhoto(item.id);
      toast("Zurückgezogen.");
      redraw();
    } catch (err) {
      toast(refusalText(err, "Zurückziehen ging nicht"));
      // Reviewed in the meantime: the fresh list shows what became of it.
      if (err?.reason === "not_pending") redraw();
      else withdraw.disabled = false;
    }
  });
  return h("div.linkrow.upl-mine",
    h("span.nm",
      h("b", placeLink(item.outing_id, item.outing_name)),
      h("span", [STATUS[item.status] || item.status, dateOf(item.created_at)].filter(Boolean).join(" · ")),
      item.status === "rejected" && item.reject_reason ? h("span", `Grund: ${item.reject_reason}`) : null),
    withdraw);
}

// ── the entry in Einstellungen ────────────────────────────────────────────────────

/**
 * "Meine Fotos" for anybody who may upload, "Fotos prüfen" for the owner; empty for everyone
 * else, including while `/auth/me` is still on its way or failed.
 */
export function photoLinks() {
  const slot = h("div.stack-v", { style: "gap:var(--sp-7)" });
  if (isDevice()) return slot;
  whoAmI().then((me) => {
    const rows = [];
    if (mayUpload(me, { device: isDevice(), guest: guestSession() })) {
      rows.push(h("a.linkrow", { href: "#/meine-fotos" },
        h("span.nm", h("b", "Meine Fotos"), h("span", "was du geschickt hast, und wie es steht")),
        h("span.mono.dim", "→")));
    }
    // "Fotos prüfen" has no entry here on purpose: the admins reach it from the push that a new
    // upload sends, so the app looks the same for them as for everybody else.
    if (rows.length) slot.append(section("Fotos", null, ...rows));
  }).catch(() => { /* unknown who is here: no entry */ });
  return slot;
}
