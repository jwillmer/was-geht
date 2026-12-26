/**
 * BENACHRICHTIGUNGEN — the bell, and the four things it is allowed to say.
 *
 * Two rules shape the whole screen.
 *
 * ONLY TODAY. Nothing is kept overnight. A message that survived the day was not
 * information, it was clutter — and a bell carrying a badge of eleven things from last week
 * is a bell nobody opens. Dismissals reset with the day for the same reason.
 *
 * NOTHING IS INVENTED. Every message below is derived from something the database actually
 * states: a mark the family set, the events on today's date, the difference between two id
 * sets.
 *
 * WHAT THIS SCREEN IS, NOW THAT PUSH EXISTS. The reminders themselves are generated on the
 * server — 18:00 the evening before, from the same `event_bookmark` rows the bell writes to
 * (src/push/schedule.ts) — and delivered by the service worker in public/sw.js if this phone
 * has granted permission. So this list is not the delivery mechanism; it is the tray, the
 * same day's messages readable in the app whether or not the lock screen showed them. That
 * is why it still keeps only today: a message worth keeping overnight would have been an
 * event, and events have their own tab.
 */

import * as api from "./api.js";
import { dayDiff, dayHeading, eventOff, eventPlace, eventTimes, relDay } from "./format.js";
import { CALENDAR_DAYS, bellIcon, markNote } from "./termine.js";
import {
  dismissNotif, dismissedNotifs, markNotifsSeen, markedEvents, newEventsAmong, notifPrefs,
  notifsSeen, NOTIF_PREFS, setNotifPref,
} from "./state.js";
import { clear, fill, h, loadingBlock, openScreen, stateBlock, toast } from "./ui.js";

/**
 * Computed once per session.
 *
 * `newEventsAmong` consumes its baseline — asking twice would report the news once and then
 * report nothing — so the answer is held rather than recomputed on every repaint.
 */
let pending = null;
let cached = null;

/** Rejects when the events cannot be read: "Nichts Neues" would be a claim nobody checked. */
export function notifications({ force = false } = {}) {
  if (force) { cached = null; pending = null; }
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = build()
      .then((items) => { cached = items; return items; })
      .finally(() => { pending = null; });
  }
  return pending;
}

/** Drop the computed list — a mark changed, so the reminders did too. */
export const invalidateNotifs = () => { cached = null; };

async function build() {
  const [events, bells] = await Promise.all([
    api.listEvents({ withinDays: CALENDAR_DAYS, limit: 400, maxDriveMinutes: 60 }),
    api.listBookmarks().then((r) => r.items ?? [], () => []),
  ]);
  // The bells' own cards last: that answer still has a Termin that was cancelled, is sold out
  // or lies further away, which the calendar's leaves out.
  const byId = new Map([...events, ...bells].map((e) => [String(e.id), e]));
  const fresh = newEventsAmong(events);
  const items = [];

  if (notifPrefs.vorgemerkt) {
    for (const mark of markedEvents()) {
      const ev = byId.get(String(mark.id));
      if (!ev) continue;
      const d = dayDiff(ev.next_occurrence);
      // The day before and the day itself. Anything further out is a diary entry, not a
      // reminder, and it already sits in the calendar.
      if (d === null || d < 0 || d > 1) continue;
      const off = eventOff(ev);
      const { from, to } = eventTimes(ev);
      const clock = [from, to && `bis ${to}`].filter(Boolean).join(" ") || "ganztags";
      items.push({
        key: `mark-${ev.id}`,
        kicker: d === 0 ? "vorgemerkt · heute" : "vorgemerkt · morgen",
        title: off ? `${ev.title}: ${off.title}` : `${ev.title}: ${d === 0 ? "heute" : "morgen"}, ${clock}`,
        body: off ? off.text : [ev.signup, eventPlace(ev)].filter(Boolean).join(" · "),
        open: `#/termin/${ev.id}`,
      });
    }
  }

  if (notifPrefs.tagesueberblick) {
    const today = events.filter((e) => dayDiff(e.next_occurrence) === 0);
    if (today.length) {
      items.push({
        key: "digest",
        kicker: "heute in der Nähe",
        title: today.length === 1 ? "Ein Termin heute" : `${today.length} Termine heute`,
        body: today.slice(0, 4).map((e) => e.title).join(" · ")
          + (today.length > 4 ? ` · und ${today.length - 4} weitere` : ""),
        open: "#/termine",
      });
    }
  }

  if (notifPrefs.neu && fresh.length) {
    const first = fresh[0];
    items.push({
      key: `neu-${fresh.map((e) => e.id).join("-").slice(0, 60)}`,
      kicker: "neu im Kalender",
      title: fresh.length === 1
        ? `Neu im Kalender: ${first.title}`
        : `${fresh.length} neue Termine im Kalender`,
      body: fresh.length === 1
        ? [eventPlace(first), dayHeading(first.next_occurrence)].filter(Boolean).join(" · ")
        : fresh.slice(0, 3).map((e) => e.title).join(" · "),
      open: fresh.length === 1 ? `#/termin/${first.id}` : "#/termine",
    });
  }

  return items;
}

