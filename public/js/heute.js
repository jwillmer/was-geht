/**
 * HEUTE — the Saturday-morning surface, in three steps.
 *
 * It opens on "Was ist heute los?": the light left in the day, and the things that exist
 * only today. That is the one question a permanent corpus of six hundred places cannot
 * answer, so it goes first and the six hundred wait behind a button.
 *
 * From there, either "Ausflug suchen" — say what the day looks like, then the stack — or
 * "Wie letztes Mal", straight into the stack on yesterday's settings. The stack is one place
 * at a time, screen-filling, so two adults and three children are looking at the same thing
 * and can say no to it in three seconds. Rejecting fast matters as much as choosing.
 */

import * as api from "./api.js";
import { coin, creditLine, evidenceLine, picture, tagChips } from "./cards.js";
import { decide, deck, ensureDeck, fetchStack, invalidateDeck, isEvent, loadMore } from "./deck.js";
import {
  BUDGETS, budgetLabel, dayDiff, dayHeading, driveMinutes, eventTimes,
  HOME, household, navTarget, placeLine, relDay, summaryLine, WISHES, youngestAge,
} from "./format.js";
import { invalidateNotifs } from "./notifs.js";
import {
  cache, isMarked, people, resetSetup, setFavourite, setSetup, setup, snoozePlace, toggleMark, unseeNotifs,
} from "./state.js";
import { solarEvents } from "./sun.js";
import { eventRow, markHint, markToast } from "./termine.js";
import { clear, fill, h, keepFocus, loadingBlock, section, stateBlock, toast } from "./ui.js";

const HOURS = ["Zwei Stunden", "Halber Tag", "Ganzer Tag"];
const RINGS = [10, 20, 40, 60];
const NOVELTY = [["neu", "Nur Neues"], ["beides", "Beides"], ["bekannt", "Nur Bekanntes"]];
const NOVELTY_LABEL = { neu: "nur Neues", beides: "neu & bekannt", bekannt: "nur Bekanntes" };

export const setupSummary = () => [
  setup.hours,
  `≤ ${setup.ring} Min`,
  setup.budget === "egal" ? null : budgetLabel(setup.budget).toLowerCase(),
  NOVELTY_LABEL[setup.novelty],
  setup.wishes.length ? setup.wishes.map((id) => WISHES.find((w) => w.id === id)?.label).filter(Boolean).join(" · ") : "alles",
  setup.cool ? "kühle Orte" : null,
].filter(Boolean).join(" · ");

/** Who is coming, and what that means for the walk. */
export function group() {
  const members = household().filter((p) => setup.present.includes(p.id));
  return { people: members, youngest: youngestAge(members) };
}

// ── Was ist heute los? ────────────────────────────────────────────────────────────

/**
 * The start page.
 *
 * Everything above the fold is dated: how much light is left, and what is on today. Both are
 * true only for the next few hours, which is the one thing the six-hundred-place corpus
 * behind the button cannot tell anybody.
 */
