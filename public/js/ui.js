/**
 * The smallest DOM layer that makes the rest readable: an element builder, a bottom sheet,
 * a full-screen panel, and a toast. No framework, no build step — see the README for why.
 */

/**
 * h("div.foo", {onclick}, ...children)
 *
 * The tag string may carry one `.class` chain, which is how nearly every element in this
 * app is written; anything dynamic goes through the props object.
 */
export function h(spec, props, ...children) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");

  const isProps = props && typeof props === "object" && !props.nodeType && !Array.isArray(props);
  if (!isProps) {
    if (props !== undefined) children.unshift(props);
    props = null;
  }

  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = [el.className, v].filter(Boolean).join(" ");
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }

  add(el, children);
  return el;
}

function add(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) add(el, c);
    else el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  el.replaceChildren();
  return el;
}

/**
 * Replace an element's contents. Unlike `Element.append`, a null child is skipped rather
 * than stringified into the page — every view here is built from conditional fragments.
 */
export function fill(el, ...children) {
  el.replaceChildren();
  add(el, children);
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** Same idea as `h`, in the SVG namespace. Used for icons and the generated card. */
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) if (c) el.append(c);
  return el;
}

/** A labelled block: mono kicker, optional right-hand hint, then content. */
export function section(title, hint, ...content) {
  return h("section.stack-v", { style: "gap:var(--sp-7)" },
    title && h("div.spread", h("span.kicker", title), hint && h("span.mono.dim", hint)),
    ...content);
}

// ── toast ─────────────────────────────────────────────────────────────────────────

let toastTimer = null;

/**
 * One toast at a time, and every destructive-ish action routes its undo through here.
 * `action` is `{ label, run }`; the toast stays until it is replaced or times out.
 */
export function toast(message, action, ms = 5200) {
  const root = document.getElementById("toast-root");
  clearTimeout(toastTimer);
  clear(root).append(
    h("div.toast",
      h("p", message),
      action && h("button", {
        type: "button",
        onclick: () => { clear(root); action.run(); },
      }, action.label)));
  toastTimer = setTimeout(() => clear(root), ms);
}

/**
 * A button that asks twice, like "Person entfernen": the first tap arms it and shows `warning`
 * underneath (none when the screen already says it), the second runs `run`. A destructive one
 * (`.btn.dangerq`, the default) turns solid red once armed; a primary one stays as it is.
 */
export function armedButton(label, armedLabel, warning, run, cls = "btn.dangerq") {
  const note = warning ? h("p.note.hharmed", { hidden: true }, warning) : null;
  const btn = h(`button.${cls}`, { type: "button" }, label);
  let armed = false;
  btn.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      btn.textContent = armedLabel;
      if (btn.classList.contains("dangerq")) btn.classList.replace("dangerq", "danger");
      if (note) note.hidden = false;
      return;
    }
    btn.disabled = true;
    await run();
    btn.disabled = false;
  });
  return [btn, note];
}

// ── layers over the page ──────────────────────────────────────────────────────────

let onLayers = () => {};

/** `fn()` whenever a sheet or a screen opens or closes. */
export const watchLayers = (fn) => { onLayers = fn; };

export const layerCount = () => (screenClose ? 1 : 0) + (sheetClose ? 1 : 0);

/** Closes the sheet, or without one the screen: what the phone's back button is for. */
export const closeTopLayer = () => { if (sheetClose) sheetClose(); else screenClose?.(); };

/**
 * What lies under a layer cannot be reached while it is open, by Tab or by a screen reader.
 * `opener` is what had the focus before; it gets it back, or the page does when it is gone.
 */
function layersChanged(opener = null) {
  const app = document.getElementById("app");
  const screen = document.getElementById("screen-root");
  app.inert = layerCount() > 0;
  screen.inert = Boolean(sheetClose);
  if (opener) {
    const target = opener.isConnected && !opener.closest("[inert]") ? opener
      : screenClose && !sheetClose ? screen.firstElementChild : document.getElementById("view");
    target?.focus({ preventScroll: true });
  }
  onLayers();
}

/**
 * Redraws `container` and puts the keyboard focus back where it was: on the button with the
 * same words, or the one that took its place.
 */
export function keepFocus(container, redraw) {
  const had = document.activeElement;
  if (!had || had === container || !container.contains(had)) { redraw(); return; }
  const alike = () => [...container.querySelectorAll(had.tagName)].filter((el) => el.classList[0] === had.classList[0]);
  const at = alike().indexOf(had);
  redraw();
  const now = alike();
  const next = now.find((el) => el.textContent === had.textContent) ?? now[at];
  (next && !next.disabled ? next : container).focus({ preventScroll: true });
}

/** The words on the browser tab and in its history, and what a screen reader says on arrival. */
export function pageTitle(text) {
  document.title = text ? `${text} · Wohin heute?` : "Wohin heute?";
}

// ── bottom sheet ──────────────────────────────────────────────────────────────────

let sheetClose = null;

/**
 * Modal bottom sheet. `build(close)` returns the sheet's children.
 *
 * Closing is always available three ways — the ✕, the backdrop, and Escape — because this
 * runs one-handed on a phone and a sheet that traps you is worse than one you dismiss by
 * accident.
 *
 * `focusField` puts the cursor in the first field, for a sheet that is about typing a name.
 * Everywhere else the phone's keyboard would cover what the sheet is about.
 */