/** How many the badge shows: everything live, until the bell has been opened today. */
export async function unreadCount() {
  if (notifsSeen()) return 0;
  const items = await notifications();
  const gone = new Set(dismissedNotifs());
  return items.filter((n) => !gone.has(n.key)).length;
}

// ── the screen ────────────────────────────────────────────────────────────────────

export function openNotifs(ctx, { onClose } = {}) {
  const list = h("div.stack-v", { style: "gap:var(--sp-7)" }, loadingBlock(2));
  markNotifsSeen();

  const draw = (items) => {
    const gone = new Set(dismissedNotifs());
    const live = items.filter((n) => !gone.has(n.key));

    fill(list,
      live.length
        ? h("button.btn.quiet", {
          type: "button",
          style: "align-self:flex-end;text-decoration:underline",
          onclick: () => { dismissNotif(...items.map((n) => n.key)); draw(items); toast("Alle Meldungen entfernt."); },
        }, "Alle entfernen")
        : null,

      ...live.map((n) => notifCard(n, ctx, () => draw(items))),

      live.length
        ? null
        : h("div.panel.dashed", { style: "border-radius:14px" },
          h("p.note", { style: "margin:0" },
            "Nichts Neues. Merkt euch einen Termin vor, dann steht er ab dem Vortag hier.")),

      h("p.kicker", { style: "margin:0;letter-spacing:.08em" },
        "Hier steht nur, was heute wichtig ist."));
  };

  const show = (opts) => notifications(opts).then(draw, () => fill(list, stateBlock(
    "Konnte gerade nicht geladen werden.", null,
    h("button.btn", { type: "button", onclick: () => { fill(list, loadingBlock(2)); show(); } }, "Nochmal"))));
  show();

  openScreen("Benachrichtigungen", () => [
    list,
    h("section.stack-v", { style: "gap:var(--sp-7);border-top:1px solid var(--line);padding-top:16px" },
      h("span.kicker", "Wovon wollt ihr wissen?"),
      ...NOTIF_PREFS.map(([key, name, note]) => prefRow(key, name, note, () => {
        show({ force: true });
      })),
      h("p.note", { style: "margin:0;color:var(--ink3)" },
        "Keine Werbung, kein „ihr wart lange nicht draußen“. Nur Dinge mit Datum. Alles davon "
        + "steht hier unter der Glocke; auf den Sperrbildschirm kommt es nur, wenn ihr diesem "
        + "Telefon Benachrichtigungen erlaubt habt.")),
  ], { onClose });
}

/**
 * One message, swipeable away.
 *
 * Swiping and the ✕ do the same thing, because a thumb finds the gesture and a finger finds
 * the button, and this screen is read one-handed like everything else.
 */
function notifCard(n, ctx, after) {
  const card = h("div.notif", { role: "group" });

  const remove = () => {
    dismissNotif(n.key);
    after();
    toast("Meldung entfernt.");
  };

  card.append(
    h("span.dot"),
    h("div.txt",
      h("span.kicker", n.kicker),
      h("b", n.open ? h("a", { href: n.open, draggable: "false" }, n.title) : n.title),
      n.body ? h("span", n.body) : null),
    h("button.x", {
      type: "button", "aria-label": "Entfernen",
      onclick: (e) => { e.stopPropagation(); remove(); },
    }, "✕"));

  if (n.open) {
    card.addEventListener("click", (e) => {
      // `detail` is 0 for a click made with the keyboard, which cannot be the end of a drag.
      if (card.dataset.dragged === "1" && e.detail > 0) { e.preventDefault(); return; }
      // The title is a link and opens itself. While a pointer is captured the browser gives the
      // click to the card instead, wherever the finger was.
      if (!e.target.closest("a")) ctx.navigate(n.open);
    });
  }

  bindDismissSwipe(card, remove);
  return card;
}

