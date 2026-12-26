/**
 * "Teilen": the phone's own share sheet, or the link on the clipboard where there is none.
 *
 * What goes out is the name and the address, nothing about the family: no visit, no list, no
 * drive time, which would say roughly where they live.
 */

import { isDevice } from "./state.js";
import { h, toast } from "./ui.js";

/** Not the address bar: that is this app's `#/ort/…`, which a chat cannot preview. */
export const placeUrl = (outing) => new URL(`/ort/${encodeURIComponent(outing.slug)}`, location.origin).href;
export const eventUrl = (ev) => new URL(`/termine/${ev.id}`, location.origin).href;

/** The clipboard API needs https; the app also runs on a plain home address. */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* the old way, below */ }
  const field = h("textarea", { style: "position:fixed;opacity:0", readonly: true }, text);
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
}

export async function share(name, url) {
  if (navigator.share) {
    try {
      await navigator.share({ title: name, text: name, url });
      return;
    } catch (err) {
      // Closed without choosing anybody. Everything else gets the link instead.
      if (err?.name === "AbortError") return;
    }
  }
  toast(await copy(url) ? "Link kopiert." : `Kopieren ging nicht. Der Link ist ${url}`);
}

/** Null on a paired tablet: it has nobody to send to, and a share sheet would cover its panel. */
export const shareButton = (name, url) => (isDevice() ? null
  : h("button.btn", { type: "button", onclick: () => share(name, url) }, "Teilen"));
