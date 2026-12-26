/**
 * The shell: header, tab bar, hash router, and the two global conditions worth interrupting
 * for — no connection, and writes still waiting to be sent.
 *
 * Four surfaces, and the split follows what the family is actually asking.
 *
 *   HEUTE     what is on right now, then the day's settings, then the stack
 *   TERMINE   the next four weeks, grouped by day — the only dated thing in the app
 *   LISTEN    what the household gathered, and everything it set aside
 *   UMKREIS   the same six hundred places as a map, a list, or a record of how much is
 *             still blank. One tab, three modes, because they are one dataset seen three
 *             ways rather than three places to look.
 *
 * Routing is on the hash so the phone's back button does the obvious thing from a detail
 * sheet, and so a place — or an Umkreis mode — can be linked to directly.
 */

import { flushOutbox, guestSession, pendingWrites } from "./api.js";
import { DEVICE_REFUSED } from "./device.js";
import { renderAuswahl } from "./auswahl.js";
import { HOME, learnTagLabels, todayKey } from "./format.js";
import { invalidateDeck, refreshDeck } from "./deck.js";
import { renderDetail } from "./detail.js";
import { isUnsaved } from "./guest.js";
import { renderFlecken } from "./flecken.js";
import { renderSetup, renderStack, renderStart } from "./heute.js";
import { destroyMap, renderKarte } from "./karte.js";
import { renderListen } from "./listen.js";
import { renderEventDetail, renderTermine } from "./termine.js";
import { bellButton, invalidateNotifs, openNotifs } from "./notifs.js";
import { checkPhone } from "./reminders.js";
import { gearIcon, openSettings } from "./settings.js";
import {
  ACCOUNT_NEEDED, accountToast, isGuestRefusal, offerImport, SIGN_IN_URL, signInButton, takeImportedLine,
} from "./guest-ui.js";
import {
  cache, deviceMayUi, deviceName, invalidateCorpus, invalidatePeople, isDevice, loadViewer, meta, people, refreshMarks,
  isReloading, onCorpusArrived, setup, takeDroppedLine, takeMembersChanged, takeSessionExpired,
} from "./state.js";
import { daylightLine } from "./sun.js";
import { installSwipeNav } from "./gestures.js";
import { createNav } from "./nav.js";
import {
  closeScreen, closeSheet, closeTopLayer, failBlock, fill, h, layerCount, pageTitle, stateBlock, toast, watchLayers,
} from "./ui.js";
import { renderMyPhotos, renderReview } from "./review.js";

const hdr = document.getElementById("hdr");
const tabsEl = document.getElementById("tabs");

let view = document.getElementById("view");

/**
 * Every render paints into a brand-new `<main>`.
 *
 * Route handlers are async, and a slow one can finish after the family has already tapped
 * somewhere else. Swapping the element means the late render paints into a node that is no
 * longer in the document: invisible, harmless, and collected — instead of a deck appearing
 * under the map's header.
 */
function freshView() {
  const next = document.createElement("main");
  next.id = "view";
  next.className = "view";
  next.tabIndex = -1;
  view.replaceWith(next);
  view = next;
  return next;
}

const TABS = [
  ["heute", "Heute", () => (setup.started ? "#/stapel" : "#/heute")],
  ["termine", "Termine", () => "#/termine"],
  ["listen", "Listen", () => "#/listen"],
  ["umkreis", "Umkreis", () => `#/umkreis/${lastMode}`],
];

const TAB_OF = {
  heute: "heute", einstellen: "heute", stapel: "heute",
  termine: "termine", termin: "termine",
  listen: "listen",
  umkreis: "umkreis",
};

/** The three modes of Umkreis, and the one the tab button returns to. */
const MODES = [["karte", "Karte"], ["liste", "Liste"], ["flecken", "Besucht"]];
let lastMode = "karte";

/** Routes that were their own tab before the four-surface layout, kept as redirects. */
const MOVED = { karte: "#/umkreis/karte", flecken: "#/umkreis/flecken" };

