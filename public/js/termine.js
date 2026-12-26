/**
 * TERMINE — the only thing in this app with a deadline.
 *
 * A place is there next year and is ranked on how good it is. An event exists on one
 * afternoon and is ranked on how soon it is, which is why it has a tab of its own, sits in
 * front of every place in the stack, and ignores the day's filters: a filter is a preference
 * about which of six hundred permanent options to look at, and there is nothing to prefer
 * between when something exists and when it does not.
 *
 * Four weeks, grouped by day, today in accent. No further ahead: a calendar showing November
 * has stopped answering "was geht demnächst".
 */

import * as api from "./api.js";
import { creditLine, picture } from "./cards.js";
import {
  costOf, dayDiff, dayHeading, eventPlace, eventRunsUntil, eventTimes, payoffLabel, relDay,
  summaryLine,
} from "./format.js";
import { isMarked, refreshMarks, toggleMark, unseeNotifs } from "./state.js";
import { clear, h, keepFocus, loadingBlock, pageTitle, s, stateBlock, toast } from "./ui.js";
import { hostLink, hostPicker, learnHostKinds, openHostScreen } from "./veranstalter.js";

/** Four weeks. The number is the tab's promise and is written down once, here. */
export const CALENDAR_DAYS = 28;
const CALENDAR_LIMIT = 400;

/**
 * The window the calendar asks about, and the one the organiser counts are taken through.
 *
 * One object rather than two call sites with the same four numbers: the count printed beside
 * `Freilichtmuseum Beuren` has to be the number of rows that come back when it is tapped, and
 * the only way to keep that true is for both questions to be asked the same way. The server
 * makes the same argument on its side — see `listHosts` in `src/core/events.ts`.
 */
const CALENDAR_FILTER = {
  withinDays: CALENDAR_DAYS,
  limit: CALENDAR_LIMIT,
  maxDriveMinutes: 60,
  // The calendar is a record, not a recommendation, so it asks for the sold-out ones too and
  // badges them. The deck does not.
  includeFull: true,
};

/**
 * The picture for an event.
 *
 * It used to say "always the generated field", and for most of the corpus it still is: no
 * municipality licences a photograph of its Kinderflohmarkt. But komm.ONE portals publish an
 * image with about half the announcements, and where they do not, the venue usually has one —
 * so the server now hands back a whole list and this returns whichever of them is asked for.
 *
 * Seeded on a slug we mint so the same event looks the same on the row, on the card and on the
 * sheet: the generated field is derived from the name, and an event has no slug of its own.
 */
export const eventVisual = (ev, opts) =>
  picture({ ...ev, slug: `termin-${ev.id}`, name: ev.title }, opts);

/**
 * Which picture of a Termin is showing, kept out here so it survives a redraw.
 *
 * Keyed by event id and never cleared: it is a handful of small integers, and the alternative
 * is a sheet that snaps back to the first photograph every time the bell is pressed.
 */
const imageIndex = new Map();

/** `https://gomadingen.de/veranstaltungen/kinderkino/` -> `gomadingen.de`. */
export function sourceHost(ev) {
  try {
    return new URL(ev.url).hostname.replace(/^www\./, "");
  } catch {
    return ev.organizer || ev.municipality || "Gemeindekalender";
  }
}

// ── the bell ──────────────────────────────────────────────────────────────────────

const bellPath = "M6.2 9.6a5.8 5.8 0 0 1 11.6 0c0 3.9 1.1 5.2 1.8 5.9.4.4.1 1.1-.5 1.1H4.9c-.6 0-.9-.7-.5-1.1.7-.7 1.8-2 1.8-5.9Z";

export const bellIcon = (filled = false, size = 18) => s("svg", {
  width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  "stroke-width": 1.7, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
},
s("path", { d: bellPath, fill: filled ? "currentColor" : "none" }),
s("path", { d: "M10 19.4a2.1 2.1 0 0 0 4 0" }));

/**
 * "Vormerken", and what it actually promises.
 *
 * The reminder is real and it is generated on the server — 18:00 the evening before, from the
 * same table this bell writes to (src/push/schedule.ts). Whether it arrives as a push or only
 * as a message under the bell depends on whether this phone has granted permission, which is
 * a question for the Glocke and not for a row in a list, so the wording says when rather than
 * how.
 */