export function openSheet(title, build, { onClose, wide = false, focusField = false } = {}) {
  closeSheet();
  const opener = document.activeElement;
  const root = document.getElementById("sheet-root");

  const close = () => {
    if (sheetClose !== close) return;
    sheetClose = null;
    clear(root);
    document.removeEventListener("keydown", onKey);
    layersChanged(opener);
    onClose?.();
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };

  // `wide`: a sheet of many sections (Einstellungen). In a wide window its body runs in two
  // columns instead of one long strip; on a phone the wrapper is invisible to the layout.
  const body = build(close);
  const sheet = h(wide ? "div.sheet.wide" : "div.sheet", { role: "dialog", "aria-modal": "true", "aria-label": title },
    h("div.spread",
      h("h2", title),
      h("button.x", { type: "button", "aria-label": "Schließen", onclick: close }, "✕")),
    ...(wide ? [h("div.sheet-body", ...body)] : body));

  const backdrop = h("div.scrim-bg", {
    onclick: (e) => { if (e.target === backdrop) close(); },
  }, sheet);

  sheetClose = close;
  root.append(backdrop);
  document.addEventListener("keydown", onKey);
  // The sheet itself and never a button, because a focus ring on the first rating dot reads as
  // if it were already chosen.
  sheet.tabIndex = -1;
  ((focusField && sheet.querySelector("input, textarea")) || sheet).focus({ preventScroll: true });
  layersChanged();
  return close;
}

export function closeSheet() {
  sheetClose?.();
}

// ── full-screen panel ─────────────────────────────────────────────────────────────

let screenClose = null;

/**
 * A screen that covers the app rather than rising from its bottom edge.
 *
 * The bottom sheet is for one decision made in a few seconds; this is for a list you scroll
 * and edit, and giving it a back arrow and the whole viewport says so. It sits *below* the
 * sheet layer on purpose: editing a person opens a sheet on top of it, and the list stays
 * visible underneath rather than being wiped out from under the editor.
 */
export function openScreen(title, build, { onClose, sub } = {}) {
  closeScreen();
  const opener = document.activeElement;
  const root = document.getElementById("screen-root");

  /**
   * `silent` is the difference between the family leaving this screen and the router taking
   * it away underneath them. `onClose` typically goes back to whatever opened the screen, and
   * running that during a route change would drop a sheet onto the page they just navigated
   * to — so `render()` closes it silently and only the back arrow and Escape hand control back.
   */
  const close = (silent = false) => {
    if (screenClose !== close) return;
    screenClose = null;
    clear(root);
    document.removeEventListener("keydown", onKey);
    layersChanged(opener);
    if (!silent) onClose?.();
  };
  // Escape belongs to the topmost layer. With a sheet open above this screen, that is the
  // sheet — closing both at once would throw away the list as well as the editor.
  const onKey = (e) => { if (e.key === "Escape" && !sheetClose) close(); };

  const el = h("div.screen", { role: "dialog", "aria-modal": "true", "aria-label": title, tabindex: "-1" },
    h("div.screen-head",
      // Wrapped, not passed directly: a handler receives the click event, which would arrive
      // as a truthy `silent`.
      h("button.iconbtn", { type: "button", "aria-label": "Zurück", onclick: () => close() }, "←"),
      // `sub` is a mono line under the heading — a count, usually. It may be a live node, so
      // a screen that is still loading can fill it in without redrawing its own head.
      sub === undefined || sub === null
        ? h("h2", title)
        : h("div.screen-title", h("h2", title), h("span.kicker", sub))),
    h("div.screen-body", ...build(() => close())));

  screenClose = close;
  root.append(el);
  document.addEventListener("keydown", onKey);
  el.focus({ preventScroll: true });
  layersChanged();
  return () => close();
}

export function closeScreen({ silent = false } = {}) {
  screenClose?.(silent);
}

// ── shared empty / error / loading states ─────────────────────────────────────────

export function stateBlock(heading, body, ...actions) {
  return h("div.state",
    h("h2", heading),
    body && h("p.note", { style: "margin:0" }, body),
    actions.length ? h("div.wrap", ...actions) : null);
}

/**
 * A screen that could not be loaded: no connection, the server's own fault, or a session that
 * is not (or no longer) allowed to see it. The last is never "in ein paar Minuten noch einmal".
 */
export function failBlock(err, offlineText, ...actions) {
  if (err?.gone) return stateBlock(err.message, "", h("a.btn", { href: "/koppeln" }, "Neu koppeln"));
  if (err?.status === 401 || err?.status === 403) return stateBlock(err.message, "", ...actions);
  return err?.offline
    ? stateBlock("Keine Verbindung.", offlineText, ...actions)
    : stateBlock("Das hat gerade nicht geklappt.", "Versucht es in ein paar Minuten noch einmal.", ...actions);
}

export function loadingBlock(rows = 3) {
  return h("div.state", { "aria-busy": "true", "aria-label": "Lädt" },
    Array.from({ length: rows }, (_, i) =>
      h("div.skel", { style: `height:${i === 0 ? 96 : 56}px;width:100%` })));
}

/** Debounce for the search field: the API is local, but the DB is not small. */
export function debounce(fn, ms = 280) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}