/** A hand-typed `%` that is not an escape would otherwise throw before any route could answer. */
function decodeArg(raw) {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, query] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  return {
    name: parts[0] || "heute",
    arg: parts[1] ? decodeArg(parts[1]) : null,
    params: new URLSearchParams(query || ""),
  };
}

/** Filled at the end of the file: `createNav` writes to the entry the boot code settles first. */
let nav = null;

const ctx = {
  navigate: (hash) => nav.navigate(hash),
  back: () => nav.back(),
};

// ── header ────────────────────────────────────────────────────────────────────────

const WEEKDAY = new Intl.DateTimeFormat("de-DE", { weekday: "long" });
const CLOCK = new Intl.DateTimeFormat("de-DE", { hour: "numeric", minute: "2-digit" });

const TITLES = {
  heute: ["Was ist heute los?", null],
  "fotos-pruefen": ["Fotos prüfen", null],
  "meine-fotos": ["Meine Fotos", null],
  einstellen: ["Wie soll heute sein?", null],
  stapel: ["Wohin heute?", null],
  termine: ["Termine", "Vier Wochen, bis 60 Min Fahrt"],
  listen: ["Listen", HOME.name],
  umkreis: ["Umkreis", HOME.name],
  auswahl: ["Auswahl", null],
};

/** What the page is called: in the header, on the browser tab and to a screen reader. */
const titleOf = (route) => (route.name === "umkreis" && route.arg === "flecken"
  ? "Besucht" : (TITLES[route.name] || TITLES.heute)[0]);

function drawHeader(route) {
  const now = new Date();
  const title = titleOf(route);
  const [, kickerOverride] = TITLES[route.name] || TITLES.heute;
  const kicker = kickerOverride || `${WEEKDAY.format(now)} ${CLOCK.format(now)} · Eningen u. A.`;

  const pending = pendingWrites();
  const lines = [
    // The start page shows the daylight window in its own panel, so repeating it in the
    // header directly above would be the same sentence twice on one screen.
    route.name === "einstellen" ? daylightLine(HOME.lat, HOME.lon, now) : null,
    pending ? `${pending} ${pending === 1 ? "Eintrag wird" : "Einträge werden"} gespeichert, sobald ihr ${guestSession() ? "wieder angemeldet seid" : "Internet habt"}` : null,
    guestSession() && isUnsaved() ? "Dieser Browser speichert nichts, eure Einträge gehen beim Schließen verloren" : null,
  ].filter(Boolean);

  // The gear is on Heute only: settings are not one of the four surfaces and do not get a
  // tab, and on the deck the header is already carrying a recap the family needs more.
  // Neither is drawn on a paired device: everything behind them is refused to it.
  const showGear = (route.name === "heute" || route.name === "einstellen") && deviceMayUi("settings");
  // The bell belongs beside the two surfaces that are about dates. Not for a guest: marking a
  // Termin needs an account, so theirs is always empty, and "Anmelden" needs the room on a phone.
  const showBell = (route.name === "heute" || route.name === "termine") && deviceMayUi("notifications")
    && !guestSession();

  fill(hdr,
    h("div.hdr-top",
      h("div.hdr-title", h("span.kicker", kicker), h("h1", title)),
      h("div.hdr-actions",
        // Says which screen this is: a tablet acts as its person, and the people in front of it
        // should see that it is the tablet, not somebody's phone.
        isDevice() ? h("span.device-badge", { title: "Gekoppeltes Gerät" }, `Gerät · ${deviceName()}`) : null,
        // A guest lands in the app without passing the login page, so the way to an account has to
        // be on the page they are on, whichever tab that is.
        guestSession() ? h("a.chip.sm.hdr-signin", { href: SIGN_IN_URL, title: "Mit Google anmelden" }, "Anmelden") : null,
        showBell ? bellButton(() => openNotifs(ctx, { onClose: () => render() })) : null,
        showGear
          ? h("button.iconbtn", {
            type: "button",
            title: "Einstellungen",
            "aria-label": "Einstellungen",
            onclick: () => openSettings({ refresh: () => render() }),
          }, gearIcon())
          : null)),

    lines.length ? h("div.hdr-line", lines.join(" · ")) : null,

    // The one way out of a running deck.
    //
    // The bottom "Heute" tab does NOT lead here: with `setup.started` it points at the deck,
    // which is what makes it useless as an escape from the deck. The filter recap and its
    // "Ändern" chip used to sit on this row; changing the filter mid-stack is a new search,
    // and a new search starts on the front page anyway.
    route.name === "stapel"
      ? h("div.hdr-recap",
        h("button.chip.sm.back", { type: "button", onclick: () => ctx.navigate("#/heute") }, "← Startseite"))
      : null,

    navigator.onLine ? null : h("div.offline-bar", { style: "margin:4px calc(var(--pad) * -1) -10px" }, "Ohne Internet: Eingaben werden gemerkt"));
}