export const markNote = (ev) => {
  const d = dayDiff(ev.next_occurrence);
  if (d === 0) return "Vorgemerkt · läuft heute";
  if (d === 1) return "Vorgemerkt · Erinnerung heute um 18 Uhr";
  return "Vorgemerkt · Erinnerung am Vortag um 18 Uhr";
};

function markButton(ev, after) {
  const draw = (btn) => {
    const on = isMarked(ev.id);
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    btn.title = on ? "Vormerkung aufheben" : "Vormerken";
    clear(btn).append(bellIcon(on));
  };

  const btn = h("button.markbtn", {
    type: "button",
    "aria-label": "Vormerken",
    onclick: () => {
      const on = toggleMark(ev, (err) => {
        // The server refuses exactly one thing: a Termin that has already happened. Redraw
        // from the mirror it just put back, so the bell matches what is actually stored.
        draw(btn);
        after?.();
        toast(err?.status === 404
          ? `„${ev.title}“ ist vorbei — dafür lässt sich nichts mehr vormerken.`
          : `„${ev.title}“ konnte nicht vorgemerkt werden.`);
      });
      // A fresh mark is news again even if the bell was opened an hour ago.
      if (on) unseeNotifs();
      draw(btn);
      toast(on
        ? `„${ev.title}“ vorgemerkt · ${markNote(ev).replace("Vorgemerkt · ", "")}.`
        : `„${ev.title}“ ist nicht mehr vorgemerkt.`);
      after?.();
    },
  });
  draw(btn);
  return btn;
}

// ── one row ───────────────────────────────────────────────────────────────────────

const OPEN_NOTE = "Für alle: Die Quelle nennt kein Publikum, aber so eine Veranstaltung ist offen für Familien.";

export const eventTags = (ev) => (ev.payoff?.length
  ? ev.payoff.slice(0, 2).map((k) => h(`span.tag.tag--${k}`, payoffLabel(k)))
  : []);

/**
 * A row in the calendar and on the start page.
 *
 * The time column leads because it is the whole difference between an event and a place, and
 * the bell is a 44px target on the right where a thumb already is.
 *
 * The title is a link stretched over the whole row (app.css), so a tap anywhere opens the
 * Termin, and so do the keyboard and a screen reader.
 */
export function eventRow(ev, { onMark, accent = false, variant = "calendar" } = {}) {
  const { from, to } = eventTimes(ev);
  const marked = isMarked(ev.id);
  const c = costOf(ev);
  const runs = eventRunsUntil(ev);
  const sum = summaryLine(ev);

  // What the source said about signing up, as three words. `ohne Anmeldung` is a real answer
  // and gets said out loud; silence is not, and gets left off rather than turned into one.
  const signupWord = ev.full ? null
    : ev.signup ? (/nicht erforderlich|ohne/i.test(ev.signup) ? "ohne Anmeldung" : "Anmeldung")
      : null;
  const meta = [eventPlace(ev), signupWord].filter(Boolean).join(" · ");

  const chips = [
    // A full event stays in the calendar and says so. It is still information — the thing
    // exists, and next time the household books earlier — but it never reaches the deck,
    // because a recommendation nobody can act on is worse than no recommendation.
    ev.full ? h("span.tag.tag--voll", { title: ev.signup || "Die Quelle sagt: ausgebucht." }, "ausgebucht") : null,
    // Nobody named an audience; the kind of event (a Weihnachtsmarkt) is for everyone. Said
    // apart from the rows whose source names children, so the two are never read as one claim.
    ev.family === "open" ? h("span.tag.tag--alle", { title: OPEN_NOTE }, "Für alle") : null,
    ...eventTags(ev),
  ].filter(Boolean);

  return h(`div.evrow${accent ? ".today" : ""}`, null,
    h("div.when",
      // A clock and a word are not the same width. `ganztags` gets the smaller mono so the
      // time column stays one column instead of shoving the title across.
      h(from ? "b" : "b.allday", from || "ganztags"),
      to ? h("span.till", "bis") : null,
      to ? h("span.end", to) : (runs && from ? h("span.end", "mehrtägig") : null)),
    h("div.what",
      h("h3", h("a", { href: `#/termin/${ev.id}` }, ev.title)),
      // The start page has room for a sentence and is answering "what is on"; the calendar is
      // a timetable and answers "when", so it keeps the rows scannable and leaves the prose
      // to the sheet. Same component, two jobs.
      variant === "start" && sum.real ? h("p", sum.text) : null,
      h("div.evmeta", meta),
      runs && !from ? h("div.evmeta", runs) : null,
      chips.length ? h("div.wrap", ...chips) : null,
      // Cost is a decision the calendar helps with and the start page does not: by the time
      // something is on today, the question is whether to go, not what it costs to compare.
      variant === "calendar"
        ? h("div.wrap",
          h(`span.coin${c.tier === 0 ? ".free" : c.tier === null ? ".open" : ""}`, { title: c.title }, c.label))
        : null,
      marked ? h("div.marknote", markNote(ev)) : null),
    markButton(ev, onMark));
}