export async function renderStart(view, ctx) {
  clear(view).append(loadingBlock(2));

  // No events is a normal Tuesday, and a calendar that cannot be read is not the same thing:
  // the page draws either way, and says which of the two it is.
  //
  // The start page is the UNFILTERED view and shows every Termin that is on today, however
  // much it costs and whatever the family last asked the deck for. Only the distance narrows it,
  // to the same hour the Termine tab uses: two screens that disagree about what is on today
  // would make one of them wrong.
  //
  // `limit` has to be big enough that today's set cannot be cut off by the fortnight sharing
  // the same call — the rows come back sorted by start, so a small limit truncates the FUTURE
  // first, but only until a fortnight holds more than the limit.
  let events = [];
  let failed = false;
  try {
    events = await api.listEvents({ maxDriveMinutes: 60, withinDays: 14, limit: 400 });
  } catch {
    failed = true;
  }
  const today = events.filter((e) => dayDiff(e.next_occurrence) === 0);
  const next = events.find((e) => (dayDiff(e.next_occurrence) ?? -1) > 0);

  const draw = () => {
    // `start`, `start-today` and `start-go` are the handles the wide layout uses to set today
    // beside the two ways into an outing (see app.css, "a wall tablet").
    clear(view).append(h("div.pad.start",
      daylightPanel(),

      h("section.stack-v.start-today", { style: "gap:var(--sp-8)" },
        h("div.spread",
          h("span.kicker", { style: "color:var(--accent)" }, "Heute und nur heute"),
          h("button.btn.quiet", { type: "button", onclick: () => ctx.navigate("#/termine") }, "Kalender →")),

        ...(today.length
          ? today.map((ev) => eventRow(ev, {
            variant: "start",
            accent: true,
            onMark: () => keepFocus(view, draw),
          }))
          : [h("div.panel.dashed", { style: "border-radius:14px" },
            h("p.note", { style: "margin:0" },
              failed
                ? "Die Termine konnten gerade nicht geladen werden."
                : next
                  ? `Heute haben wir keinen Termin gefunden. Der nächste: ${next.title} · ${dayHeading(next.next_occurrence)}${eventTimes(next).from ? `, ${eventTimes(next).from}` : ""}.`
                  : "Für die nächsten zwei Wochen haben wir hier keinen Termin gefunden. Es kann trotzdem etwas geben."),
            failed
              ? h("button.btn", { type: "button", style: "margin-top:12px", onclick: () => renderStart(view, ctx) }, "Nochmal")
              : null)])),

      h("section.stack-v.start-go",
        h("p.note", { style: "margin:0;font-size:var(--fs-base)" },
          "Ausflüge mit Kindern rund um Reutlingen. Sagt uns, wie viel Zeit ihr habt, dann schlagen "
          + "wir etwas vor."),
        h("button.btn.primary.bigaction", {
          type: "button",
          onclick: () => ctx.navigate("#/einstellen"),
        }, h("b", "Ausflug suchen"), h("small", "Zeit · Lust · wer dabei ist")),
        // Nobody's first visit has a last time: one start, not two.
        setup.started
          ? h("button.btn.bigaction", { type: "button", onclick: () => ctx.navigate("#/stapel") },
            h("b", "Wie letztes Mal"), h("small", setupSummary()))
          : null),

      h("nav.legalline", { "aria-label": "Rechtliches" },
        h("a", { href: "/datenschutz" }, "Datenschutz"),
        h("a", { href: "/impressum" }, "Impressum"),
        h("a", { href: "/daten" }, "Offene Daten"))));
  };

  draw();
}

/**
 * How much light is left, and what the sky is doing.
 *
 * TWO SOURCES, AND THE PANEL NEVER CONFUSES THEM. The sunset is real arithmetic on the date
 * and the coordinates (see sun.js) — no network, no key, and it is on screen before anything
 * is fetched. The weather is DWD, through Bright Sky, and it is the half that can be absent:
 * the service can be down, the reading can be stale, and any single field can be null.
 *
 * So the weather line is painted LAST and only from what came back. `headline` is assembled
 * server-side out of numbers that were actually stated (see core/weather.ts) and is null when
 * they are too thin — and null goes back to saying the app does not know, which is the same
 * sentence this panel showed before there was a source at all. Nothing here fills a gap:
 * "trocken bis 15 Uhr" invented to fill the mock's slot is exactly the confident fiction
 * ADR 0002 exists to refuse.
 */
