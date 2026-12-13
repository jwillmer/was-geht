/**
 * UPLOAD — a family's own photograph of a place, offered to everyone.
 *
 * Signed in with Google only. A guest has no account to answer for the picture and a paired
 * tablet is whoever walks past it, so neither sees the control at all (the server refuses both
 * anyway: guest 401, device 403). Nothing is public until the owner has looked at it
 * (review.js); the uploader is told so before and after sending.
 *
 * WHAT THE UPLOADER CONFIRMS IS RECORDED, NOT CHECKED. Code cannot tell who pressed the
 * shutter or whether a child is recognisable (CLAUDE.md rule 3). Both statements are required
 * to send and travel with the upload as the record of what was said; the owner's review is the
 * check.
 *
 * THE PICTURE IS RE-ENCODED HERE BEFORE IT LEAVES. A canvas copy has no EXIF, so the phone's
 * GPS position of the family's day out never travels at all; the server re-encodes again for
 * the same reason. Downscaling to the size the server keeps also makes a 6 MB phone shot a
 * one-megabyte upload on a car-park signal.
 */

import * as api from "./api.js";
import { guestSession } from "./api.js";
import { isDevice } from "./state.js";
import { clear, h, openSheet } from "./ui.js";

/** What the server decodes (src/core/submissions.ts sniffUpload, minus HEIC, which it cannot). */
export const ACCEPTED = ["image/jpeg", "image/png", "image/webp"];
/** The long edge the server keeps its private copy at; sending more is sending nothing. */
export const MAX_EDGE = 2560;
/** src/core/submissions.ts AUTHOR_MAX. */
export const AUTHOR_MAX = 60;

/**
 * The three licences the server takes, as the contract spells them in the query. The text is
 * what the choice means for the uploader, in a sentence, not the licence's own wording.
 */
export const LICENCES = [
  {
    value: "CC-BY-SA-4.0", label: "CC BY-SA 4.0",
    text: "Alle dürfen das Foto nutzen und bearbeiten, auch gewerblich — mit deinem Namen, "
      + "und Bearbeitungen nur unter derselben Lizenz.",
  },
  {
    value: "CC-BY-4.0", label: "CC BY 4.0",
    text: "Alle dürfen das Foto nutzen und bearbeiten, auch gewerblich — solange dein Name dabeisteht.",
  },
  {
    value: "CC0-1.0", label: "CC0",
    text: "Du verzichtest auf alle Rechte; niemand muss dich nennen. Wir nennen dich trotzdem.",
  },
];
export const DEFAULT_LICENCE = "CC-BY-SA-4.0";

/** Said before and after: nothing appears until somebody has looked at it. */
export const THANKS = "Danke! Das Foto erscheint, sobald wir es geprüft haben.";

const HEIC_TEXT = "iPhone-Fotos im HEIC-Format können wir nicht lesen. "
  + "Bitte das Foto vorher als JPEG exportieren (in „Fotos“: Teilen → Optionen → „Am kompatibelsten“).";

/**
 * Each refusal reason the upload route can name, in plain German. Both spellings where the
 * contract and src/core/submissions.ts differ (`type`/`not_an_image`, `too_many`/`pending_cap`,
 * `not_found`/`outing`), so the wording does not depend on which one the route passes through.
 */
export const REFUSALS = {
  consent: "Bitte beide Punkte bestätigen: selbst fotografiert, und niemand erkennbar oder alle einverstanden.",
  licence: "Bitte eine der drei Lizenzen wählen.",
  author: `Der Name unter dem Foto fehlt oder ist zu lang (höchstens ${AUTHOR_MAX} Zeichen).`,
  type: "Das ist kein Bild, das wir annehmen. Bitte ein JPEG, PNG oder WebP schicken.",
  not_an_image: "Das ist kein Bild, das wir annehmen. Bitte ein JPEG, PNG oder WebP schicken.",
  unreadable: `Das Bild ließ sich nicht öffnen. ${HEIC_TEXT}`,
  too_large: "Das Bild ist zu groß (höchstens 15 MB).",
  too_many: "Du hast schon 20 Fotos, die auf Prüfung warten. Sobald wir sie angesehen haben, geht es weiter.",
  pending_cap: "Du hast schon 20 Fotos, die auf Prüfung warten. Sobald wir sie angesehen haben, geht es weiter.",
  not_found: "Diesen Ort gibt es nicht mehr, oder er ist nicht veröffentlicht.",
  outing: "Diesen Ort gibt es nicht mehr, oder er ist nicht veröffentlicht.",
  guest: "Fotos beitragen geht nur mit Google-Anmeldung.",
  // Beyond the contract list: the routes add these, the last three for review and withdraw.
  busy: "Gerade läuft schon ein Upload — bitte kurz warten und nochmal versuchen.",
  not_pending: "Über dieses Foto ist schon entschieden — freigegeben, abgelehnt oder zurückgezogen.",
  not_owner: "Fotos prüfen darf nur der Betreiber.",
  not_yours: "Das ist nicht dein Foto.",
};