// ── the calendar ──────────────────────────────────────────────────────────────────

export async function renderTermine(view, ctx) {
  clear(view).append(loadingBlock(3));

  // `#/termine?host=museum:3984`. A route rather than screen state, so the back button leaves
  // the filter behind, the tab button clears it, and a Termin's own sheet can link straight
  // into it.
  const hostId = ctx.host || null;

  let events;
  let hosts = { items: [], total: 0, events: 0 };
  try {
    // The bells are drawn from a local mirror; refreshing it first is what makes a Termin the
    // other phone marked show up here already belled. The organiser list may fail alone: it
    // decides one control at the top and must not be able to take the calendar down with it.
    const [list, hostList] = await Promise.all([
      api.listEvents({ ...CALENDAR_FILTER, hostId }),
      api.listHosts(CALENDAR_FILTER).catch(() => hosts),
      refreshMarks(),
    ]);
    events = list;
    hosts = hostList;
    learnHostKinds(hosts.kinds);
  } catch (err) {
    clear(view).append(stateBlock(
      err.offline ? "Kein Netz." : "Der Server antwortet nicht.",
      err.offline
        ? "Termine kommen frisch vom Server — sie laufen ab, deshalb liegt hier keine Kopie."
        : err.message,
      h("button.btn", { type: "button", onclick: () => renderTermine(view, ctx) }, "Nochmal")));
    return;
  }

  // Looked up in the full list rather than read off the first row, because an organiser with
  // nothing on this month has no rows to read it off and still has to be nameable — that is
  // the state the filter's own empty message is about.
  const host = hostId ? (hosts.items.find((x) => x.id === hostId) ?? null) : null;

  const draw = () => {
    const pad = h("div.pad");

    pad.append(h("p.note", { style: "margin:0" },
      "Termine gibt es nur an ihrem Tag. Sie stehen deshalb im Stapel ganz oben und halten sich "
      + "nicht an Umkreis, Lust oder „nur Neues“."));

    // Between the opening paragraph and the first day, which is where the family is already
    // looking when the answer to "was geht" turns out to be "who else does things".
    if (hosts.total > 0) {
      pad.append(h("div.hostbar",
        hostPicker({
          host,
          total: hosts.total,
          onOpen: () => openHostScreen(ctx, { filter: CALENDAR_FILTER, current: hostId }),
        }),
        hostId
          ? h("button.chip.sm.on", {
            type: "button",
            onclick: () => ctx.navigate("#/termine"),
          }, `Nur ${host ? host.name : "dieser Veranstalter"} ✕`)
          : null));
    }

    if (!events.length) {
      pad.append(hostId
        ? stateBlock(
          "In den nächsten vier Wochen steht dazu nichts an.",
          "Anderen Veranstalter suchen oder den Filter aufheben. Dass hier nichts steht heißt "
          + "nicht, dass nichts stattfindet — nur, dass nichts veröffentlicht wurde.",
          h("button.btn", { type: "button", onclick: () => ctx.navigate("#/termine") }, "Filter aufheben"))
        : stateBlock(
          "In den nächsten vier Wochen ist nichts eingetragen.",
          "Das heißt nicht, dass nichts stattfindet — es heißt, dass keine Gemeinde und kein Verein "
          + "im Umkreis etwas veröffentlicht hat, das sich maschinell lesen lässt."));
      clear(view).append(pad);
      return;
    }

    for (const group of groupByDay(events)) {
      pad.append(h(`section.daygroup${group.diff === 0 ? ".today" : ""}`,
        h("div.dayhead",
          h("span.display", group.label),
          h("span.mono", group.rel)),
        ...group.rows.map((ev) => eventRow(ev, {
          accent: group.diff === 0,
          variant: "calendar",
          onMark: () => keepFocus(view, draw),
        }))));
    }

    pad.append(h("p.kicker", { style: "margin:2px 0 0;letter-spacing:.08em" },
      host
        ? `${host.name} · ${host.count_label} in vier Wochen`
        : `Quellen: Gemeindeblätter, Vereins- und Tourismuskalender · ${events.length} Termine in vier Wochen`));

    clear(view).append(pad);
  };

  draw();
}