function daylightPanel() {
  const now = new Date();
  const events = solarEvents(now, HOME.lat, HOME.lon);
  const HHMM = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" });

  let big = "—";
  let headline = "Die Sonnenzeiten lassen sich für diesen Tag nicht berechnen.";
  if (events) {
    if (now < events.rise) {
      big = HHMM.format(events.rise);
      headline = `Noch dunkel. Hell wird es um ${HHMM.format(events.rise)}.`;
    } else if (now < events.set) {
      const left = events.set - now;
      const hrs = Math.floor(left / 3600000);
      const mins = Math.floor((left % 3600000) / 60000);
      big = HHMM.format(events.set);
      headline = `Hell bis ${HHMM.format(events.set)} — noch ${hrs} Stunden ${mins} Minuten draußen.`;
    } else {
      big = HHMM.format(events.set);
      headline = `Dunkel seit ${HHMM.format(events.set)}. Für heute ist das Fenster zu.`;
    }
  }

  const sky = h("span.mono.dim", "Wetter wird geholt …");
  const panel = h("div.panel.daylight",
    h("div.sun",
      sunGlyph(),
      h("span.mono", big)),
    h("div.txt",
      h("p", headline),
      sky));

  // Not awaited: the sunset is the panel's reason to exist and must not wait on a network
  // call. `api.weather` is soft and resolves to null on any failure, so the only branch here
  // is "did the server state a headline" — there is no error path to render because there is
  // nothing an error would let us say about the sky.
  api.weather().then((w) => {
    if (!sky.isConnected) return;
    if (!w?.headline) {
      sky.textContent = "Was der Himmel macht, weiß diese App gerade nicht.";
      return;
    }
    // Stale is said out loud rather than hidden. A reading from this morning is still worth
    // having; passing it off as current is not.
    sky.textContent = w.stale ? `${w.headline} (letzter Stand)` : w.headline;
    // DWD open data requires the source be named wherever the data is shown, and the server
    // sends one ready-made line so a caller cannot credit half of it.
    if (w.attribution?.text) sky.title = w.attribution.text;
  });

  return panel;
}

const sunGlyph = () => h("span.sunglyph", { "aria-hidden": "true" });

// ── einstellen ────────────────────────────────────────────────────────────────────

const chip = (label, on, onclick) =>
  h("button.chip", { type: "button", "aria-pressed": on ? "true" : "false", onclick }, label);