function bindDismissSwipe(card, remove) {
  let x0 = null;
  let dx = 0;

  const paint = () => {
    card.style.transition = "none";
    card.style.transform = `translateX(${dx}px)`;
    card.style.opacity = String(Math.max(0, 1 - Math.abs(dx) / 220));
  };
  const settle = () => {
    dx = 0;
    card.style.transition = "transform 200ms cubic-bezier(.3,.7,.3,1), opacity 200ms ease";
    card.style.transform = "";
    card.style.opacity = "1";
  };

  card.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    x0 = e.clientX;
    dx = 0;
    card.dataset.dragged = "0";
    card.setPointerCapture?.(e.pointerId);
  });
  card.addEventListener("pointermove", (e) => {
    if (x0 === null) return;
    dx = e.clientX - x0;
    if (Math.abs(dx) > 6) card.dataset.dragged = "1";
    paint();
  });
  const end = () => {
    if (x0 === null) return;
    x0 = null;
    if (Math.abs(dx) > 90) {
      card.style.transition = "transform 190ms ease, opacity 190ms ease";
      card.style.transform = `translateX(${dx < 0 ? -460 : 460}px)`;
      card.style.opacity = "0";
      setTimeout(remove, 180);
      return;
    }
    settle();
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
}

const IOS_HINT = "Auf dem iPhone klappt das erst, wenn die App auf dem Home-Bildschirm liegt: "
  + "Teilen antippen, dann „Zum Home-Bildschirm“.";

/** An iPhone or iPad in the browser: Apple gives push only to an app on the home screen. */
const iosWithoutApp = () =>
  /iPhone|iPad/.test(navigator.userAgent) && !window.matchMedia("(display-mode: standalone)").matches;

/** Why the switch went back, for somebody who has never heard of push; push-client.js's words are not. */
export function pushMessage(err, ios = false) {
  const why = err?.message ?? "";
  if (ios) return IOS_HINT;
  if (/Dieser Browser/.test(why)) return "Dieser Browser kann keine Erinnerungen anzeigen.";
  if (/https/.test(why)) return "Erinnerungen gehen nur über die sichere Adresse, die mit https beginnt.";
  if (/nicht erlaubt/.test(why)) return "Dieses Telefon erlaubt der App keine Mitteilungen. Das ändert ihr in seinen Einstellungen.";
  if (/Push-Schlüssel/.test(why)) return "Erinnerungen sind hier noch nicht eingerichtet.";
  return "Das hat gerade nicht geklappt. Versucht es in ein paar Minuten noch einmal.";
}

function prefRow(key, name, note, after) {
  const row = h("button.prefrow", { type: "button" });
  const draw = () => {
    const on = Boolean(notifPrefs[key]);
    row.setAttribute("aria-pressed", on ? "true" : "false");
    clear(row).append(
      h("span.nm", h("b", name), h("span", note)),
      h("span.track", h("i")));
  };
  row.addEventListener("click", () => {
    const want = !notifPrefs[key];
    // Drawn immediately off the local value, so the switch answers the thumb rather than the
    // network. The server half is then allowed to take it back: on the first switch this is
    // what asks for permission and registers the phone, and if that is refused the switch
    // must not sit there claiming to be on.
    setNotifPref(key, want).catch((err) => {
      setNotifPref(key, !want).catch(() => {});
      draw();
      toast(pushMessage(err, iosWithoutApp()));
    });
    draw();
    after?.();
  });
  draw();
  return row;
}

/** The header's bell, with the count of what is live and unseen. */
export function bellButton(onOpen) {
  const btn = h("button.iconbtn.bell", {
    type: "button", title: "Benachrichtigungen", "aria-label": "Benachrichtigungen", onclick: onOpen,
  }, bellIcon(false, 20));

  unreadCount().then((n) => {
    if (!n || !btn.isConnected) return;
    btn.append(h("span.badge-count", String(n)));
    btn.setAttribute("aria-label", `Benachrichtigungen · ${n} neu`);
  }).catch(() => {
    // A bell without a count is still a bell. Nothing on screen depends on the number.
  });

  return btn;
}

/** Re-exported so the start page can label a marked event the same way the calendar does. */
export { markNote, relDay };
