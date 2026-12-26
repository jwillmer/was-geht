/**
 * The pieces of an outing that appear on more than one surface: its picture, its list row,
 * and the mini card the map shows for a selected pin.
 */

import { h, s } from "./ui.js";
import { costOf, creditText, driveMinutes, evidence, generatedField, payoffLabel, pictures, rowMeta } from "./format.js";
import { markText } from "./household.js";
import { isDevice } from "./state.js";

/**
 * The small "von Anna" / "vom Tablet" / "per Sprache" line under an entry, or nothing: never for
 * what the viewer wrote on this phone (the server sends no name for those).
 */
export const markLine = (entry) => {
  const text = markText(entry);
  return text ? h("span.hhmark", text) : null;
};

/**
 * The picture layer.
 *
 * Over half the corpus has no photograph, so the generated field is the normal case rather
 * than the error case, and a photo that fails to load falls back to it silently — a broken
 * image icon would be the one thing worse than no picture.
 */
export function picture(outing, { index = 0, scrim = true, grain = true, width = 1080 } = {}) {
  const shots = pictures(outing, width);
  const shot = shots[Math.min(index, shots.length - 1)];
  const field = h("div.field", { style: generatedField(outing) });
  const layer = h("div.pic", field, grain && !shot.url ? h("div.grain") : null);

  if (shot.url) {
    const img = h("img", {
      src: shot.url,
      alt: "",
      loading: "lazy",
      decoding: "async",
      referrerpolicy: "no-referrer",
      // One retry, at the source, before giving up on the picture entirely.
      //
      // `shot.url` is our own rendition whenever the row has a `local_path`, and a rendition
      // that 404s is not the same thing as "there is no photograph" — the file may simply not
      // be on this machine yet. Dropping straight to the generated field would hide a picture
      // we are holding the address of. The swap happens once: `fallback` is cleared before the
      // reassignment, so a remote URL that fails too removes the image rather than looping.
      onerror: () => {
        const again = shot.fallback;
        if (!again) {
          img.remove();
          return;
        }
        shot.fallback = null;
        img.src = again;
      },
    });
    layer.append(img);
  }
  if (scrim) layer.append(h("div.scrim"));
  return { layer, shot, count: shots.length };
}

/**
 * The credit line along the bottom edge of a photograph: "© author · licence · source", the
 * licence linked to its deed and the source to the file's page (`photoCredit` in format.js says
 * why it is there). Null for a picture with no credit (the generated field and KI images carry
 * a `notice` instead).
 *
 * NO LINKS ON A PAIRED DEVICE. The wall tablet stays on ha-haushalt's panel (see the outbound
 * links in detail.js); it shows the same words, as text.
 *
 * A link stops `pointerdown` from reaching the card: the deck captures the pointer on it, and a
 * captured tap would open the detail page instead of the licence.
 */
export function creditLine(shot) {
  if (!shot.credit) return null;
  const links = !isDevice();
  const out = [];
  shot.credit.parts.forEach((p, i) => {
    if (i > 0) out.push(h("span.sep", { "aria-hidden": "true" }, "·"));
    out.push(p.href && links
      ? h("a", {
        href: p.href, target: "_blank", rel: "noopener noreferrer",
        onpointerdown: (e) => e.stopPropagation(),
        onclick: (e) => e.stopPropagation(),
      }, p.text)
      : h("span", p.text));
  });
  return h("div.photocredit", { title: creditText(shot.credit) }, ...out);
}

export const tagChips = (outing) => (outing.payoff?.length
  ? outing.payoff.slice(0, 3).map((k) => h(`span.tag.tag--${k}`, payoffLabel(k)))
  : [h("span.tag.tag--none", "Eher zum Anschauen")]);

/**
 * The coin, in four steps: frei · € · €€ · €€€.
 *
 * A step is a glance; a price is a detail. What decides a Saturday morning is whether the
 * afternoon costs nothing, a little, or enough to think about — the exact figure sits in the
 * tooltip and on the detail sheet. When nobody stated a price at all the coin says so in
 * words rather than showing an empty purse, because "unknown" and "free" are different
 * answers and this app is not allowed to blur them.
 */
export function coin(item) {
  const c = costOf(item);
  const cls = c.tier === 0 ? "coin free" : c.tier === null ? "coin open" : "coin";
  return h(`span.${cls.split(" ").join(".")}`, { title: c.title },
    s("svg", { width: 11, height: 11, viewBox: "0 0 12 12", fill: "none", stroke: "currentColor", "stroke-width": 1.3, "aria-hidden": "true" },
      s("circle", { cx: 6, cy: 6, r: 4.6 }),
      s("path", { d: "M7.7 4.2a2.4 2.4 0 0 0-3.5 1.8 2.4 2.4 0 0 0 3.5 1.8M3.4 5.4h3M3.4 6.8h2.4", "stroke-linecap": "round" })),
    c.label);
}

/** A row in the list half of "Umkreis", and in every collection. */
export function outingRow(outing, onOpen) {
  // A row paints the picture at 96 CSS px. Asking for the hero rendition here was most of
  // what made a list of forty rows slow.
  const { layer } = picture(outing, { scrim: false, grain: false, width: 480 });
  const min = driveMinutes(outing);
  return h("button.rowitem", { type: "button", onclick: () => onOpen(outing) },
    h("span.thumb", layer),
    h("span.txt",
      h("b", outing.name),
      h("span", rowMeta(outing))),
    h("span.min", min === null ? "" : `${min} Min`));
}

export function miniCard(outing, onOpen) {
  // 62 px on screen (`.minicard .thumb`), so ask for the 480 rendition and not the 1080 one.
  // Measured over the whole store: 1080s average 128 KB against 31 KB for 480s, and this fires
  // on every pin tap and on the map's auto-select. `outingRow` above already gets this right.
  const { layer } = picture(outing, { scrim: false, grain: false, width: 480 });
  const min = driveMinutes(outing);
  return h("button.minicard", { type: "button", onclick: () => onOpen(outing) },
    h("span.thumb", layer),
    h("span", { style: "min-width:0;flex:1" },
      h("b", outing.name),
      h("span", [min === null ? null : `${min} Min`, rowMeta(outing)].filter(Boolean).join(" · "))),
    h("span.mono.dim", "→"));
}

export const evidenceLine = (outing) => {
  const ev = evidence(outing);
  return h("span.mono", { style: `color:var(--${ev.tone === "warn" ? "warn" : "ink3"})` }, ev.text);
};