export async function renderSetup(view, ctx) {
  const { navigate } = ctx;
  // The chips below are the roster, so the screen waits for it. `people()` never rejects —
  // it falls back to its localStorage mirror and then to nobody — but a server
  // that is reachable-but-not-answering can make that wait, so the skeleton goes up first
  // rather than leaving a blank page.
  clear(view).append(loadingBlock(2));
  await people();

  const redraw = () => keepFocus(view, draw);
  const draw = () => {
    const { youngest } = group();
    const roster = household();

    clear(view).append(h("div.pad",
      h("button.chip.sm.back", { type: "button", onclick: () => navigate("#/heute") }, "← Startseite"),

      h("p.note", { style: "margin:0;font-size:var(--fs-base);color:var(--ink2)" },
        "Zwei Wischer weit weg von einem Ausflug. Sagt kurz, wie der Tag aussehen soll — dann kommen die Karten."),

      section("Wer ist dabei?", !roster.length ? null : youngest === null ? "nur Erwachsene" : `jüngstes ${youngest} J.`,
        h("div.who", ...roster.map((p) => {
          const on = setup.present.includes(p.id);
          return h("button", {
            type: "button",
            "aria-pressed": on ? "true" : "false",
            onclick: () => {
              const next = on ? setup.present.filter((x) => x !== p.id) : [...setup.present, p.id];
              setSetup({ present: next });
              redraw();
            },
          },
          h("span.av", p.initial),
          h("span.nm", h("b", p.name), h("span", p.meta)));
        })),
        roster.length
          ? null
          : h("p.note", { style: "margin:0" },
            !cache.people
              ? "Wer dazugehört, konnte gerade nicht geladen werden."
              : "Noch niemand angelegt. Unter Einstellungen → „Wer gehört dazu“ tragt ihr ein, wer mitkommt."),
        youngest !== null && youngest <= 2
          ? h("p.note", { style: "margin:0" },
            "Mit einem Einjährigen entscheidet der Kinderwagen alles — und genau das hat bei kaum einem Ort jemand geprüft. "
            + "Deshalb filtern wir nicht danach: es bliebe fast nichts übrig. Jede Antwort im Detailblatt schärft es.")
          : null),

      section("Wie viel Zeit habt ihr?", "eine Antwort",
        h("div.wrap", ...HOURS.map((hh) => chip(hh, setup.hours === hh, () => { setSetup({ hours: hh }); redraw(); })))),

      section("Worauf habt ihr Lust?", "mehrere möglich",
        h("div.wrap", ...WISHES.map((w) => chip(w.label, setup.wishes.includes(w.id), () => {
          const next = setup.wishes.includes(w.id)
            ? setup.wishes.filter((x) => x !== w.id)
            : [...setup.wishes, w.id];
          setSetup({ wishes: next });
          redraw();
        })))),

      section("Wie weit fahren?", "echte Fahrzeit",
        h("div.wrap", ...RINGS.map((r) => chip(`≤ ${r} Min`, setup.ring === r, () => { setSetup({ ring: r }); redraw(); })))),

      section("Neu oder bewährt?", "eine Antwort",
        h("div.wrap", ...NOVELTY.map(([id, label]) => chip(label, setup.novelty === id, () => { setSetup({ novelty: id }); redraw(); })))),

      /**
       * Budget. Free is the normal case and the filter says so.
       *
       * A place with no admission recorded anywhere counts as free — a forest playground is
       * not charging anybody. A place whose source says "kostenpflichtig" without naming an
       * amount does NOT count as under any cap, because nothing in the corpus says it is.
       */
      section("Was darf es kosten?", "pro Person",
        h("div.wrap", ...BUDGETS.map(([id, label]) =>
          chip(label, setup.budget === id, () => { setSetup({ budget: id }); redraw(); }))),
        setup.budget === "frei"
          ? h("p.note", { style: "margin:0" },
            "Orte ohne erfassten Eintritt gelten als kostenlos — Wald, Wiese und Weg kosten nichts. "
            + "Ein Termin ohne veröffentlichten Preis gilt dagegen nicht als kostenlos, sondern als ungeklärt.")
          : null),

      // One toggle, not the mock's two. "Kinderwagen" would be the other, and it is left
      // out on purpose: 77 of 926 outings state `stroller_ok`, so switching it on would
      // throw away 92% of the deck on the strength of a field almost nobody has filled —
      // which is the same argument the note under "Wer ist dabei?" already makes.
      section("Sonstiges", "an Hitzetagen",
        h("div.wrap", chip("Kühle Orte", setup.cool, () => { setSetup({ cool: !setup.cool }); redraw(); })),
        setup.cool
          ? h("p.note", { style: "margin:0" },
            "Nur Höhlen, Wasser und Orte mit erfasstem Schatten. Das ist wenig — dafür sitzt "
            + "niemand um zwei Uhr nachmittags auf einer offenen Wiese.")
          : null),

      h("div.stack-v", { style: "gap:var(--sp-9);border-top:1px solid var(--line);padding-top:16px" },
        countBlock(),
        h("button.btn.primary", {
          type: "button",
          onclick: () => { setSetup({ started: true }); navigate("#/stapel"); },
        }, "Karten zeigen"),
        h("button.btn.quiet", {
          type: "button",
          onclick: () => { resetSetup(); invalidateDeck(); redraw(); },
        }, "Alles zurücksetzen"))));
  };

  /** The live "how many places match" line, which is also the honest empty warning. */
  let counting = 0;
  let counted = false;
  function countBlock() {
    const box = h("div.count-line", { role: "status" }, h("b", "…"), h("span.muted", "wird gezählt"));
    invalidateDeck();
    // One question for a row of quick taps, and only the last one's answer is shown.
    clearTimeout(counting);
    counting = setTimeout(() => count(box), counted ? 250 : 0);
    counted = true;
    return box;
  }

  function count(box) {
    fetchStack().then(({ list, count, more, note }) => {
      if (!box.isConnected) return;
      const thin = list.filter((o) => !isEvent(o) && (o.endorsement || 0) < 4).length;
      fill(box,
        h("b", String(count)),
        h("span.muted",
          count === 0
            ? "Orte passen dazu. Nimm den Umkreis weiter auf, streich einen Wunsch oder hebe das Budget an."
            : count === 1
              ? "Ort passt dazu — knapp, aber immerhin."
              : more
                ? `Orte passen dazu. Im Stapel liegen die ersten ${list.length}, ${thin} davon kaum beschrieben.`
                : `Orte passen dazu, ${thin} davon kaum beschrieben.`),
        note ? h("span.mono.dim", { style: "flex-basis:100%" }, note) : null);
    }).catch(() => {
      clear(box).append(h("span.muted", "Der Server antwortet nicht — die Zahl steht erst, wenn er wieder da ist."));
    });
  }

  draw();
}