/**
 * One group per day the family could actually go on.
 *
 * Keyed on `next_occurrence`, not on `starts_at`: 36 of the 37 recurring feeds in this corpus
 * are a run of consecutive days published as one row, and filing a Kirbe that started in
 * August under August would hide it from the only four weeks anybody is looking at.
 */
export function groupByDay(events) {
  const groups = new Map();
  for (const ev of events) {
    const key = ev.next_occurrence || String(ev.starts_at || "").slice(0, 10);
    if (!key) continue;
    let g = groups.get(key);
    if (!g) {
      const diff = dayDiff(key);
      g = { iso: key, diff, label: dayHeading(key), rel: relDay(diff) || "", rows: [] };
      groups.set(key, g);
    }
    g.rows.push(ev);
  }
  return [...groups.values()].sort((a, b) => a.iso.localeCompare(b.iso));
}

// ── the event's own sheet ─────────────────────────────────────────────────────────

/**
 * An event's detail, and what it deliberately does not have.
 *
 * No "Offene Fragen": those exist so the family can fill a gap in a permanent record from
 * what they saw on the ground, and there is no point recording that last Saturday's flea
 * market had toilets. No navigation button either — `lat`/`lon` are the MUNICIPALITY's
 * centroid, `coord_precision` says so on every row, and the venue is whatever text the town
 * wrote. Sending a family to a town centroid and calling it the venue is the wrong-place
 * failure this project keeps measuring.
 */
export async function renderEventDetail(view, id, ctx) {
  clear(view).append(loadingBlock(3));

  let ev;
  try {
    ev = await api.getEvent(id);
  } catch (err) {
    clear(view).append(stateBlock(
      err.status === 404 ? "Dieser Termin ist vorbei." : err.offline ? "Kein Netz." : "Ging schief.",
      err.status === 404
        ? "Termine verschwinden, sobald ihr Tag um ist — das ist der Unterschied zu einem Ort."
        : err.offline
          ? "Termine kommen frisch vom Server; im Zwischenspeicher liegen nur die Orte."
          : err.message,
      h("button.btn", { type: "button", onclick: () => ctx.back() }, "Zurück"),
      err.status === 404 ? null : h("button.btn", { type: "button", onclick: () => renderEventDetail(view, id, ctx) }, "Nochmal"),
      h("button.btn", { type: "button", onclick: () => ctx.navigate("#/termine") }, "Zum Kalender")));
    return;
  }

  if (view.isConnected) pageTitle(ev.title);
  api.recordInteraction("opened", [`e${ev.id}`]);
  drawEvent(view, ev, ctx);
}

/**
 * The sheet's picture, with the rest of them behind it.
 *
 * A Termin at the Freilichtmuseum Beuren reaches eight photographs — its own if the portal
 * published one, then the museum's. Showing the family the first and hiding the other seven is
 * the version of this screen they complained about. The dots and the tap match the Ort sheet
 * exactly, so the gesture is already learned.
 *
 * Written over the picture: the KI notice when the picture is one, and the credit line along
 * the bottom edge when it is a photograph. Both are re-read from `shot` on every redraw rather
 * than computed once, because a gallery can hold a real photograph and a generated field side
 * by side, and each photograph has its own author.
 */
