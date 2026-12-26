/**
 * UMKREIS — the same dataset spread out, and the same surface as search.
 *
 * Two of the tab's three modes live here: the map and the sorted list. They are one screen
 * with one search field, because finding something on purpose and finding it on a map are
 * one act and there is no third search screen to learn. The third mode, "Besucht",
 * is the same corpus counted rather than placed, and lives in flecken.js.
 *
 * Filtering runs over the cached corpus rather than the API, which makes the search instant
 * and keeps working with no signal.
 */

import { creditLine, miniCard, outingRow } from "./cards.js";
import { ago, HOME, isSnoozed, payoffLabel, pictures } from "./format.js";
import { listOutings } from "./api.js";
import { corpus, isDevice } from "./state.js";
import { clear, debounce, failBlock, fill, h, keepFocus, loadingBlock, s, stateBlock } from "./ui.js";

/**
 * Every map asset comes from this server: the libraries from `node_modules` (`src/api/vendor.ts`),
 * the tiles and the label fonts from the volume (`src/api/tiles.ts`). The map used to load
 * Leaflet from unpkg.com and its tiles from tile.openstreetmap.org, which told two third parties
 * every time the family opened it.
 */
const MAPLIBRE_JS = "/vendor/maplibre-gl.mjs";
/**
 * The address of a file nothing `import`s, as the page's import map names it for this release. A
 * browser without import maps, or without this way to ask, gets the bare address.
 */
const released = (url) => {
  try { return import.meta.resolve(url); } catch { return url; }
};
const MAPLIBRE_CSS = released("/vendor/maplibre-gl.css");
const BASEMAPS_JS = "/vendor/basemaps.mjs";
const PMTILES_JS = released("/vendor/pmtiles.js");
const TILES = "/tiles/region.pmtiles";
/** One glyph range of one face, asked for before the style is built: see `probe`. */
const FONT_PROBE = "/tiles/fonts/Noto%20Sans%20Regular/0-255.pbf";
const ATTRIBUTION = "© OpenStreetMap-Mitwirkende (ODbL) · Protomaps";
const PAGE = 120;

const SORTS = [
  ["nah", "Nächste"],
  ["belegt", "Gut beschrieben zuerst"],
  ["unsere", "Unsere Bewertung"],
  ["nie", "Nie da gewesen"],
  ["unbekannt", "Kaum beschrieben zuerst"],
];

const SORTERS = {
  nah: (a, b) => (a.drive_minutes ?? 999) - (b.drive_minutes ?? 999),
  belegt: (a, b) => (b.endorsement || 0) - (a.endorsement || 0),
  unsere: (a, b) => (Number(b.avg_rating) || -1) - (Number(a.avg_rating) || -1),
  nie: (a, b) => (a.visits || 0) - (b.visits || 0) || (a.drive_minutes ?? 999) - (b.drive_minutes ?? 999),
  unbekannt: (a, b) => (a.endorsement || 0) - (b.endorsement || 0),
};

/** Set to "off" once somebody does not want the hint below; /ki sets the same key. */
const AI_HINT_KEY = "wg.ai.hint.v1";

const aiHintOff = () => {
  try { return localStorage.getItem(AI_HINT_KEY) === "off"; } catch { return false; }
};

/**
 * Whether a search that found nothing is worth the one line about an assistant: only when it was
 * a sentence, three words or more. That is the question an assistant can take and this search
 * cannot. Never on a paired tablet, which is nobody's own.
 */