// ── der Stapel ────────────────────────────────────────────────────────────────────

export async function renderStack(view, ctx) {
  clear(view).append(loadingBlock(2));
  try {
    await ensureDeck();
  } catch (err) {
    clear(view).append(stateBlock(
      err.offline ? "Kein Netz." : "Der Server antwortet nicht.",
      err.offline
        ? "Der Stapel braucht eine Verbindung. Der Umkreis läuft aus dem Zwischenspeicher weiter."
        : err.message,
      h("button.btn", { type: "button", onclick: () => { invalidateDeck(); renderStack(view, ctx); } }, "Nochmal"),
      h("button.btn", { type: "button", onclick: () => ctx.navigate("#/einstellen") }, "Tag ändern")));
    return;
  }
  drawDeck(view, ctx);
}

function drawDeck(view, ctx) {
  const { navigate } = ctx;
  const remaining = deck.list;
  const loaded = deck.seen + deck.list.length;
  const box = h("div.deckwrap");

  box.append(h("div.deck-head",
    h("span", remaining.length ? `Vorschlag ${deck.seen + 1} von ${loaded}` : deck.more ? "Weitere Karten" : "Stapel leer"),
    h("span", deck.more
      ? `${deck.total} passen · ${deck.list.length} geladen`
      : `${deck.total} passen zur Einstellung`)));

  const current = remaining[0];

  const deckEl = h("div.deck");
  box.append(deckEl);

  // Asked for while the last cards are still being looked at, so the stack does not stop there.
  if (deck.more && remaining.length < 3) fetchMore(deckEl, view, ctx);

  if (!remaining.length && deck.more) {
    deckEl.append(loadingBlock(2));
  } else if (!remaining.length) {
    deckEl.append(h("div.deck-empty",
      h("span.display", { style: "font-size:var(--fs-screen)" }, "Stapel durch."),
      h("p.note", { style: "margin:0" },
        "Nichts Passendes mehr für diese Einstellung. Stell den Tag anders ein oder nimm den Umkreis weiter auf."),
      h("div.wrap", { style: "justify-content:center" },
        h("button.chip.sm.on", { type: "button", onclick: () => navigate("#/einstellen") }, "Tag neu einstellen"))));
  } else {
    // Back to front, so the top card is last in the DOM and needs no z-index juggling.
    remaining.slice(0, 3).reverse().forEach((outing, i, arr) => {
      const depth = arr.length - 1 - i;
      deckEl.append(cardEl(outing, depth, view, ctx));
    });
  }

  const marked = isEvent(current) && isMarked(current.id);
  box.append(...[
    h("div.deck-actions",
      h("button.not", {
        type: "button", disabled: !current,
        onclick: () => current && dismiss(current, view, ctx),
      }, h("b", "Nicht heute"), h("small", "kommt zurück")),
      h("button.details", {
        type: "button", disabled: !current,
        onclick: () => current && navigate(isEvent(current) ? `#/termin/${current.id}` : `#/ort/${current.slug}`),
      }, "Details"),
      // An event has no navigable venue — the coordinate on the row is the municipality's —
      // so the commitment it can honestly ask for is a mark, not a route.
      h("button.take", {
        type: "button", disabled: !current,
        onclick: () => current && take(current, view, ctx),
      }, isEvent(current)
        ? h("b", marked ? "Vorgemerkt" : "Vormerken")
        : h("b", "Da fahren wir hin"),
      h("small", !current ? "" : isEvent(current)
        ? (marked ? "nochmal tippen hebt auf" : markHint(current))
        : navTarget(current).short))),
    deck.eventsFailed ? h("p.deck-hint", "Termine konnten gerade nicht geladen werden.") : null,
    h("p.deck-hint", isEvent(current)
      ? "Wischen: links weglegen · rechts vormerken · tippen fürs Detailblatt"
      : "Wischen: links weglegen · rechts nehmen · tippen für Details"),
  ].filter(Boolean));

  clear(view).append(box);
}