function eventHero(ev, ctx) {
  const index = imageIndex.get(ev.id) || 0;
  const { layer, shot, count } = eventVisual(ev, { index });

  const credit = creditLine(shot);
  const el = h(`div.hero${credit ? ".has-credit" : ""}`,
    layer,
    h("button.back", { type: "button", "aria-label": "Zurück", onclick: () => ctx.back() }, "←"),
    shot.notice ? h("div.notice", shot.notice) : null,
    // The dots sit in the caption's flow, so a caption that grows (a long place line, a credit
    // that wraps) pushes them up instead of running under them.
    h("div.cap",
      count > 1
        ? h("div.dots",
          ...Array.from({ length: count }, (_, i) => h(`i${i === index % count ? ".on" : ""}`)),
          h("span", "tippen für nächstes Bild"))
        : null,
      h("div.meta", eventPlace(ev)),
      h("h1", ev.title),
      // Inside the caption, so a long author wraps and pushes the title up instead of being
      // cut to an ellipsis: the sheet is where the whole credit is readable.
      credit));

  if (count > 1) {
    el.style.cursor = "pointer";
    onTap(el, (e) => {
      if (e.target.closest("button, a")) return;
      imageIndex.set(ev.id, (index + 1) % count);
      el.replaceWith(eventHero(ev, ctx));
    });
  }
  return el;
}

/**
 * A tap, as opposed to a drag that happens to end in a click.
 *
 * The hero advances the gallery when it is tapped, and the page navigates back when it is
 * swiped. A browser fires `click` at the end of both, so without this the same thumb movement
 * would change the picture AND leave the page.
 */
function onTap(el, run) {
  let x = 0;
  let y = 0;
  let moved = false;
  el.addEventListener("pointerdown", (e) => { x = e.clientX; y = e.clientY; moved = false; });
  el.addEventListener("pointermove", (e) => {
    if (Math.abs(e.clientX - x) > 10 || Math.abs(e.clientY - y) > 10) moved = true;
  });
  el.addEventListener("click", (e) => { if (!moved) run(e); });
}


