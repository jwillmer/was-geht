/**
 * WEISSE FLECKEN — the long arc.
 *
 * One square per place in range; filled means the family has been there. After four years
 * the picture is still mostly empty, and that is the good news: it is the measure of how
 * much of their own surroundings is still unknown, which is the thing this product is for.
 */

import { outingRow } from "./cards.js";
import { ago, de, humanDate, weeksSince } from "./format.js";
import { corpus, setSetup } from "./state.js";
import { clear, h, loadingBlock, section, stateBlock } from "./ui.js";

export async function renderFlecken(root, { navigate }) {
  clear(root).append(loadingBlock(3));

  let items;
  let stale = null;
  let truncated = false;
  try {
    const loaded = await corpus();
    items = loaded.items;
    truncated = loaded.truncated;
    stale = loaded.stale ? ago(loaded.at) : null;
  } catch (err) {
    clear(root).append(stateBlock(
      err.offline ? "Kein Netz, und nichts im Zwischenspeicher." : "Der Server antwortet nicht.",
      err.offline ? "Die Bilanz braucht den Datensatz einmal." : err.message,
      h("button.btn", { type: "button", onclick: () => renderFlecken(root, { navigate }) }, "Nochmal")));
    return;
  }

  const visited = items.filter((o) => (o.visits || 0) > 0);
  const lastVisit = items.reduce((acc, o) => (o.last_visit && o.last_visit > (acc || "") ? o.last_visit : acc), null);

  clear(root).append(h("div.pad",
    stale ? h("div.offline-bar", `Zwischengespeicherte Daten von ${stale} — ohne Verbindung`) : null,
    balancePanel(items, visited, truncated),
    groupsSection(items, navigate),
    nudge(items, visited, lastVisit, navigate),
    statsRow(items, visited),
    visited.length
      ? section("Zuletzt entdeckt", null,
        h("div.rowlist", { style: "padding:0" },
          ...visited
            .slice()
            .sort((a, b) => String(b.last_visit).localeCompare(String(a.last_visit)))
            .slice(0, 5)
            .map((o) => outingRow(o, (x) => navigate(`#/ort/${x.slug}`)))))
      : null));
}

function balancePanel(items, visited, truncated) {
  const grid = h("div.cells");
  for (const o of items) {
    const cls = (o.visits || 0) > 0 ? "i.seen" : o.gem_candidate ? "i.gem" : "i";
    grid.append(h(cls, { title: o.name }));
  }

  return h("div.panel",
    h("div", { style: "display:flex;align-items:baseline;gap:var(--sp-6)" },
      h("span.mono", { style: "font-weight:600;font-size:var(--fs-display-xl);line-height:var(--lh-flush);letter-spacing:-.02em" }, String(visited.length)),
      h("span.mono.muted", { style: "font-size:var(--fs-num)" },
        truncated
          ? `von mindestens ${items.length} Orten im Umkreis`
          : `von ${items.length} Orten im Umkreis`)),
    grid,
    h("p.kicker", { style: "margin:11px 0 0;letter-spacing:.08em" },
      visited.length
        ? "Ein Feld = ein Ort. Gefüllt = ihr wart da."
        : "Ein Feld = ein Ort. Noch ist keines gefüllt — hier steht in ein paar Jahren eure Geschichte."));
}

/**
 * The record broken down by area.
 *
 * By municipality where the geocoder has got there, by drive-time ring where it has not.
 * The heading names which of the two it is, because "Nach Gemeinde" over rows that are all
 * "Unbekannt" would be a worse lie than the honest fallback.
 */
function groupsSection(items, navigate) {
  const byMunicipality = items.some((o) => o.municipality);
  const key = (o) => (byMunicipality ? o.municipality : o.proximity_ring ? `${o.proximity_ring}-Minuten-Ring` : null);

  const groups = new Map();
  for (const o of items) {
    const k = key(o);
    if (!k) continue;
    const g = groups.get(k) || { name: k, total: 0, seen: 0 };
    g.total += 1;
    if ((o.visits || 0) > 0) g.seen += 1;
    groups.set(k, g);
  }

  const rows = [...groups.values()]
    .sort((a, b) => b.total - a.total)
    .slice(0, byMunicipality ? 14 : 6);

  if (!rows.length) {
    return section("Nach Gegend", null,
      h("p.note", { style: "margin:0" },
        "Die Orte sind noch keiner Gemeinde zugeordnet — das trägt gerade ein Hintergrundlauf nach."));
  }

  return section(byMunicipality ? "Nach Gemeinde" : "Nach Fahrzeit-Ring", `${groups.size} Gruppen`,
    h("div.stack-v", { style: "gap:var(--sp-8)" }, ...rows.map((g) => h("button", {
      type: "button",
      style: "border:0;background:transparent;padding:0;text-align:left;color:inherit;min-height:44px",
      onclick: () => navigate(`#/umkreis/liste?q=${encodeURIComponent(g.name)}`),
    },
    h("div.spread", { style: "font-size:var(--fs-sm)" },
      h("span", { style: "font-weight:600" }, g.name),
      h("span.mono.muted", `${g.seen} / ${g.total}`)),
    h("div.bar", h("i", { style: `width:${Math.round((g.seen / g.total) * 100)}%` }))))));
}

