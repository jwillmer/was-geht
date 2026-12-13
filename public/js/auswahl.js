/**
 * Auswahl: exactly the places and events one link names, in its order.
 *
 * The assistant answers "where could we go" out loud and hands out `#/auswahl/o12,e5,o7` so
 * the same short list can be looked at on a screen. Nothing here filters or re-ranks: the
 * family heard an order, and the page keeps it. Something that has gone since the link was
 * made (an event whose day passed) keeps its slot as one quiet row rather than vanishing, so
 * "the second one" still means the second one.
 *
 * Every card opens the normal detail sheet, and the detail's back button returns here — it is
 * a plain hash navigation, so the history does the work.
 */

import * as api from "./api.js";
import { outingRow } from "./cards.js";
import { dayHeading } from "./format.js";
import { eventRow } from "./termine.js";
import { clear, h, loadingBlock, stateBlock } from "./ui.js";

/** The server's limit, mirrored so a link it would refuse is not sent at all. */
export const MAX_SELECTION = 20;

/**
 * The hash argument into refs (`o12`, `e5`), in order and without repeats, or `null` when the
 * link is not one this page can read. All or nothing, like the server: a half-readable link is
 * a broken one, and showing the readable half would pass it off as the whole selection.
 */
export function parseSelection(arg) {
  if (typeof arg !== "string" || arg === "") return null;
  const tokens = arg.split(",");
  if (tokens.length > MAX_SELECTION) return null;
  const refs = [];
  for (const token of tokens) {
    const m = /^([oe])(\d{1,15})$/.exec(token);
    if (!m) return null;
    const ref = `${m[1]}${Number(m[2])}`;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

const emptyState = (navigate) => stateBlock(
  "Nichts in dieser Auswahl.",
  "Der Link nennt keine Orte oder Termine, die sich anzeigen lassen.",
  h("button.btn", { type: "button", onclick: () => navigate("#/heute") }, "Zur Startseite"));

export async function renderAuswahl(root, arg, { navigate }) {
  const refs = parseSelection(arg);
  if (!refs) {
    clear(root).append(h("div.pad", emptyState(navigate)));
    return;
  }

  clear(root).append(loadingBlock(Math.min(refs.length, 4)));
  let items;
  try {
    ({ items } = await api.getSelection(refs));
  } catch (err) {
    clear(root).append(stateBlock(
      err.offline ? "Kein Netz." : "Die Auswahl konnte nicht geladen werden.",
      err.offline ? "Die Auswahl liegt auf dem Server. Ohne Verbindung geht das nicht." : err.message,
      h("button.btn", { type: "button", onclick: () => renderAuswahl(root, arg, { navigate }) }, "Nochmal")));
    return;
  }

  if (!items?.some((item) => !item.missing)) {
    clear(root).append(h("div.pad", emptyState(navigate)));
    return;
  }

  api.recordInteraction("shown", items.filter((item) => !item.missing).map((item) => item.ref));
  const draw = () => {
    clear(root).append(h("div.pad",
      h("div.rowlist", { style: "padding:0" }, ...items.map((item) => row(item, navigate, draw)))));
  };
  draw();
}

function row(item, navigate, redraw) {
  if (item.missing) {
    return h("div.rowitem", { "aria-disabled": "true", style: "color:var(--ink3)" },
      h("span.txt", h("span", "Nicht mehr verfügbar")));
  }
  if (item.kind === "event") {
    // The calendar can leave the day to its heading; a selection has none, so it goes above.
    const day = dayHeading(item.card.next_occurrence);
    return h("div",
      day ? h("span.kicker", day) : null,
      eventRow(item.card, {
        variant: "start",
        onOpen: (e) => navigate(`#/termin/${e.id}`),
        onMark: redraw,
      }));
  }
  return outingRow(item.card, (o) => navigate(`#/ort/${encodeURIComponent(o.slug)}`));
}