/**
 * Karte · Liste · Besucht. The first thing in the page, not in the header: every tab's
 * header is a kicker and a title and nothing else, so it keeps one height from tab to tab. It
 * sticks to the top of the scrolling page, so the switch stays one tap away down a long list.
 */
const modeBar = (mode) => h("nav.modes", { "aria-label": "Ansicht im Umkreis" },
  ...MODES.map(([id, label]) => h("button.chip.sm", {
    type: "button",
    ...(mode === id ? { class: "on", "aria-current": "page" } : {}),
    onclick: () => ctx.navigate(`#/umkreis/${id}`),
  }, label)));

function drawTabs(route) {
  const active = TAB_OF[route.name];
  fill(tabsEl, ...TABS.map(([id, label, href]) => h(`button.tab.tab-${id}`, {
    type: "button",
    ...(active === id ? { "aria-current": "page" } : {}),
    onclick: () => ctx.navigate(href()),
  }, h("span.glyph", h("i")), h("span", label))));
}

// ── router ────────────────────────────────────────────────────────────────────────

let rendered = false;
/** When the page on screen was drawn: see `redrawOld`. */
let drawnOn = todayKey();
let drawnAt = 0;

async function render() {
  const route = parseHash();

  if (MOVED[route.name]) { ctx.navigate(MOVED[route.name]); return; }

  closeSheet();
  // Silent: a route change is not the family stepping back out of the household screen, and
  // running its "return to Einstellungen" would open a sheet over the page they just reached.
  closeScreen({ silent: true });
  destroyMap();
  const root = freshView();
  // A tap on a tab took the page away under the focus. Not on the first page: there the
  // browser starts reading by itself.
  if (rendered) root.focus({ preventScroll: true });
  rendered = true;
  drawnOn = todayKey();
  drawnAt = Date.now();

  const isDetail = route.name === "ort" || route.name === "termin";
  hdr.hidden = isDetail;
  tabsEl.hidden = isDetail;
  if (!isDetail) {
    drawHeader(route);
    drawTabs(route);
  }
  // A place or a Termin puts its own name there once it is loaded.
  pageTitle(route.name === "ort" ? "Ort" : route.name === "termin" ? "Termin" : titleOf(route));

  try {
    switch (route.name) {
      case "einstellen":
        await renderSetup(root, ctx);
        break;
      case "stapel":
        await renderStack(root, ctx);
        break;
      case "termine":
        // `?host=museum:3984` narrows the calendar to one Veranstalter. A route rather than
        // screen state, so the back button leaves the filter behind, the tab button clears
        // it, and a Termin's own sheet can link straight into it.
        await renderTermine(root, { ...ctx, host: route.params.get("host") });
        break;
      case "termin":
        if (!route.arg) { ctx.navigate("#/termine"); return; }
        await renderEventDetail(root, route.arg, ctx);
        break;
      case "umkreis": {
        const mode = MODES.some(([id]) => id === route.arg) ? route.arg : "karte";
        lastMode = mode;
        // The views clear and refill what they are given, so they get a box below the bar.
        const page = h("div");
        fill(root, modeBar(mode), page);
        if (mode === "flecken") await renderFlecken(page, ctx);
        else await renderKarte(page, { ...ctx, mode, query: route.params.get("q") });
        break;
      }
      case "listen":
        await renderListen(root, ctx);
        break;
      case "fotos-pruefen":
        await renderReview(root, ctx);
        break;
      case "meine-fotos":
        await renderMyPhotos(root, ctx);
        break;
      case "auswahl":
        await renderAuswahl(root, route.arg, ctx);
        break;
      case "einstellungen":
        // The settings sheet, by address. A device is refused everything in it, so it gets
        // the refusal rather than a sheet whose every row fails.
        if (!deviceMayUi("settings")) {
          fill(root, refusedBlock());
          break;
        }
        await renderStart(root, ctx);
        // `#/einstellungen/haushalt` is where an invite link lands (haushalt.js).
        openSettings({ refresh: () => render(), focus: route.arg === "haushalt" ? "haushalt" : null });
        break;
      case "ort":
        if (!route.arg) { ctx.navigate("#/heute"); return; }
        await renderDetail(root, route.arg, ctx);
        break;
      default:
        await renderStart(root, ctx);
    }
  } catch (err) {
    // A personal page the server keeps for accounts: said as what it is, not as a fault.
    if (isGuestRefusal(err)) {
      fill(root, stateBlock(ACCOUNT_NEEDED, "Ohne Konto bleibt deine Merkliste in diesem Browser.", signInButton("a.btn")));
      accountToast();
      return;
    }
    console.error(err);
    if (err?.refused) { fill(root, refusedBlock()); return; }
    fill(root, failBlock(err, "Ohne Internet geht das gerade nicht.",
      h("button.btn", { type: "button", onclick: () => render() }, "Nochmal"),
      h("button.btn", { type: "button", onclick: () => ctx.navigate("#/heute") }, "Zum Anfang")));
  }
}