/** The next page of the stack; redraws only when somebody is waiting at its end. */
function fetchMore(deckEl, view, ctx) {
  const waiting = () => deckEl.isConnected && !deckEl.querySelector(".deck-card");
  loadMore().then(() => {
    if (waiting()) drawDeck(view, ctx);
  }).catch((err) => {
    // With cards still on the table there is nothing to say: the next one drawn asks again.
    if (!waiting()) return;
    fill(deckEl, stateBlock(
      err.offline ? "Kein Netz." : "Der Server antwortet nicht.",
      "Es gibt noch mehr Karten, sie konnten gerade nicht geladen werden.",
      h("button.btn", { type: "button", onclick: () => drawDeck(view, ctx) }, "Nochmal")));
  });
}

/**
 * An event card.
 *
 * Built separately rather than by dressing an event up as an outing, because the two differ
 * in exactly the places a card shows. There is no photograph (nobody licensed one), no payoff
 * tags (those are a standing judgement about a permanent place), and no endorsement. The
 * coin is here for the same reason it is on a place — except that for an event an absent
 * price reads "Preis offen", not "frei".
 */
function eventCardEl(ev, depth, view, ctx) {
  const { layer, shot } = picture({ ...ev, slug: `termin-${ev.id}`, name: ev.title });
  const { from, to } = eventTimes(ev);
  const when = [relDay(dayDiff(ev.next_occurrence)), [from, to && `bis ${to}`].filter(Boolean).join(" ")]
    .filter(Boolean).join(" · ");

  const credit = creditLine(shot);
  const inner = h(`div.inner${credit ? ".has-credit" : ""}`,
    layer,
    credit,
    h("div.badges",
      h("span.badge.now", "Termin"),
      when ? h("span.badge", when) : null,
      // Only a BORROWED picture is announced. A photograph published for this Termin needs no
      // caption, but the venue's or the organiser's is a picture of something else that is
      // standing in, and a family reading it as the event would have been told something
      // nobody published.
      shot.borrowed ? h("span.badge", shot.kind) : null,
      isMarked(ev.id) ? h("span.badge.gem", "vorgemerkt") : null),
    h("div.cap",
      h("div.drive",
        h("b", ev.drive_minutes === null || ev.drive_minutes === undefined ? "—" : String(ev.drive_minutes)),
        h("span", ["Min", ev.municipality].filter(Boolean).join(" · "))),
      h("h2", ev.title),
      // The source's own words for the place, or nothing. Never a geocoded guess.
      h(ev.venue_text ? "p" : "p.nosum", ev.venue_text || "Ort steht nicht in der Ankündigung")),
    h("div.foot",
      h("div.tags", coin(ev)),
      h("span.mono", { style: "color:var(--ink3)" }, ev.organizer || ev.municipality || "")),
    h("div.verdict", h("span")));

  const card = h("div.deck-card.is-event", inner);
  if (depth > 0) {
    card.style.transform = `scale(${1 - depth * 0.035}) translateY(${depth * 13}px)`;
    card.style.opacity = String(0.5 - (depth - 1) * 0.22);
    card.style.pointerEvents = "none";
    return card;
  }
  bindSwipe(card, inner, ev, view, ctx);
  return card;
}