/**
 * The line for a refused photo call: the named reason if there is one, else what went wrong.
 * `prefix` names the action for the fallback; review.js passes its own.
 */
export function refusalText(err, prefix = "Hochladen ging nicht") {
  if (err?.reason && REFUSALS[err.reason]) return REFUSALS[err.reason];
  if (err?.offline) return "Keine Verbindung. Das Foto wurde nicht gesendet.";
  // A 404 without a reason: the route is not on this server yet, not a missing place.
  if (err?.unsupported) return "Dieser Server nimmt noch keine Fotos an.";
  if (err?.status === 401) return REFUSALS.guest;
  if (err?.refused || err?.status === 403) return "Von diesem Gerät aus kann man keine Fotos beitragen.";
  if (err?.status === 413) return REFUSALS.too_large;
  if (err?.status === 429) return REFUSALS.too_many;
  return `${prefix}: ${err?.message || err}`;
}

/** `/auth/me` says a Google account is signed in here; not a guest, not a paired tablet. */
export const mayUpload = (me, { device = false, guest = false } = {}) =>
  me?.photoUploads !== false && !device && !guest && me?.viewer?.kind === "user";

/** Whether this session reviews uploads: the owner, or a server with sign-in off (everybody curates). */
// The server decides who reviews (members of the owner household) and says so in `reviewer`;
// `isOwner` alone misses a Google account in that household.
export const mayReview = (me) =>
  me?.photoUploads !== false
  && (me?.mode === "off" || (me?.viewer?.kind === "user" && (me.reviewer === true || me.viewer.isOwner === true)));

/** The display name to suggest for the credit; the user may change it. */
export const defaultAuthor = (me) => (me?.viewer?.name || "").trim().slice(0, AUTHOR_MAX);

/** A file that will not go anyway, said before any work is done; null when it may. */
export function fileProblem(file) {
  if (!file) return "Bitte zuerst ein Foto wählen.";
  const type = (file.type || "").toLowerCase();
  if (/hei[cf]/.test(type) || /\.hei[cf]$/i.test(file.name || "")) return HEIC_TEXT;
  if (!ACCEPTED.includes(type)) return REFUSALS.type;
  return null;
}

/** What is still missing before the form may be sent; null when nothing is. */
export function formProblem({ own, people, licence, author }) {
  if (own !== true || people !== true) return REFUSALS.consent;
  if (!LICENCES.some((l) => l.value === licence)) return REFUSALS.licence;
  const name = String(author ?? "").trim();
  if (!name || [...name].length > AUTHOR_MAX) return REFUSALS.author;
  return null;
}

/**
 * The picture as the server will keep it: at most MAX_EDGE on the long side, JPEG at 0.9, no
 * metadata. White behind a transparent PNG, since JPEG has no transparency and black is
 * what a canvas would otherwise give it.
 */
export async function downscale(file, max = MAX_EDGE) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw Object.assign(new Error(REFUSALS.unreadable), { reason: "unreadable" });
  }
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, width, height);
  g.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  return new Promise((resolve, reject) => canvas.toBlob(
    (blob) => (blob ? resolve(blob) : reject(Object.assign(new Error(REFUSALS.unreadable), { reason: "unreadable" }))),
    "image/jpeg", 0.9));
}

/**
 * Checks, shrinks and sends. Throws an Error whose message is the German line to show; nothing
 * reaches the network while the form or the file is incomplete.
 */