/** What a device sees where a person-only page would be: the server's own line, and a way on. */
function refusedBlock() {
  return stateBlock(DEVICE_REFUSED,
    "Dieses Gerät ist gekoppelt und darf stöbern, merken und Besuche eintragen. "
    + "Alles andere geht am eigenen Telefon.",
    h("button.btn", { type: "button", onclick: () => ctx.navigate("#/heute") }, "Zur Startseite"));
}

// A guest refusal that escaped every screen's own handling still gets the sign-in toast
// rather than a silent failure or a console error.
window.addEventListener("unhandledrejection", (e) => {
  if (!isGuestRefusal(e.reason)) return;
  e.preventDefault();
  accountToast();
});

// A link to one of our pages inside a sheet or a screen: it has to leave the layer behind in the
// history as well, which the browser's own handling of the link would not.
document.addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const link = e.target.closest?.('#sheet-root a[href^="#/"], #screen-root a[href^="#/"]');
  if (!link) return;
  e.preventDefault();
  ctx.navigate(link.getAttribute("href"));
});

// ── connection ────────────────────────────────────────────────────────────────────

/** Whether a sheet or a screen lies over the page. Redrawing the page would close it. */
const overlayOpen = () => layerCount() > 0;
const typing = () => Boolean(document.activeElement?.matches("input, textarea"));

/** Set once `/auth/me` has said whose entries these are: a replay must not run ahead of it. */
let mayDrain = false;

async function drain() {
  if (!mayDrain || !navigator.onLine || !pendingWrites()) return;
  const { sent, left, dropped } = await flushOutbox();
  if (!sent && !dropped.length) return;
  drawHeader(parseHash());
  // The copy in hand was loaded without these entries, or put right by guesswork.
  if (sent) cache.corpusDirty = true;

  const parts = [];
  if (sent) parts.push(`${sent} ${sent === 1 ? "Eintrag" : "Einträge"} gespeichert`);
  if (left) parts.push(`${left} noch offen`);
  if (dropped.length) parts.push(`${dropped.length} abgelehnt (${[...new Set(dropped)].join(", ")})`);
  toast(`${parts.join(" · ")}.`);
}

