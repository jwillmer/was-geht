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
import {
  BUDGETS, budgetCap, budgetLabel, dayDiff, dayHeading, driveMinutes, eventPlace, eventTimes,
  HOME, household, navTarget, placeLine, relDay, summaryLine, WISHES, withinBudget, youngestAge,
} from "./format.js";
import { invalidateNotifs } from "./notifs.js";
import {
  cache, favourites, isMarked, people, rememberMembership, resetSetup, setSetup, setup,
  stackFilter, toggleMark, unseeNotifs,
} from "./state.js";
import { solarEvents } from "./sun.js";
import { eventRow, markNote } from "./termine.js";
import { clear, h, loadingBlock, section, stateBlock, toast } from "./ui.js";

/**
 * How far ahead the deck looks for events, and how many it will hold in front.
 *
 * Both are deliberately small. Inside forty minutes there are 32 judged-suitable events but
 * only 13 in the next month, and a deck that opens with twenty cards of things happening in
 * November has stopped answering "was geht heute". Six is a glance.
 */
const EVENT_HORIZON_DAYS = 14;
const EVENT_SLOTS = 6;

const isEvent = (card) => card?.kind === "event";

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

// ── the candidate stack ───────────────────────────────────────────────────────────

// `seen` counts the cards the family has actually decided on. Consumed cards leave `list`,
// so it is the only thing that can make the counter climb.
const deck = { list: [], seen: 0, key: null, total: 0, truncated: false, note: null };

const filterKey = () => JSON.stringify(stackFilter()) + setup.novelty + setup.budget;

/**
 * The stack, ordered.
 *
 * With "Entdecken" chosen the ordering is inverted against every recommender instinct:
 * least-endorsed first, because the unknown is the product and the well-documented places
 * are the ones the family already knows about.
 */
async function fetchStack() {
  const filter = stackFilter();
  // In parallel, and the events call fails soft: a stack with nothing in front of it is a
  // worse answer than one with, but it is still an answer.
  const [{ items, total, hasTotal }, events] = await Promise.all([
    api.listOutings(filter),
    api.listEvents({ maxDriveMinutes: filter.maxDriveMinutes, withinDays: EVENT_HORIZON_DAYS, limit: EVENT_SLOTS }),
  ]);

  // "Nur Bekanntes" has no server-side filter; it is a client-side pass over the same page.
  const loaded = setup.novelty === "bekannt" ? items.filter((o) => (o.visits || 0) > 0) : items.slice();

  /**
   * The budget cap, applied here rather than on the server.
   *
   * `/api/outings` has no price filter, and giving it one would mean deciding server-side
   * what an absent fee means — which is exactly the judgement that differs between a place
   * and an event (see `costOf`). So the rule stays in one place: a place with no fee
   * recorded is free and survives every cap; a place whose source says "kostenpflichtig"
   * without an amount cannot be shown to be under one and does not.
   */
  const cap = budgetCap(setup.budget);
  const list = cap === null ? loaded : loaded.filter((o) => withinBudget(o, cap));

  const discover = setup.wishes.includes("entdecken");
  const byDrive = (a, b) => (a.drive_minutes ?? 999) - (b.drive_minutes ?? 999);
  list.sort((a, b) => (discover
    ? (a.endorsement || 0) - (b.endorsement || 0)
    : (b.endorsement || 0) - (a.endorsement || 0)) || byDrive(a, b));

  // SPLICED IN FRONT, not merged into the sort above. An event is ranked on how soon it is
  // and an outing on how good it is; interleaving them would need one comparison that answers
  // both, and there isn't one. "Nur Bekanntes" is asking for places the family has been to,
  // which no event can be, so the front of the deck is empty then.
  //
  // Standing in front of the stack is not standing outside the filter. The ring is already
  // applied server-side (`maxDriveMinutes` above, and "Zwei Stunden" is folded into it by
  // `stackFilter`), and the budget is applied here for the same reason it is applied to the
  // places: only this side knows that an event with no fee recorded is UNKNOWN, not free.
  //
  // The wishes and "kühle Orte" deliberately do NOT filter events, and that is not an
  // oversight. An event card carries no payoff tags and no shade fact — 25 of the 32 upcoming
  // Termine have no outing behind them to borrow either from. A rule that cannot tell a
  // Wasser-Termin from a Wald-Termin must decline to judge both rather than delete both.
  const front = setup.novelty === "bekannt" ? [] : events.filter((ev) => withinBudget(ev, cap));

  // What the counter is allowed to claim. Without a cap the server's total is the whole
  // matching set. With one, only the page we hold has been priced, so the number is a floor
  // and the wording has to say which of the two it is rather than passing a page off as a total.
  const serverKnows = setup.novelty !== "bekannt" && hasTotal;
  const capped = cap !== null;
  return {
    list: [...front, ...list],
    count: capped || !serverKnows ? list.length + front.length : total + front.length,
    truncated: capped ? loaded.length < (serverKnows ? total : loaded.length) : serverKnows && total > list.length,
    note: capped
      ? `Budget „${budgetLabel(setup.budget)}“ gilt für die ${loaded.length} geladenen Orte`
      + (serverKnows && total > loaded.length ? ` von ${total} im Umkreis` : "")
      + (events.length > front.length
        ? ` — und blendet ${events.length - front.length} Termin${events.length - front.length === 1 ? "" : "e"} ohne Preisangabe aus`
        : "")
      : null,
  };
}