export async function sendPhoto({ outingId, file, form, prepare = downscale, onProgress, signal }) {
  const problem = fileProblem(file) || formProblem(form);
  if (problem) throw new Error(problem);
  const blob = await prepare(file);
  try {
    return await api.uploadPhoto(outingId, blob, {
      licence: form.licence, author: String(form.author).trim(), own: true, people: true,
    }, onProgress, signal);
  } catch (err) {
    throw Object.assign(new Error(refusalText(err)), {
      reason: err?.reason ?? null, status: err?.status ?? 0, aborted: err?.aborted === true,
    });
  }
}

let meOnce = null;

/**
 * `/auth/me`, once per page load. A sign-in or sign-out reloads the page, so the answer cannot
 * go stale under it; a failed probe is forgotten so the next sheet asks again.
 */
export function whoAmI() {
  if (!meOnce) meOnce = api.getMe().catch((err) => { meOnce = null; throw err; });
  return meOnce;
}

/**
 * The "Foto beitragen" control for the place sheet, or null.
 *
 * Settled without a request where it can be: a guest or a paired tablet gets nothing, at once.
 * Otherwise a placeholder that fills in once `/auth/me` says a Google account is here, and
 * stays empty if it does not or the probe fails — a button that cannot work is worse than none.
 */
export function photoButton(outing) {
  if (isDevice() || guestSession()) return null;
  const slot = h("div.photo-slot");
  whoAmI().then((me) => {
    if (!mayUpload(me, { device: isDevice(), guest: guestSession() })) return;
    slot.append(h("button.btn.quiet", {
      type: "button",
      style: "text-decoration:none",
      onclick: () => uploadSheet(outing, me),
    }, "Foto beitragen …"));
  }).catch(() => { /* unknown who is here: no button */ });
  return slot;
}

/** A tick row: the pickrow look, a checkbox's semantics. */
function tick(label, note, onChange) {
  const row = h("button.pickrow", { type: "button", role: "checkbox", "aria-checked": "false" },
    h("span.box", { "aria-hidden": "true" }),
    h("span.nm", h("b", label), note ? h("span", note) : null));
  row.addEventListener("click", () => {
    const on = row.getAttribute("aria-checked") !== "true";
    row.setAttribute("aria-checked", String(on));
    row.querySelector(".box").textContent = on ? "✓" : "";
    onChange(on);
  });
  return row;
}