window.addEventListener("online", async () => {
  drawHeader(parseHash());
  // First what was written here, then what the server says: the other way round its answer
  // would not have the family's own entries in it yet.
  await drain();
  refreshDeck();
  // A phone that booted with no signal has no roster; the next screen that needs one asks
  // again rather than living out the session on an empty one.
  invalidatePeople();
  refreshMarks();
  // The map or the list on screen is a stored copy: now there is a newer one.
  if (parseHash().name === "umkreis" && cache.corpusStale && !overlayOpen()) render();
});
window.addEventListener("offline", () => drawHeader(parseHash()));
// An entry is also parked when only the server was away, and then no `online` event follows.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") drain(); });
setInterval(drain, 60_000);

// The map or the list was drawn from the copy in hand because the server took its time.
onCorpusArrived(() => {
  if (parseHash().name === "umkreis" && !overlayOpen() && !typing()) render();
});

// ── the household, while the page stays open ─────────────────────────────────────

/**
 * Somebody joined, left or was removed while this page stayed open: the pages on screen were
 * drawn without their entries and marks. There is no polling, so the check is one `/auth/me`
 * when the window comes back into view (at most once a minute). A changed member count
 * refetches and redraws, but never under an open sheet or screen — redrawing closes them — so
 * it waits for the next return then. A different household, or a session that has run out,
 * reloads the page (`loadViewer`), so under an open one, where somebody may be writing, it is not
 * even asked.
 */
let lastHouseholdCheck = 0;
let redrawOwed = false;
async function recheckHousehold() {
  if (document.visibilityState !== "visible") return;
  const now = Date.now();
  if (!overlayOpen() && now - lastHouseholdCheck >= 60_000) {
    lastHouseholdCheck = now;
    await loadViewer();
  }
  if (takeMembersChanged()) redrawOwed = true;
  if (!redrawOwed) return;
  if (overlayOpen()) return;
  redrawOwed = false;
  invalidateCorpus();
  invalidatePeople();
  refreshDeck();
  await refreshMarks();
  render();
}
document.addEventListener("visibilitychange", recheckHousehold);
window.addEventListener("focus", recheckHousehold);

/**
 * An installed app is not started in the morning, it is still open from last night, and the
 * tablet on the wall never closes at all. So a page from another day is drawn again, and the
 * start page after half an hour, because the light left and today's Termine move on. Never under
 * an open sheet or while somebody is typing.
 */
function redrawOld() {
  if (document.visibilityState !== "visible" || !rendered || overlayOpen()) return;
  if (typing()) return;
  const newDay = todayKey() !== drawnOn;
  if (!newDay && !(parseHash().name === "heute" && Date.now() - drawnAt > 30 * 60_000)) return;
  if (newDay) {
    // Yesterday's stack has yesterday's Termine on top, and the bell keeps only today.
    invalidateDeck();
    invalidateNotifs();
  }
  render();
}
document.addEventListener("visibilitychange", redrawOld);
window.addEventListener("focus", redrawOld);
setInterval(redrawOld, 60_000);

// ── start ─────────────────────────────────────────────────────────────────────────

/**
 * A notification opens a PATH, not a hash.
 *
 * The scheduler mints `/termine/412` because that is what reads sensibly on a lock screen,
 * and the server serves index.html for any unknown path — so the app loads, but with a route
 * its hash router cannot see. Translating here rather than asking the push side to emit `#/`
 * keeps the link legible and means a path typed or shared by hand works too.
 *
 * Only the paths that name a surface. Anything else falls through to the normal start route
 * rather than being guessed at.
 */
const PATH_ROUTES = [
  [/^\/termine\/(\d+)\/?$/, (m) => `#/termin/${m[1]}`],
  [/^\/ort\/([^/]+)\/?$/, (m) => `#/ort/${m[1]}`],
  [/^\/auswahl\/([^/]+)\/?$/, (m) => `#/auswahl/${m[1]}`],
  [/^\/(heute|termine|listen|umkreis|einstellungen)\/?$/, (m) => `#/${m[1]}`],
];

function hashFromPath(path) {
  for (const [re, to] of PATH_ROUTES) {
    const m = re.exec(path);
    if (m) return to(m);
  }
  return null;
}