/** The prompt, built only out of things that are true today. */
function nudge(items, visited, lastVisit, navigate) {
  const weeks = weeksSince(lastVisit);

  if (!visited.length) {
    return h("div.panel.accent",
      h("span.kicker", { style: "color:var(--accent)" }, "Noch nichts eingetragen"),
      h("p.display", { style: "margin:8px 0 0;font-size:var(--fs-card-lg)" },
        `${items.length} Orte im Umkreis, keiner davon besucht.`),
      h("p.note", { style: "margin:6px 0 0" },
        "Der erste eingetragene Besuch ist auch der erste Beleg, den ein Ort von euch bekommt — und das erste Netz, "
        + "auf das ein unbekannter Ort zurückfallen kann."),
      h("button.chip.sm.on", { type: "button", style: "align-self:flex-start;margin-top:9px", onclick: () => navigate("#/stapel") }, "Stapel öffnen"));
  }

  const thinnest = thinnestGroup(items);
  return h("div.panel.accent",
    h("span.kicker", { style: "color:var(--accent)" }, "Wo noch nichts ist"),
    h("p.display", { style: "margin:8px 0 0;font-size:var(--fs-card-lg)" },
      weeks === null
        ? `${items.length - visited.length} Orte sind noch weiß.`
        : `Letzter Besuch vor ${weeks} ${weeks === 1 ? "Woche" : "Wochen"} · ${items.length - visited.length} Orte sind noch weiß.`),
    thinnest
      ? h("p.note", { style: "margin:6px 0 0" },
        `${thinnest.name}: ${thinnest.total - thinnest.seen} von ${thinnest.total} nie besucht.`)
      : null,
    h("button.chip.sm.on", {
      type: "button",
      style: "align-self:flex-start;margin-top:9px",
      onclick: () => { setSetup({ novelty: "neu", ring: 60 }); navigate("#/stapel"); },
    }, "Als Stapel öffnen"));
}

function thinnestGroup(items) {
  const groups = new Map();
  for (const o of items) {
    const k = o.municipality || (o.proximity_ring ? `${o.proximity_ring}-Minuten-Ring` : null);
    if (!k) continue;
    const g = groups.get(k) || { name: k, total: 0, seen: 0 };
    g.total += 1;
    if ((o.visits || 0) > 0) g.seen += 1;
    groups.set(k, g);
  }
  return [...groups.values()]
    .filter((g) => g.total >= 5)
    .sort((a, b) => (a.seen / a.total) - (b.seen / b.total) || b.total - a.total)[0] || null;
}

function statsRow(items, visited) {
  const year = new Date().getFullYear();
  const thisYear = visited.filter((o) => String(o.last_visit || "").startsWith(String(year))).length;
  const rated = visited.filter((o) => o.avg_rating !== null && o.avg_rating !== undefined);
  const avg = rated.length
    ? de(rated.reduce((a, o) => a + Number(o.avg_rating), 0) / rated.length)
    : null;
  const newest = visited.length
    ? humanDate(visited.map((o) => o.last_visit).filter(Boolean).sort().at(-1))
    : null;

  return h("div", { style: "display:flex;gap:var(--sp-8)" },
    h("div.stat", h("b", String(thisYear)), h("span", `neu entdeckt ${year}`)),
    h("div.stat",
      h("b", avg ?? "—"),
      h("span", avg ? "⌀ Bewertung eurer Funde" : "noch keine Bewertung")),
    newest ? h("div.stat", h("b", { style: "font-size:var(--fs-sm)" }, newest), h("span", "letzter Besuch")) : null);
}