function cardEl(outing, depth, view, ctx) {
  if (isEvent(outing)) return eventCardEl(outing, depth, view, ctx);
  const { layer, shot, count } = picture(outing);
  const min = driveMinutes(outing);
  const sum = summaryLine(outing);
  const where = placeLine(outing);

  const credit = creditLine(shot);
  const inner = h(`div.inner${credit ? ".has-credit" : ""}`,
    layer,
    credit,
    h("div.badges",
      h("span.badge", shot.kind),
      count > 1 ? h("span.badge", `1/${count}`) : null,
      outing.gem_candidate ? h("span.badge.gem", "Unbeschrieben") : null,
      outing.seasonal ? h("span.badge", "Saison") : null),
    h("div.cap",
      h("div.drive",
        h("b", min === null ? "—" : String(min)),
        h("span", ["Min", where].filter(Boolean).join(" · "))),
      h("h2", outing.name),
      h(sum.real ? "p" : "p.nosum", sum.text)),
    h("div.foot",
      h("div.tags", ...tagChips(outing)),
      h("div.right", coin(outing), evidenceLine(outing))),
    h("div.verdict", h("span")));

  const card = h("div.deck-card", inner);
  if (depth > 0) {
    card.style.transform = `scale(${1 - depth * 0.035}) translateY(${depth * 13}px)`;
    card.style.opacity = String(0.5 - (depth - 1) * 0.22);
    card.style.pointerEvents = "none";
    return card;
  }

  bindSwipe(card, inner, outing, view, ctx);
  return card;
}

/**
 * The gesture.
 *
 * Left is harmless and reversible by construction — the buttons underneath do the same
 * thing and are what a thumb actually hits one-handed. The permanent discard is not
 * reachable from here at all; it lives behind a reason on the detail sheet (ADR 0004).
 */
function bindSwipe(card, inner, outing, view, ctx) {
  const verdict = inner.querySelector(".verdict");
  const label = verdict.firstElementChild;
  const takeLabel = isEvent(outing) ? "Vormerken" : "Nehmen wir";
  let x0 = null;
  let dx = 0;
  let moved = false;

  const paint = () => {
    card.style.transition = "none";
    card.style.transform = `translateX(${dx}px) rotate(${dx / 22}deg)`;
    verdict.style.opacity = String(Math.min(Math.abs(dx) / 110, 1));
    if (dx < -30) {
      verdict.style.background = "rgba(21,23,26,0.42)";
      label.textContent = "Nicht heute";
    } else if (dx > 30) {
      verdict.style.background = "rgba(190,58,19,0.40)";
      label.textContent = takeLabel;
    } else {
      verdict.style.background = "transparent";
      label.textContent = "";
    }
  };

  const settle = () => {
    dx = 0;
    card.style.transition = "transform 240ms cubic-bezier(.3,.7,.3,1)";
    card.style.transform = "";
    verdict.style.opacity = "0";
  };

  inner.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    x0 = e.clientX;
    moved = false;
    inner.setPointerCapture?.(e.pointerId);
  });

  inner.addEventListener("pointermove", (e) => {
    if (x0 === null) return;
    dx = e.clientX - x0;
    if (Math.abs(dx) > 6) moved = true;
    paint();
  });

  const end = () => {
    if (x0 === null) return;
    x0 = null;
    if (dx < -85) { fling(card, -1, () => dismiss(outing, view, ctx)); return; }
    if (dx > 85) { fling(card, 1, () => take(outing, view, ctx)); return; }
    settle();
  };

  inner.addEventListener("pointerup", () => {
    const tapped = x0 !== null && !moved;
    end();
    if (!tapped) return;
    ctx.navigate(isEvent(outing) ? `#/termin/${outing.id}` : `#/ort/${outing.slug}`);
  });
  inner.addEventListener("pointercancel", end);
}