// `replaceState` rather than assigning to `location.hash`: assigning fires `hashchange`,
// which would start a second render in parallel with the one below. The path is cleared at
// the same time, so a reload does not re-apply a link the family has already navigated away
// from.
//
// THE ROOT IS ALWAYS THE START PAGE. It used to reopen the card stack whenever a previous
// setup was remembered, which meant the app's own address answered a different question
// depending on what somebody did last time — typing it landed you mid-search, with cards for
// settings chosen on some earlier Saturday. "Was ist heute los?" is what the root is for: the
// light left in the day and what is on today, with "Wie letztes Mal" one tap away for anybody
// who did want the old stack.
// Right is back, left is forward, and the handler goes out of its way not to race the
// phone's own edge gesture. Installed once here rather than per screen: render() replaces the
// view element on every navigation, so a listener on it would not survive the first swipe.
installSwipeNav(ctx);

const opened = hashFromPath(location.pathname);
if (opened) history.replaceState(null, "", `/${opened}`);
else if (!location.hash) history.replaceState(null, "", "#/heute");
nav = createNav({
  window, layerCount, closeTopLayer, render: () => render(),
  home: () => (setup.started ? "#/stapel" : "#/heute"),
});
watchLayers(nav.layersChanged);
// The same paths, from a notification tapped while the app is already open (push-client.js).
window.addEventListener("wg:navigate", (e) => {
  ctx.navigate(hashFromPath(String(e.detail?.path ?? "").split(/[?#]/)[0]) ?? "#/heute");
});
// Who is looking decides what the header offers, so the first paint waits for it, up to a point
// (`paintAnyway`). `loadViewer` never rejects, and offline it answers from its mirror.
// The outbox is replayed only after it: a household change drops the parked writes of the old
// household (`followHousehold`), and a replay racing that would land them in the new one.

const whoLooks = () => `${guestSession()} ${isDevice()}`;
let paintedFor = null;
const firstPaint = () => { paintedFor = whoLooks(); render(); };
// On a connection that hangs, the last known answer is good enough to start with.
const paintAnyway = setTimeout(firstPaint, 2000);

loadViewer().then((viewer) => {
  clearTimeout(paintAnyway);
  // The first paint already has the count it was drawn with.
  takeMembersChanged();
  lastHouseholdCheck = Date.now();
  if (paintedFor !== whoLooks()) firstPaint();
  // One line at a time: the toast slot holds one, and each of these is said only once. The
  // expired flag is taken on every boot, shown or not, so it cannot turn up under a later sign-in.
  // The import's line waits for a signed-in page.
  const expired = takeSessionExpired();
  const line = (viewer?.kind === "user" && !guestSession() && !isReloading() ? takeImportedLine() : null) || takeDroppedLine();
  // Said once and never again, so it stays a little longer.
  if (line) toast(line, null, 10_000);
  else if (expired) accountToast("Die Anmeldung ist abgelaufen. Melde dich wieder an.");
  // After a sign-in, what this browser gathered as a guest is offered to the account — on the
  // page that stays, not on one `loadViewer` is about to reload.
  if (!isReloading()) offerImport(viewer);
  mayDrain = !isReloading();
  drain();
  // Asked ahead, so the first tap on a bell can say at once what this phone will do about it.
  if (!isReloading()) checkPhone();
});

// Tag labels come from the server so a renamed payoff does not need a front-end edit.
meta().then((m) => {
  learnTagLabels(m.tags || []);
}).catch(() => {
  // The built-in German labels are the fallback; nothing on screen depends on this call.
});

// The bells the other phone set. Fetched at boot for the same reason as the roster: every
// screen that draws a bell asks `isMarked()` synchronously, so the mirror has to be warm
// before the first paint rather than after it. `refreshMarks` never rejects.
refreshMarks();

// The roster is fetched once at boot rather than only by the screens that draw it, because
// `household()` is synchronous everywhere: the rating sheet on a detail page opened straight
// from a link would otherwise pre-fill "Wer war dabei" from nobody. `people()` never rejects
// — it falls back to its mirror, then to an empty roster — so there is nothing to catch.
people();