function drawEvent(view, ev, ctx) {
  const { from, to } = eventTimes(ev);
  const diff = dayDiff(ev.next_occurrence);
  const c = costOf(ev);
  const sum = summaryLine(ev);
  const clock = [from, to && `bis ${to}`].filter(Boolean).join(" ") || "ganztags";

  const facts = [
    ["Wann", [dayHeading(ev.next_occurrence), clock].filter(Boolean).join(" · ")],
    ["Preis", c.tier === null ? null : c.title],
    ["Anmeldung", ev.signup || null],
    // The sentence the suitability verdict was formed from. Shown so the family can disagree
    // with the judgement rather than having to trust it.
    ["Für wen", ev.audience || (ev.family === "open" ? OPEN_NOTE : null)],
    ["Ort laut Ankündigung", ev.venue_text || null],
    ["Gemeinde", ev.municipality || null],
    ["Fahrzeit", ev.drive_minutes === null || ev.drive_minutes === undefined ? null : `${ev.drive_minutes} Min`],
    ["Veranstalter", ev.organizer || null],
  ].filter(([, v]) => v);

  const body = h("div.body",
    h("div.panel.accent.evpanel",
      h("span.kicker", { style: "color:var(--accent)" },
        [relDay(diff), dayHeading(ev.next_occurrence)].filter(Boolean).join(" · ")),
      h("b", { style: "font-size:var(--fs-action)" }, clock),
      // Price and signup are the two fields the harvest is still being written for. Absent
      // is rendered as absent — a tour with no published price is unknown, not free.
      h("p.note", { style: "margin:0" }, c.tier === null ? c.title : `Preis: ${c.title}`),
      h("p.note", { style: "margin:0" },
        ev.signup || "Zur Anmeldung steht nichts in der Ankündigung. Vor der Fahrt beim Veranstalter fragen."),
      // Who put it on, and the way to everything else they put on. Inside this panel rather
      // than beside the facts below, because "the Freilichtmuseum does this sort of thing
      // often" is a reason to go rather than a detail about the announcement. Absent where
      // no registry names an organiser — see veranstalter.js.
      hostLink(ev, ctx)),

    // Reached by opening something the family already chose to look at, so the sheet exists
    // even when the deck would not show it — a dead link would be the ruder answer.
    ev.full
      ? h("div.warn.voll",
        h("span.kicker", "Ausgebucht"),
        h("p", ev.signup
          ? `Die Ankündigung sagt: „${ev.signup}“ Deshalb steht dieser Termin nicht im Stapel.`
          : "Die Quelle sagt, der Termin ist voll. Deshalb steht er nicht im Stapel."))
      : null,

    h(sum.real ? "p.lede" : "p.lede.absent", { style: "margin:0" }, sum.text),

    eventTags(ev).length ? h("div.wrap", ...eventTags(ev)) : null,

    // 44 of ~2 500 events resolve to a place. When one does, the sheet says which, because the
    // outing has the checked coordinate, the parking note and the visits — none of which an
    // event row has or should pretend to.
    ev.outing_slug
      ? h("button.linkrow", {
        type: "button",
        onclick: () => ctx.navigate(`#/ort/${encodeURIComponent(ev.outing_slug)}`),
      },
      h("div.nm",
        h("b", ev.outing_name || ev.venue_text || "Der Ort"),
        h("span", "Der Ort selbst — mit geprüfter Lage, Parken und früheren Besuchen")),
      h("span.mono.dim", "→"))
      : null,

    h("div.warn.season",
      h("span.kicker", "Nur an diesem Tag"),
      h("p", "Ein Termin ist kein Ort. Nächste Woche gibt es das nicht, und die Adresse unten ist "
        + "der Wortlaut der Ankündigung — keine geprüfte Koordinate.")),

    facts.length
      ? h("section.stack-v", { style: "gap:var(--sp-7)" },
        h("div.spread", h("span.kicker", "Was die Ankündigung sagt"), h("span.mono.dim", `${facts.length} Angaben`)),
        h("dl.factgrid", { style: "margin:0" }, ...facts.map(([label, value]) =>
          h("div", h("dt", label), h("dd", value)))))
      : null,

    h("section.stack-v", { style: "gap:var(--sp-7)" },
      h("span.kicker", "Beleg"),
      ev.url
        ? h("p.note", { style: "margin:0" },
          h("a", { href: ev.url, target: "_blank", rel: "noopener noreferrer" }, sourceHost(ev)),
          ev.licence ? ` · ${ev.licence}` : "",
          ev.attribution ? ` · ${ev.attribution}` : "")
        : h("p.note", { style: "margin:0" },
          "Die Quelle hat keinen Link veröffentlicht — nur den Eintrag selbst.")));

  const foot = h("div.foot.evfoot");
  const mark = h("button.btn", { type: "button" });
  // A full event can still be marked: the bell is "tell me about this", and next year's run of
  // the same workshop is exactly what the household wants to be reminded to book earlier.
  const drawMark = () => {
    const on = isMarked(ev.id);
    mark.classList.toggle("primary", on);
    clear(mark).append(bellIcon(on, 17), on ? "Vorgemerkt" : "Vormerken");
  };
  mark.addEventListener("click", () => {
    const on = toggleMark(ev, (err) => {
      drawMark();
      toast(err?.status === 404
        ? `„${ev.title}“ ist vorbei — dafür lässt sich nichts mehr vormerken.`
        : `„${ev.title}“ konnte nicht vorgemerkt werden.`);
    });
    if (on) unseeNotifs();
    drawMark();
    toast(on
      ? `„${ev.title}“ vorgemerkt · ${markNote(ev).replace("Vorgemerkt · ", "")}.`
      : `„${ev.title}“ ist nicht mehr vorgemerkt.`);
  });
  drawMark();
  foot.append(mark);

  foot.append(ev.url
    ? h("a.btn.primary", { href: ev.url, target: "_blank", rel: "noopener noreferrer" }, "Ankündigung lesen")
    : h("button.btn", { type: "button", disabled: true }, "Kein Link veröffentlicht"));

  clear(view).append(h("div.detail", eventHero(ev, ctx), body, foot));
  view.scrollTop = 0;
}