export const offersAssistant = (query) =>
  !isDevice() && !aiHintOff() && (query.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 3;

function assistantHint() {
  const line = h("p.note", { style: "margin:0 var(--pad)" },
    "Lieber in ganzen Sätzen fragen? Das geht mit einem KI-Assistenten wie ChatGPT oder Claude. ",
    h("a", { href: "/ki" }, "So geht es"),
    h("button.linkbtn", {
      style: "display:block",
      type: "button",
      onclick: () => {
        try { localStorage.setItem(AI_HINT_KEY, "off"); } catch { /* gone for now, then */ }
        line.remove();
      },
    }, "Nicht mehr zeigen"));
  return line;
}

/** Single words that find something, for a search that found nothing. */
const SUGGESTIONS = ["Wasser", "Tiere", "Spielplatz"];

/**
 * What the search took everyday words for, as one line: "Schwimmbad" finds a Freibad, and somebody
 * who reads "Freibad" in the results should not have to wonder why. Null when it took them as said.
 */
export function readAsLine(readAs = []) {
  const plain = (as) => as.replace(/^als (.+) erfasst$/, "$1").replace(/ erfasst$/, "").replace(/ oder (?=\p{Lu})/gu, ", ");
  const said = [...new Set(readAs.filter(({ word, as }) => as.toLowerCase() !== word).map(({ as }) => plain(as)))];
  return said.length ? `Gesucht nach: ${said.join(", ")}` : null;
}

/** Survives navigation away and back, so a search is not lost on a detour to a detail. */
const ui = { query: "", sort: "nah", selected: null, shown: PAGE };

/**
 * Server-ranked results for the current query, or null when only the local filter has run.
 *
 * The local filter is a substring match and stays: it is instant, works with no signal, and
 * is what you want when you already know the name. But it cannot answer the question the
 * family actually asks. "Wasser zum Planschen im Sommer" shares no substring with
 * "Eyachbad", so the local pass returns nothing while the server, which ranks by meaning,
 * returns 87 places. Both run; the server's answer replaces the local one when it arrives.
 */
let ranked = { query: null, ids: null, mode: null, seq: 0, failed: false };

let mapLibs = null;

/** A classic script, for the one library whose module build a browser cannot resolve. */
const loadScript = (src) => new Promise((resolve, reject) => {
  document.head.append(h("script", { src, onload: resolve, onerror: () => reject(new Error(`${src} lud nicht`)) }));
});

/**
 * MapLibre, the Protomaps style and the PMTiles reader, loaded on first use and kept.
 *
 * The three are the app's only third-party code; everything else is hand-written. They are
 * fetched only when the map is opened, so the deck and the list never pay for a megabyte of
 * map library.
 */
function loadMapLibs() {
  if (!mapLibs) {
    // Waited for like the code: a map built before its sheet has unplaced controls and logs so.
    const css = new Promise((resolve, reject) => {
      document.querySelector(`link[href="${MAPLIBRE_CSS}"]`)?.remove();
      document.head.append(h("link", {
        rel: "stylesheet", href: MAPLIBRE_CSS, onload: resolve,
        onerror: () => reject(new Error("MapLibre-CSS lud nicht")),
      }));
    });
    mapLibs = Promise.all([
      import(MAPLIBRE_JS),
      import(BASEMAPS_JS),
      window.pmtiles ? Promise.resolve() : loadScript(PMTILES_JS),
      css,
    ]).then(([maplibre, basemaps]) => {
      if (!window.pmtiles) throw new Error("PMTiles lud nicht");
      maplibre.addProtocol("pmtiles", new window.pmtiles.Protocol().tile);
      return { maplibre, basemaps };
    }).catch((err) => { mapLibs = null; throw err; });
  }
  return mapLibs;
}

/**
 * Whether the tiles and the label fonts are on the server, asked once per map.
 *
 * Both are files the owner puts on the volume by hand (`scripts/tiles.sh`,
 * `scripts/map-assets.sh`), so either may be missing on a fresh box. Asked up front rather than
 * left to fail inside MapLibre, because a missing file there is not an error the map recovers
 * from: it is a blank canvas and a console full of 404s. A network failure counts as missing.
 */
async function probe() {
  const exists = (url) => fetch(url, { method: "HEAD", credentials: "same-origin" })
    .then((res) => res.ok, () => false);
  const [tiles, labels] = await Promise.all([exists(TILES), exists(FONT_PROBE)]);
  return { tiles, labels };
}

/**
 * The Protomaps "light" style, warmed towards the app's paper colours.
 *
 * Without the tiles it is a plain background and nothing else: the pins still go on top, and a
 * place you can tap is more use than a map that refuses to open. Without the fonts it is the
 * same map without its text layers — place names need glyphs MapLibre cannot draw from a web font.
 */
function mapStyle(basemaps, { tiles, labels }) {
  const background = { id: "background", type: "background", paint: { "background-color": "#F0EADC" } };
  if (!tiles) return { version: 8, sources: {}, layers: [background] };

  const flavor = { ...basemaps.namedFlavor("light"), background: "#F0EADC", earth: "#FBF6EC" };
  const origin = location.origin;
  const style = {
    version: 8,
    sources: {
      protomaps: { type: "vector", url: `pmtiles://${origin}${TILES}`, attribution: ATTRIBUTION },
    },
    layers: basemaps.layers("protomaps", flavor, labels ? { lang: "de" } : undefined),
  };
  if (labels) {
    // Absolute: MapLibre resolves glyph and sprite URLs itself and wants a full one.
    style.glyphs = `${origin}/tiles/fonts/{fontstack}/{range}.pbf`;
    style.sprite = `${origin}/tiles/sprites/v4/light`;
  }
  return style;
}

const matches = (o, q) => !q
  || o.name.toLowerCase().includes(q)
  || (o.municipality || "").toLowerCase().includes(q)
  || (o.district || "").toLowerCase().includes(q)
  || (o.payoff || []).some((k) => k.includes(q) || payoffLabel(k).toLowerCase().includes(q));

/**
 * `mode` is "karte" or "liste" and comes from the route, not from a toggle in the page.
 *
 * It is in the URL because it is one of the three things the tab's header chips switch
 * between, and because the back button should undo a mode change the same way it undoes a
 * tab change — which a variable in this module could not do.
 */
export async function renderKarte(root, { navigate, query, mode = "karte" }) {
  // Leaving this surface tears the map down too: nothing else will ever reach that instance.
  destroyMap();
  const showList = mode === "liste";
  if (query !== undefined && query !== null && query !== ui.query) {
    ui.query = query;
    ui.shown = PAGE;
  }
  clear(root).append(loadingBlock(3));

  let items;
  let stale = null;
  try {
    const loaded = await corpus();
    items = loaded.items;
    stale = loaded.stale ? ago(loaded.at) : null;
  } catch (err) {
    clear(root).append(failBlock(err, "Ohne Internet können wir die Orte gerade nicht laden.",
      h("button.btn", { type: "button", onclick: () => renderKarte(root, { navigate, mode, query }) }, "Nochmal")));
    return;
  }

  const open = (outing) => navigate(`#/ort/${outing.slug}`);
  const body = h("div");

  const search = h("input", {
    type: "search",
    value: ui.query,
    placeholder: "Ort oder Wunsch, z. B. Spielplatz",
    "aria-label": "Orte suchen",
    oninput: debounce((e) => {
      ui.query = e.target.value;
      ui.selected = null;
      ui.shown = PAGE;
      paint();
      askServer(ui.query);
    }),
  });

  fill(root,
    stale ? h("div.offline-bar", `Ohne Internet: Stand von ${stale}`) : null,
    h("div.searchbar", h("div.box", searchIcon(), search)),
    body);

  function searchFor(word) {
    ui.query = word;
    ui.selected = null;
    ui.shown = PAGE;
    search.value = word;
    paint();
    askServer(word);
  }

  function paint() {
    // Every repaint builds a new pane, so the previous map has to go with it — otherwise a
    // ten-letter search leaves ten live maps, each with its own WebGL context, for detached DOM.
    destroyMap();
    const q = ui.query.trim().toLowerCase();

    // Server ranking wins when it is for this query: it understands what the words mean,
    // and re-sorting it by distance would throw away the only reason it is relevant.
    let list;
    let semantic = false;
    let readAs = null;
    if (q && ranked.ids && ranked.query === ui.query.trim()) {
      const byId = new Map(items.map((o) => [o.id, o]));
      const hits = ranked.ids.map((id) => byId.get(id)).filter(Boolean);
      semantic = ranked.mode === "semantic";
      readAs = readAsLine(ranked.readAs);
      list = ui.sort === "nah" && semantic
        ? hits
        : hits.slice().sort(SORTERS[ui.sort] || SORTERS.nah);
      // Anything the substring filter found that the ranking missed still belongs here.
      const seen = new Set(list.map((o) => o.id));
      for (const o of items) if (matches(o, q) && !seen.has(o.id)) list.push(o);
    } else {
      list = items.filter((o) => matches(o, q)).sort(SORTERS[ui.sort] || SORTERS.nah);
    }

    if (!list.length && q && ranked.failed && ranked.query === ui.query.trim()) {
      clear(body).append(stateBlock(
        "Die Suche hat gerade nicht geklappt.",
        `Bei den Namen haben wir zu „${ui.query}“ nichts gefunden. Versucht es noch einmal, dann suchen wir gründlicher.`,
        h("button.btn", {
          type: "button",
          onclick: () => { ranked = { ...ranked, query: null, failed: false }; paint(); askServer(ui.query); },
        }, "Nochmal")));
      return;
    }
    if (!list.length) {
      const asked = q && ranked.query === ui.query.trim();
      fill(body, !q
        ? stateBlock("Hier gibt es noch keine Orte.")
        : asked
          ? stateBlock("Dazu haben wir nichts gefunden.",
            "Versucht es mit einem Wort, zum Beispiel:",
            ...SUGGESTIONS.map((word) => h("button.chip", { type: "button", onclick: () => searchFor(word) }, word)))
          : stateBlock("Wird gesucht …"),
      asked && offersAssistant(q) ? assistantHint() : null);
      return;
    }

    // `fill`, not `clear().append()`: the hint is conditional, and `Element.append(null)`
    // does not skip the child, it writes the string "null" into the page.
    fill(body,
      semantic
        ? h("div.hint", `${list.length === 1 ? "1 Treffer" : `${list.length} Treffer, beste zuerst`}`)
        : null,
      readAs ? h("div.hint", readAs) : null,
      showList ? listPane(list, open, () => keepFocus(body, paint)) : mapPane(list, open, navigate));
  }

  /**
   * Ask the server what the query means.
   *
   * Sequence-numbered because a fast typist outruns the network: an earlier request landing
   * after a later one would show results for a query that is no longer on screen. A
   * failure is said only when the local filter found nothing either: an error banner over
   * working results would be worse than the missing ranking.
   */
  async function askServer(raw) {
    const query = raw.trim();
    // The number goes up here too, or an answer still on its way would bring its search back.
    if (!query) { ranked = { query: null, ids: null, mode: null, seq: ranked.seq + 1 }; return; }
    const seq = ++ranked.seq;
    try {
      const res = await listOutings({ q: query, maxDriveMinutes: 60, limit: 200 });
      if (seq !== ranked.seq || !root.isConnected) return;
      ranked = { query, ids: res.items.map((o) => o.id), mode: res.mode ?? "semantic", readAs: res.readAs, seq };
      paint();
    } catch {
      if (seq !== ranked.seq) return;
      ranked = { query, ids: null, mode: null, seq, failed: true };
      if (root.isConnected && !body.querySelector(".rowlist, #map")) paint();
    }
  }

  paint();
  if (ui.query.trim()) askServer(ui.query);
}

function searchIcon() {
  return s("svg", { width: 15, height: 15, viewBox: "0 0 14 14", fill: "none", "aria-hidden": "true", style: "color:var(--ink3);flex:0 0 auto" },
    s("circle", { cx: 6, cy: 6, r: 4.4, stroke: "currentColor", "stroke-width": 1.4 }),
    s("path", { d: "M9.4 9.4L13 13", stroke: "currentColor", "stroke-width": 1.4 }));
}

/**
 * The colour of "not today".
 *
 * MapLibre paints its markers with WebGL, so they cannot read the CSS custom properties the
 * rest of the app themes itself with — every colour here is a literal, as it already was for
 * the other four. This one is picked to sit quietly on the light base map without reading as
 * a category of its own.
 */
const SNOOZED = "#8B9096";

// ── list ──────────────────────────────────────────────────────────────────────────

function listPane(list, open, repaint) {
  const rows = h("div.rowlist");

  const draw = () => clear(rows).append(
    ...list.slice(0, ui.shown).map((o) => outingRow(o, open)),
    list.length > ui.shown
      ? h("button.btn", { type: "button", style: "margin:14px 0", onclick: () => { ui.shown += PAGE; draw(); } },
        `Weitere ${Math.min(PAGE, list.length - ui.shown)} von ${list.length} zeigen`)
      : h("p.note", { style: "padding:14px 0 0" }, `${list.length} ${list.length === 1 ? "Ort" : "Orte"} · Ende der Liste.`));

  draw();

  return h("div",
    h("div.sortbar", ...SORTS.map(([id, label]) => h("button.chip.sm", {
      type: "button",
      "aria-pressed": ui.sort === id ? "true" : "false",
      onclick: () => { ui.sort = id; ui.shown = PAGE; repaint(); },
    }, label))),
    rows);
}

// ── map ───────────────────────────────────────────────────────────────────────────

/**
 * Pins on a real base map, with no drive-time rings drawn on top: the hour boundary is an
 * isochrone shaped by the motorways, not a circle, and sketching one would be a claim about
 * geography we have not measured.
 */
/**
 * The one live map.
 *
 * MapLibre holds a WebGL context and window listeners for every map it builds and only lets go
 * of them on `remove()`, so exactly one may exist at a time and it is this one. Browsers cap
 * WebGL contexts at a handful per page and drop the oldest without asking.
 */
let liveMap = null;

/** Also for leaving Umkreis (app.js): a map nobody sees would go on loading tiles and fonts. */
export function destroyMap() {
  if (!liveMap) return;
  liveMap.remove();
  liveMap = null;
}

/** How far from a pin a finger may land and still mean it, in CSS pixels. */
const TAP_SLOP = 12;

/**
 * The pin's look, decided here once and handed to the map as plain feature properties.
 *
 * A place waved away is drawn small, grey and half-transparent. It has to be visible — the
 * whole point is to recognise it and not tap it again — but it must never compete with a place
 * that is still on offer. So the snooze wins over every other colour here: what matters about it
 * today is not that it is a gem or a cave, it is that it was already considered and set aside.
 */
function pinProps(o) {
  const visited = (o.visits || 0) > 0;
  const snoozed = isSnoozed(o);
  return {
    r: snoozed ? 4 : o.look_at_only ? 4 : 5.5,
    w: snoozed ? 1 : 2,
    stroke: snoozed ? SNOOZED : visited ? "#67675F" : "#FBF6EC",
    fill: snoozed ? SNOOZED : o.gem_candidate ? "#F4C542" : o.look_at_only ? "#544D66" : "#BE3A13",
    fillOpacity: snoozed ? 0.55 : visited ? 0 : 1,
  };
}

function mapPane(list, open, navigate) {
  const mapEl = h("div", { id: "map" });
  const legend = h("div.map-legend",
    h("span", h("i", { style: "background:var(--accent)" }), "noch nie da"),
    h("span", h("i", { style: "border:2px solid var(--ink3)" }), "schon besucht"),
    h("span", h("i", { style: "background:var(--gem);border-radius:2px" }), "noch ohne Beschreibung"),
    h("span", h("i", { style: "background:var(--cave)" }), "nur zum Schauen"),
    h("span", h("i", { style: `background:${SNOOZED};opacity:.55` }), "weggelegt"));
  const slot = h("div");
  const pane = h("div", mapEl, legend, slot);

  const show = (outing) => {
    // The card's thumbnail is a photograph like any other and owes its credit. At 62 px there is
    // no room for it ON the picture, so it goes under the card. `fill`, because a picture
    // without a credit (none, or a generated one) gives null.
    fill(slot, miniCard(outing, open), creditLine(pictures(outing, 480)[0]));
  };

  const placed = list.filter((o) => o.lat !== null && o.lon !== null);

  Promise.all([loadMapLibs(), probe()]).then(([{ maplibre, basemaps }, found]) => {
    if (!mapEl.isConnected) return;
    destroyMap();
    const map = new maplibre.Map({
      container: mapEl,
      style: mapStyle(basemaps, found),
      center: [HOME.lon, HOME.lat],
      // MapLibre's tiles are 512 px against Leaflet's 256, so one zoom level lower is the same view.
      zoom: 9,
      maxZoom: 18,
      attributionControl: false,
      // Rotating and tilting a map of footpaths only ever happens by accident.
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
    });
    liveMap = map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-left");
    // Not compact: the ODbL wants the credit visible wherever the map is, not behind a button.
    if (found.tiles) map.addControl(new maplibre.AttributionControl({ compact: false }), "bottom-right");
    const unavailable = () => {
      if (!mapEl.querySelector(".map-note")) mapEl.append(h("div.map-note", { role: "status" }, "Karte nicht verfügbar"));
    };
    if (!found.tiles) unavailable();
    // A file that is there but unreadable (cut short, or another tile schema) passes the probe
    // and fails here, as an error on the source: the pins stay, and the note says why the rest
    // is blank.
    map.on("error", (e) => { if (e.sourceId === "protomaps") unavailable(); });

    map.on("load", () => {
      map.addSource("home", {
        type: "geojson",
        data: { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [HOME.lon, HOME.lat] } },
      });
      map.addLayer({
        id: "home", type: "circle", source: "home",
        paint: { "circle-radius": 6, "circle-color": "#FBF6EC", "circle-stroke-color": "#1D2024", "circle-stroke-width": 3 },
      });
      map.addSource("places", {
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: placed.map((o, i) => ({
            type: "Feature",
            properties: { i, ...pinProps(o) },
            geometry: { type: "Point", coordinates: [o.lon, o.lat] },
          })),
        },
      });
      // In list order, later pins over earlier ones, as Leaflet drew them — within a tile. Where
      // two pins overlap across a tile edge the order is MapLibre's.
      map.addLayer({
        id: "places", type: "circle", source: "places",
        paint: {
          "circle-radius": ["get", "r"],
          "circle-stroke-width": ["get", "w"],
          "circle-stroke-color": ["get", "stroke"],
          "circle-color": ["get", "fill"],
          "circle-opacity": ["get", "fillOpacity"],
        },
      });
    });

    // A box around the tap rather than the exact pixel: the pins are 8 to 11 px across, and a
    // fingertip is not. The nearest pin in the box wins.
    map.on("click", (e) => {
      if (!map.getLayer("places")) return;
      const { x, y } = e.point;
      const hits = map.queryRenderedFeatures([[x - TAP_SLOP, y - TAP_SLOP], [x + TAP_SLOP, y + TAP_SLOP]], { layers: ["places", "home"] });
      if (!hits.length) return;
      const dist = (f) => {
        const p = map.project(f.geometry.coordinates);
        return (p.x - x) ** 2 + (p.y - y) ** 2;
      };
      const best = hits.reduce((a, b) => (dist(b) < dist(a) ? b : a));
      if (best.layer.id === "home") {
        new maplibre.Popup({ closeButton: false }).setLngLat(best.geometry.coordinates).setText("Eningen").addTo(map);
        return;
      }
      const outing = placed[best.properties.i];
      if (outing) { ui.selected = outing.id; show(outing); }
    });

    // Built before it is in the document, so MapLibre has to be told the real size.
    requestAnimationFrame(() => { if (liveMap === map) map.resize(); });
  }).catch(() => {
    if (!mapEl.isConnected) return;
    // No WebGL, or the library did not load. The places are the same either way.
    if (liveMap) destroyMap();
    mapEl.remove();
    clear(legend);
    clear(slot).append(stateBlock(
      "Karte nicht verfügbar.",
      "Die Karte lässt sich auf diesem Gerät gerade nicht zeichnen. Dieselben Orte stehen in der Liste.",
      h("button.btn", { type: "button", onclick: () => navigate("#/umkreis/liste") }, "Zur Liste")));
  });

  // Chosen before the map exists, so the card is there while it loads. If the map cannot be
  // drawn at all, the catch above replaces it with the way to the list.
  // The tapped one, else the first of the list, so that the map and "Liste" begin with the same.
  const start = list.find((o) => o.id === ui.selected) || list[0];
  if (start) show(start);

  return pane;
}