export function uploadSheet(outing, me) {
  // Outside the builder so closing the sheet, however it closes, can release the preview and
  // stop an upload still under way: a photo the user walked away from must not arrive anyway.
  let previewUrl = null;
  let inFlight = null;
  openSheet("Foto beitragen", (close) => {
    const form = { own: false, people: false, licence: DEFAULT_LICENCE, author: defaultAuthor(me) };
    let file = null;
    let sending = false;

    const status = h("p.note.upl-status", { role: "status", "aria-live": "polite" });
    const progress = h("progress.upl-progress", { max: "1", hidden: true });
    const send = h("button.btn.primary", { type: "button", disabled: true }, "Senden");
    const thumbBox = h("div.upl-thumb", { hidden: true });

    const refresh = () => {
      const problem = (file && fileProblem(file)) || formProblem(form) || (file ? null : "Bitte ein Foto wählen.");
      send.disabled = sending || problem !== null;
      if (!sending) status.textContent = file ? (problem ?? "") : "";
    };

    // Out of the tab order: the label is the control. The sheet still focuses the first input
    // it finds, which would draw a ring around "Foto wählen" as if it were chosen, so that focus
    // is handed to the label once the sheet is up (a label rings only after keyboard use).
    const input = h("input.upl-file", {
      type: "file", accept: ACCEPTED.join(","), id: `upl-file-${outing.id}`, tabindex: "-1",
    });
    input.addEventListener("change", () => {
      file = input.files?.[0] ?? null;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = null;
      clear(thumbBox);
      thumbBox.hidden = true;
      const problem = fileProblem(file);
      if (file && !problem) {
        previewUrl = URL.createObjectURL(file);
        thumbBox.append(h("img", { src: previewUrl, alt: "Gewähltes Foto" }));
        thumbBox.hidden = false;
      }
      pick.textContent = file ? "Anderes Foto wählen" : "Foto wählen";
      refresh();
    });
    const pick = h("label.btn", {
      for: input.id, tabindex: "0", role: "button",
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } },
    }, "Foto wählen");

    const author = h("input", {
      type: "text", maxlength: String(AUTHOR_MAX), value: form.author, autocomplete: "name",
      "aria-label": "Name unter dem Foto", placeholder: "Dein Name oder Kürzel",
    });
    const creditPreview = h("p.note", { style: "margin:0" });
    const showCredit = () => {
      creditPreview.textContent = form.author.trim()
        ? `Unter dem Foto steht: „Foto von ${form.author.trim()}“`
        : "Unter dem Foto steht dein Name — bitte eintragen.";
    };
    author.addEventListener("input", () => { form.author = author.value; showCredit(); refresh(); });
    showCredit();

    const licenceRows = LICENCES.map((l) => {
      const row = h("button.pickrow", {
        type: "button", role: "radio", "aria-checked": String(l.value === form.licence),
      }, h("span.box", { "aria-hidden": "true" }, l.value === form.licence ? "●" : ""),
      h("span.nm", h("b", l.label), h("span", l.text)));
      row.addEventListener("click", () => {
        form.licence = l.value;
        for (const [i, r] of licenceRows.entries()) {
          const on = LICENCES[i].value === l.value;
          r.setAttribute("aria-checked", String(on));
          r.querySelector(".box").textContent = on ? "●" : "";
        }
        refresh();
      });
      return row;
    });

    send.addEventListener("click", async () => {
      if (sending) return;
      sending = true;
      send.disabled = true;
      status.textContent = "Foto wird verkleinert …";
      const controller = new AbortController();
      inFlight = controller;
      try {
        await sendPhoto({
          outingId: outing.id, file, form, signal: controller.signal,
          prepare: async (f) => {
            const blob = await downscale(f);
            status.textContent = "Wird gesendet …";
            progress.hidden = false;
            progress.value = 0;
            return blob;
          },
          onProgress: (fraction) => { progress.value = fraction; },
        });
        clear(body).append(
          h("p.lede", { style: "margin:0" }, THANKS),
          h("p.note", { style: "margin:0" }, "Unter „Einstellungen → Meine Fotos“ siehst du, wie es steht."),
          h("button.btn", { type: "button", onclick: close }, "Fertig"));
      } catch (err) {
        if (err.aborted) return; // the sheet closed and the upload was stopped: nobody left to tell
        sending = false;
        progress.hidden = true;
        status.textContent = err.message;
        send.disabled = false;
      }
    });

    const body = h("div.stack-v.upl", { style: "gap:var(--sp-9)" },
      h("p.note", { style: "margin:0" },
        `Ein eigenes Foto von „${outing.name}“ hilft anderen Familien, den Ort einzuschätzen. `
        + "Es erscheint erst, wenn wir es geprüft haben."),
      h("div.stack-v", { style: "gap:var(--sp-5)" }, input, pick, thumbBox,
        h("p.note", { style: "margin:0" }, "JPEG, PNG oder WebP. iPhone-Fotos (HEIC) bitte als JPEG exportieren.")),
      h("div.stack-v", { style: "gap:var(--sp-5)" },
        tick("Ich habe das Foto selbst gemacht", null, (on) => { form.own = on; refresh(); }),
        tick("Niemand ist erkennbar abgebildet, oder alle Abgebildeten (bei Kindern: die Eltern) sind einverstanden",
          null, (on) => { form.people = on; refresh(); })),
      h("div.stack-v", { role: "radiogroup", "aria-label": "Lizenz", style: "gap:var(--sp-5)" },
        h("span.kicker", "Lizenz"), ...licenceRows),
      h("div.stack-v", { style: "gap:var(--sp-3)" }, h("span.kicker", "Name unter dem Foto"), author, creditPreview),
      progress,
      status,
      h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:var(--sp-7)" },
        h("button.btn", { type: "button", onclick: close }, "Abbrechen"),
        send));

    queueMicrotask(() => { if (document.activeElement === input) pick.focus({ preventScroll: true }); });
    return [body];
  }, {
    onClose: () => {
      inFlight?.abort();
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
  });
}
