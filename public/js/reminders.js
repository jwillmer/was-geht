/**
 * What this phone does about a vorgemerkter Termin, and the words for it.
 *
 * ONE RULE: "erinnern" is promised only where this phone will ring. The mark belongs to the
 * household, the reminder only to phones that said yes, so every sentence here is about THIS
 * phone and is read off what the server has recorded for it. The calendar file is the reminder
 * that works for everybody else: no account, no permission, nothing to install.
 *
 * The question is put once, at the first bell on a phone that could ring, and the browser's own
 * permission prompt comes only after a "Ja, erinnern". Anybody who lets the question pass keeps
 * the switch under the bell. Only a failure that was nobody's no lets it be put again.
 */

import { guestSession } from "./api.js";
import { eventOff, reminderPhrase, reminderWhen } from "./format.js";
import { isDevice, isMarked } from "./state.js";
import { h, toast } from "./ui.js";

/** The switches under the bell, keyed exactly as `KINDS` in src/push/subscriptions.ts. */
export const KINDS = [
  ["vorgemerkt", "Vorgemerkte Termine", "Am Vortag um 18 Uhr."],
  ["tagesueberblick", "Was heute läuft", "Morgens um 8 Uhr, nur wenn in der Nähe etwas ist."],
  ["neu", "Neue Termine in der Nähe", "Sobald ein Verein oder eine Gemeinde etwas einträgt."],
];

const NOTHING_ON = { vorgemerkt: false, tagesueberblick: false, neu: false };

/**
 * What the server and the browser say about this phone:
 *
 *   on       registered; `toggles` says for what     ask      could ring, nobody has said yes yet
 *   blocked  the phone refuses the app messages      http     opened over the address without https
 *   ios      Safari: needs the app on the home       browser  no push here at all
 *            screen first
 *   off      this server sends nothing               unknown  not answered yet
 */
let phone = { way: "unknown", toggles: NOTHING_ON };
let checking = null;
/** Counts the taps on switches: an answer asked for before one must not undo it. */
let switched = 0;

/** Two are known without asking: a guest has no account, a paired tablet is nobody's phone. */
export const reminderWay = () => (isDevice() ? "device" : guestSession() ? "guest" : phone.way);

/** Whether this phone rings for one kind of message. */
const ringsFor = (kind) => reminderWay() === "on" && phone.toggles[kind];

/** Where a switch stands. Also on while the browser is still asking for permission. */
export const kindOn = (kind) => phone.toggles[kind];

/** iPadOS calls itself a Mac. */
const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const isInstalled = () => navigator.standalone === true
  || globalThis.matchMedia?.("(display-mode: standalone)").matches === true;

async function look() {
  const none = (way) => ({ way, toggles: NOTHING_ON });
  const push = globalThis.wgPush;
  if (!push?.state) return none("off");
  const s = await push.state();
  if (!s.enabled) return none("off");
  if (!s.supported) return none(!s.secureOrigin ? "http" : isApple() && !isInstalled() ? "ios" : "browser");
  if (s.permission === "denied") return none("blocked");
  return s.subscribed && s.permission === "granted"
    ? { way: "on", toggles: { ...NOTHING_ON, ...s.toggles } }
    : none("ask");
}

/** How long a sentence may wait to hear about this phone; after that it promises nothing. */
const PATIENCE = 2000;

/**
 * Finds out, once per page load or again with `force`. Never rejects, and takes `PATIENCE` at the
 * most unless `patient`: without an answer the phone stays what it was last known to be.
 */