function fling(card, dir, done) {
  card.style.transition = "transform 220ms ease, opacity 220ms ease";
  card.style.transform = `translateX(${dir * 560}px) rotate(${dir * 22}deg)`;
  card.style.opacity = "0";
  setTimeout(done, 200);
}

/**
 * Repaints the deck — but only if the deck is still what is on screen.
 *
 * A repaint can outlive the screen it was scheduled from: a swipe hands `dismiss` and `take`
 * to `fling`, which runs them 200 ms later, and by then a tab can have been tapped. Painting
 * the deck into the view Listen is using would leave the header, the tab bar and the URL all
 * disagreeing with the page, so we route back instead.
 *
 * The long-lived case used to be the "Zurück" button on the weggelegt toast, which could be
 * tapped from any screen minutes later. That toast is gone, and today every `repaint()` runs
 * before its function awaits anything — so the window is 200 ms, not minutes. The guard stays
 * because the next `await` added above one of those calls reopens it silently.
 */
const redrawer = (view, ctx) => () => {
  if (view.isConnected) keepFocus(view, () => drawDeck(view, ctx));
  else ctx.navigate("#/stapel");
};

/**
 * "Nicht heute": a snooze, and silent about it.
 *
 * It used to announce itself with a toast carrying a "Zurück" button. That is the right shape
 * for a rare, surprising action and the wrong one for the commonest gesture in the app — a
 * stapel of thirty produces thirty toasts, and a notice that appears every single time is one
 * nobody reads, including the times it says something went wrong. The undo did not go with it:
 * Listen → "Nicht heute" holds everything laid aside, one at a time or all at once. Only the
 * failure still speaks, because a snooze that did not reach the server is a card that will be
 * back tomorrow and the swipe deserves to be repeated.
 */
async function dismiss(outing, view, ctx) {
  const repaint = redrawer(view, ctx);

  // An event cannot be snoozed: `snooze` writes to the outing row, and there isn't one. It
  // also does not need to be. The thing expires by itself, usually this week.
  decide(outing, "weg");
  repaint();
  if (isEvent(outing)) return;

  try {
    await snoozePlace(outing.id);
  } catch (err) {
    toast(`Konnte nicht weggelegt werden: ${err.message}`);
  }
}

/** "Da fahren wir hin": a favourite both phones see, plus the route when you want it. */
async function take(outing, view, ctx) {
  const repaint = redrawer(view, ctx);

  // Favourites are a collection of outing ids, and an event is not one. What an event can be
  // is marked — which is the same commitment expressed against the only thing it has, a date.
  if (isEvent(outing)) {
    const on = toggleMark(outing, (err) => {
      invalidateNotifs();
      toast(err?.status === 404
        ? `„${outing.title}“ ist vorbei — dafür lässt sich nichts mehr vormerken.`
        : `„${outing.title}“ konnte nicht vorgemerkt werden.`);
    });
    if (on) unseeNotifs();
    invalidateNotifs();
    decide(outing, "ja");
    repaint();
    toast(markToast(outing, on));
    return;
  }

  decide(outing, "ja");
  repaint();

  const nav = navTarget(outing);
  try {
    await setFavourite(outing, true);
    toast(`„${outing.name}“ ist Favorit · ${nav.note}.`, {
      label: "Navi",
      run: () => window.open(nav.url, "_blank", "noopener"),
    });
  } catch {
    toast(`„${outing.name}“ konnte nicht gemerkt werden — ${nav.note}.`, {
      label: "Navi",
      run: () => window.open(nav.url, "_blank", "noopener"),
    });
  }
}