async function ensureDeck() {
  const key = filterKey();
  if (deck.key === key) return;
  const { list, count, truncated, note } = await fetchStack();
  deck.list = list;
  deck.seen = 0;
  deck.key = key;
  deck.total = count;
  deck.truncated = truncated;
  deck.note = note;
}

export function invalidateDeck() {
  deck.key = null;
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

  // Fails soft: no events is a normal Tuesday, and a start page that refuses to draw because
  // the calendar endpoint is down would take the whole app with it.
  //
  // The start page is the UNFILTERED view and shows every Termin that is on today, however
  // much it costs and whatever the family last asked the deck for. Only the ring narrows it,
  // because a Termin two hours away is not on today in any useful sense.
  //
  // `limit` has to be big enough that today's set cannot be cut off by the fortnight sharing
  // the same call — the rows come back sorted by start, so a small limit truncates the FUTURE
  // first, but only until a fortnight holds more than the limit. 32 Termine in the next
  // fourteen days at the widest ring, so 200 is slack, not a guess.
  const events = await api.listEvents({ maxDriveMinutes: setup.ring, withinDays: 14, limit: 200 });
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
            onOpen: (e) => ctx.navigate(`#/termin/${e.id}`),
            onMark: draw,
          }))
          : [h("div.panel.dashed", { style: "border-radius:14px" },
            h("p.note", { style: "margin:0" },
              next
                ? `Heute ist im Umkreis nichts angesetzt. Der nächste Termin: ${next.title} · ${dayHeading(next.next_occurrence)}${eventTimes(next).from ? `, ${eventTimes(next).from}` : ""}.`
                : "In den nächsten zwei Wochen ist im Umkreis nichts eingetragen. Das heißt nicht, dass "
                  + "nichts stattfindet — nur, dass niemand es maschinenlesbar veröffentlicht hat."))])),

      h("section.stack-v.start-go",
        h("p.note", { style: "margin:0;font-size:var(--fs-base)" },
          "Sonst gilt: zwei Wischer weit weg von einem Ausflug. Sagt kurz, wie der Tag aussehen "
          + "soll — dann kommen die Karten."),
        h("button.btn.primary.bigaction", {
          type: "button",
          onclick: () => ctx.navigate("#/einstellen"),
        }, h("b", "Ausflug suchen"), h("small", "Zeit · Lust · wer dabei ist")),
        h("button.btn.bigaction", {
          type: "button",
          onclick: () => { setSetup({ started: true }); ctx.navigate("#/stapel"); },
        }, h("b", "Wie letztes Mal"), h("small", setupSummary())))));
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
              draw();
            },
          },
          h("span.av", p.initial),
          h("span.nm", h("b", p.name), h("span", p.meta)));
        })),
        roster.length
          ? null
          : h("p.note", { style: "margin:0" },
            "Noch niemand angelegt. Unter Einstellungen → „Wer gehört dazu“ tragt ihr ein, wer mitkommt."),
        youngest !== null && youngest <= 2
          ? h("p.note", { style: "margin:0" },
            "Mit einem Einjährigen entscheidet der Kinderwagen alles — und genau das hat bei kaum einem Ort jemand geprüft. "
            + "Deshalb filtern wir nicht danach: es bliebe fast nichts übrig. Jede Antwort im Detailblatt schärft es.")
          : null),

      section("Wie viel Zeit habt ihr?", "eine Antwort",
        h("div.wrap", ...HOURS.map((hh) => chip(hh, setup.hours === hh, () => { setSetup({ hours: hh }); draw(); })))),

      section("Worauf habt ihr Lust?", "mehrere möglich",
        h("div.wrap", ...WISHES.map((w) => chip(w.label, setup.wishes.includes(w.id), () => {
          const next = setup.wishes.includes(w.id)
            ? setup.wishes.filter((x) => x !== w.id)
            : [...setup.wishes, w.id];
          setSetup({ wishes: next });
          draw();
        })))),

      section("Wie weit fahren?", "echte Fahrzeit",
        h("div.wrap", ...RINGS.map((r) => chip(`≤ ${r} Min`, setup.ring === r, () => { setSetup({ ring: r }); draw(); })))),

      section("Neu oder bewährt?", "eine Antwort",
        h("div.wrap", ...NOVELTY.map(([id, label]) => chip(label, setup.novelty === id, () => { setSetup({ novelty: id }); draw(); })))),

      /**
       * Budget. Free is the normal case and the filter says so.
       *
       * A place with no admission recorded anywhere counts as free — a forest playground is
       * not charging anybody. A place whose source says "kostenpflichtig" without naming an
       * amount does NOT count as under any cap, because nothing in the corpus says it is.
       */
      section("Was darf es kosten?", "pro Person",
        h("div.wrap", ...BUDGETS.map(([id, label]) =>
          chip(label, setup.budget === id, () => { setSetup({ budget: id }); draw(); }))),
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
        h("div.wrap", chip("Kühle Orte", setup.cool, () => { setSetup({ cool: !setup.cool }); draw(); })),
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
          onclick: () => { resetSetup(); invalidateDeck(); draw(); },
        }, "Alles zurücksetzen"))));
  };

  /** The live "how many places match" line, which is also the honest empty warning. */
  function countBlock() {
    const box = h("div.count-line", h("b", "…"), h("span.muted", "wird gezählt"));
    invalidateDeck();
    fetchStack().then(({ list, count, truncated, note }) => {
      const thin = list.filter((o) => !isEvent(o) && (o.endorsement || 0) < 4).length;
      clear(box).append(
        h("b", String(count)),
        h("span.muted",
          count === 0
            ? "Orte passen dazu. Nimm den Umkreis weiter auf, streich einen Wunsch oder hebe das Budget an."
            : count === 1
              ? "Ort passt dazu — knapp, aber immerhin."
              : truncated
                ? `Orte passen dazu. Im Stapel liegen die ersten ${list.length}, ${thin} davon kaum beschrieben.`
                : `Orte passen dazu, ${thin} davon kaum beschrieben.`),
        note ? h("span.mono.dim", { style: "flex-basis:100%" }, note) : null);
    }).catch(() => {
      clear(box).append(h("span.muted", "Der Server antwortet nicht — die Zahl steht erst, wenn er wieder da ist."));
    });
    return box;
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
        ? "Der Stapel braucht eine Verbindung. Umkreis und Listen laufen aus dem Zwischenspeicher weiter."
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
    h("span", remaining.length ? `Vorschlag ${deck.seen + 1} von ${loaded}` : "Stapel leer"),
    h("span", deck.truncated
      ? `${deck.total} passen · ${deck.list.length} geladen`
      : `${deck.total} passen zur Einstellung`)));

  const current = remaining[0];

  const deckEl = h("div.deck");
  box.append(deckEl);

  if (!remaining.length) {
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
  box.append(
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
        ? (marked ? "nochmal tippen hebt auf" : "Erinnerung am Vortag")
        : navTarget(current).short))),
    h("p.deck-hint", isEvent(current)
      ? "Wischen: links weglegen · rechts vormerken · tippen fürs Detailblatt"
      : "Wischen: links weglegen · rechts nehmen · tippen für Details"));

  clear(view).append(box);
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
  if (view.isConnected) drawDeck(view, ctx);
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
  if (isEvent(outing)) {
    deck.list = deck.list.filter((o) => o !== outing);
    deck.seen += 1;
    deck.total = Math.max(0, deck.total - 1);
    repaint();
    return;
  }

  deck.list = deck.list.filter((o) => o.id !== outing.id);
  deck.seen += 1;
  // A snooze really does shrink the matching set on the server, so the header count follows.
  deck.total = Math.max(0, deck.total - 1);
  repaint();

  try {
    await api.snooze(outing.id, 28, "nicht heute");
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
    deck.list = deck.list.filter((o) => o !== outing);
    deck.seen += 1;
    repaint();
    toast(on
      ? `„${outing.title}“ vorgemerkt · ${markNote(outing).replace("Vorgemerkt · ", "")}.`
      : `„${outing.title}“ ist nicht mehr vorgemerkt.`);
    return;
  }

  deck.list = deck.list.filter((o) => o.id !== outing.id);
  deck.seen += 1;
  repaint();

  const nav = navTarget(outing);
  try {
    const fav = await favourites({ create: true });
    await api.addToCollection(fav.id, outing.id);
    rememberMembership(fav.id, outing.id, true);
    cache.collections = null;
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