export function checkPhone({ force = false, patient = false } = {}) {
  if (["guest", "device"].includes(reminderWay())) return Promise.resolve();
  if (!force && phone.way !== "unknown") return Promise.resolve();
  if (!checking) {
    const turn = switched;
    checking = look().then((found) => { if (turn === switched) phone = found; }, () => {}).finally(() => { checking = null; });
  }
  if (patient) return checking;
  let timer;
  return Promise.race([checking, new Promise((done) => { timer = setTimeout(done, PATIENCE); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Turns one kind on or off for this phone. The first one on registers the phone, for that kind
 * and no other, and is what makes the browser ask; so it has to run in a tap. Rejects when it
 * did not take, and the switch is back where it was. The last one off takes the phone's address
 * off the server again, as the privacy page says.
 */
export async function switchKind(kind, on) {
  const before = phone.toggles[kind];
  phone = { ...phone, toggles: { ...phone.toggles, [kind]: on } };
  switched += 1;
  // Whoever used a switch knows it, and needs no question any more.
  setAsked();
  try {
    if (Object.values(phone.toggles).some(Boolean)) {
      const saved = await globalThis.wgPush.setToggles({ ...phone.toggles }, { register: on });
      if (saved) phone = { ...phone, way: "on" };
    } else {
      await globalThis.wgPush.unsubscribe();
      if (phone.way === "on") phone = { ...phone, way: "ask" };
    }
  } catch (err) {
    if (on && !refused(err)) forgetAsked();
    phone = globalThis.Notification?.permission === "denied"
      ? { way: "blocked", toggles: NOTHING_ON }
      : { ...phone, toggles: { ...phone.toggles, [kind]: before } };
    throw err;
  }
}

const NO_PUSH = "Dieser Browser kann keine Erinnerungen anzeigen. Nutzt den Kalender.";
const ONLY_HTTPS = "Erinnerungen gehen nur über die sichere Adresse, die mit https beginnt.";
const BLOCKED = "Dieses Telefon erlaubt der App keine Mitteilungen. Das ändert ihr in seinen Einstellungen.";

const refused = (err) => /nicht erlaubt/.test(err?.message ?? "");

/** Why a switch went back, for somebody who has never heard of push; push-client.js's words are not. */
export function pushMessage(err) {
  const why = err?.message ?? "";
  if (/Dieser Browser/.test(why)) return NO_PUSH;
  if (/https/.test(why)) return ONLY_HTTPS;
  if (refused(err)) return BLOCKED;
  if (/Push-Schlüssel/.test(why)) return "Erinnerungen sind hier noch nicht eingerichtet.";
  return "Das hat gerade nicht geklappt. Versucht es in ein paar Minuten noch einmal.";
}

// ── the calendar file ─────────────────────────────────────────────────────────────

/** What the server has a file for (`publicEvent`, src/core/public.ts); for the rest it answers 404. */
const hasCalendarFile = (ev) => !eventOff(ev) && !ev.full && (ev.drive_minutes ?? 0) <= 60;

/**
 * The link to a Termin's calendar file, null where there is none. An app on the iPhone's home screen has no back button, so
 * there the file must not take the app's own window.
 */
export const calendarLink = (ev, cls = "btn") => (!hasCalendarFile(ev) ? null : h(`a.${cls}`, {
  href: `/termine/${ev.id}.ics`,
  ...(isApple() && isInstalled() ? { target: "_blank", rel: "noopener" } : {}),
  onclick: (e) => {
    if (navigator.onLine) return;
    e.preventDefault();
    toast("Für den Kalendereintrag braucht ihr Internet.");
  },
}, "In den Kalender"));

const toCalendar = (ev) => ({ label: "In den Kalender", run: () => calendarLink(ev).click() });

// ── after a tap on a bell ─────────────────────────────────────────────────────────

const ASKED_KEY = "wg.remind.asked.v1";
let askedNow = false;

const wasAsked = () => {
  if (askedNow) return true;
  try { return localStorage.getItem(ASKED_KEY) !== null; } catch { return false; }
};
const setAsked = () => {
  askedNow = true;
  try { localStorage.setItem(ASKED_KEY, "1"); } catch { /* asked again on the next page load, then */ }
};

/** It was a technical failure, not a no: the next bell asks once more. */
const forgetAsked = () => {
  askedNow = false;
  try { localStorage.removeItem(ASKED_KEY); } catch { /* nothing was stored either */ }
};

/** The line under a marked Termin. */
export const markNote = (ev) => ["Vorgemerkt", eventOff(ev) ? null : reminderPhrase(ev, ringsFor("vorgemerkt"))]
  .filter(Boolean).join(" · ");

/** The small line on the "Vormerken" button in the stack. */
export const markHint = (ev) => reminderPhrase(ev, ringsFor("vorgemerkt")) ?? "steht dann unter Listen";

/** What a fresh mark says, and what it offers: `ask`, `calendar` or nothing. */
export function markedLine(ev, now = new Date()) {
  const plain = "Vorgemerkt. Steht unter Listen.";
  if (eventOff(ev) || reminderWay() === "device") return { text: plain, offer: null };
  const when = reminderWhen(ev, now);
  if (when && ringsFor("vorgemerkt")) return { text: `Vorgemerkt. Wir erinnern euch ${when}.`, offer: null };
  if (when && reminderWay() === "ask" && !wasAsked()) {
    return { text: `Vorgemerkt. Sollen wir euch ${when} auf diesem Telefon erinnern?`, offer: "ask" };
  }
  return { text: plain, offer: hasCalendarFile(ev) ? "calendar" : null };
}

/** The toast after a tap on a bell. `after` redraws what a "Ja, erinnern" changes on the page. */
export async function sayMarked(ev, on, after) {
  if (!on) { toast(`„${ev.title}“ ist nicht mehr vorgemerkt.`); return; }
  await checkPhone();
  // Taken off again, or refused by the server, while we were finding out.
  if (!isMarked(ev.id)) return;
  const { text, offer } = markedLine(ev);
  if (offer === "ask") {
    setAsked();
    toast(text, { label: "Ja, erinnern", run: () => remindHere(after, ev) }, 15_000);
  } else {
    toast(text, offer === "calendar" ? toCalendar(ev) : null, 8000);
  }
}

/** "Ja, erinnern". Without a Termin (from Listen) the words are about all of them. */
async function remindHere(after, ev = null) {
  try {
    await switchKind("vorgemerkt", true);
    toast(`Gut. Wir erinnern euch ${(ev && reminderWhen(ev)) ?? "am Vortag um 18 Uhr"}.`);
  } catch (err) {
    if (!refused(err)) {
      toast(`Erinnern klappt auf diesem Telefon gerade nicht. ${ev ? "Der Termin ist vorgemerkt." : "Nutzt den Kalender."}`,
        ev && hasCalendarFile(ev) ? toCalendar(ev) : null, 8000);
    } else if (ev) toast("Ohne Erlaubnis können wir nicht erinnern. Der Termin steht unter Listen.", hasCalendarFile(ev) ? toCalendar(ev) : null, 8000);
    else toast("Ohne Erlaubnis können wir nicht erinnern. Nutzt den Kalender.");
  }
  after?.();
}

// ── the quiet line, under the bell and in Listen ──────────────────────────────────

/** Why this phone cannot ring, as far as somebody can act on it; null when it can. */
export function phoneLine() {
  switch (reminderWay()) {
    case "browser": return [NO_PUSH];
    case "http": return [ONLY_HTTPS];
    case "blocked": return [BLOCKED];
    case "ios": return ["Auf dem iPhone kann die App erst erinnern, wenn sie auf dem Home-Bildschirm liegt. ",
      h("button.linkbtn", {
        type: "button",
        onclick: (e) => e.currentTarget.replaceWith(
          "Tippt in Safari auf „Teilen“ und dann auf „Zum Home-Bildschirm“. "
          + "Öffnet die App von dort und meldet euch einmal an."),
      }, "So geht's")];
    default: return null;
  }
}

/** Above the marked Termine: whether this phone says anything about them. */
export function reminderLine(redraw) {
  const way = reminderWay();
  if (way === "guest") return ["Erinnern kann die App nur mit Konto. Bis dahin hilft der Kalender."];
  if (way === "on" && kindOn("vorgemerkt")) return ["Dieses Telefon erinnert euch am Vortag um 18 Uhr."];
  if (way === "ask" && !wasAsked()) {
    return ["Sollen wir euch am Vortag um 18 Uhr auf diesem Telefon erinnern? ",
      h("button.linkbtn", { type: "button", onclick: () => remindHere(redraw) }, "Ja, erinnern")];
  }
  if (way === "ask" || way === "on") {
    return ["Dieses Telefon erinnert euch nicht. Einschalten könnt ihr das auf „Termine“ unter der Glocke."];
  }
  return phoneLine();
}
