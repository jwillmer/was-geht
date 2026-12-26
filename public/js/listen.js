/**
 * LISTEN — the collections, plus the five the system keeps by itself.
 *
 * EVERY LIST ON THIS SCREEN BELONGS TO ONE ACCOUNT. Migration 0023 put a `user_id` on
 * `collection` and made `event_bookmark`'s key `(user_id, event_id)`, so two Google accounts
 * signed in on two phones see two sets of lists and two sets of marks.
 *
 * The German said the opposite for a while — "Listen gehören dem Haushalt", "auf beiden
 * Telefonen" — because the copy predates accounts and nothing forced it to be revisited when
 * the schema changed. It was decided on 2026-09-03 that per person is the behaviour we want,
 * so eleven strings across this file, detail.js and settings.js now say "im Haushalt" (shared by the household since 0028).
 * The roster, like the lists, starts out empty for a new household.
 *
 * The system lists exist so that nothing the family dismissed is ever actually lost — "Nicht
 * heute" comes back on its own, and even a permanent discard is listed here with the reason
 * attached.
 *
 * "Vorgemerkte Termine" is a row in `event_bookmark` on the server, where the reminder the
 * evening before is generated from it; what this screen draws is the local mirror of that.
 */

import * as api from "./api.js";
import { failText } from "./api.js";
import { dayHeading, DISCARD_REASONS, eventOff, eventTimes } from "./format.js";
import {
  cache, collectionMembers, collections, deviceMayUi, markedEvents, placeChanged, refreshMarks, rememberMembership,
  toggleMark, unmarkAll,
} from "./state.js";
import { markLine, outingRow } from "./cards.js";
import { CALENDAR_DAYS, eventRow } from "./termine.js";
import { invalidateNotifs } from "./notifs.js";
import { checkPhone, reminderLine } from "./reminders.js";
import { armedButton, clear, failBlock, fill, h, loadingBlock, openSheet, toast } from "./ui.js";

export async function renderListen(root, { navigate }) {
  clear(root).append(loadingBlock(3));

  let lists = [];
  let listsError = null;
  try {
    lists = await collections({ force: true });
  } catch (err) {
    listsError = err;
  }

  const pad = h("div.pad");
  const open = (outing) => navigate(`#/ort/${encodeURIComponent(outing.slug ?? outing.id)}`);
  const redraw = () => renderListen(root, { navigate });

  // A paired device fills the lists its person made; it does not make new ones.
  if (deviceMayUi("newList")) {
    pad.append(h("button.btn", {
      type: "button",
      style: "border-style:dashed;background:transparent;color:var(--ink2);display:flex;align-items:center;gap:var(--sp-7);justify-content:flex-start",
      onclick: () => newListSheet(redraw),
    }, h("span.mono", { style: "font-size:var(--fs-row)" }, "+"), "Neue Liste anlegen"));
  }

  if (listsError) {
    pad.append(failBlock(listsError, "Ohne Internet können wir eure Listen gerade nicht laden.",
      h("button.btn", { type: "button", onclick: redraw }, "Nochmal")));
  } else if (!lists.length) {
    pad.append(h("p.note", { style: "margin:0" },
      "Noch keine Liste. „Für Regentage“, „wenn Oma dabei ist“, „nächsten Sommer“: "
      + "So findet ihr einen Ort später wieder."));
  }

  for (const collection of lists) {
    pad.append(collectionCard(collection, open, redraw));
  }

  // Filled in afterwards and only when there is something: an empty "Zuletzt angesehen" says
  // nothing, and a failed one is not worth an error on a screen about lists.
  const recentSlot = h("div");
  pad.append(recentSlot);

  pad.append(h("div.kicker", { style: "margin-top:6px" }, "Vom System geführt"));
  const systemSlot = h("div.stack-v", { style: "gap:var(--sp-9)" }, loadingBlock(2));
  pad.append(systemSlot);

  clear(root).append(pad);
  fillRecent(recentSlot, navigate);
  fillSystemLists(systemSlot, open, navigate);
}

/**
 * "Zuletzt angesehen": the places and events opened last, on any phone or tablet of this
 * account, drawn with the same rows as the selection page. An entry opened on a paired device
 * says which one, small, under the row.
 */
async function fillRecent(slot, navigate) {
  let items = [];
  try {
    items = await api.recentlyViewed();
  } catch {
    return;
  }
  if (!items.length) return;
  clear(slot).append(
    h("div.kicker", { style: "margin-top:6px" }, "Zuletzt angesehen"),
    h("div.rowlist", { style: "padding:0" }, ...items.map((item) => h("div",
      item.kind === "event"
        ? eventRow(item.card, { variant: "start" })
        : outingRow(item.card, (o) => navigate(`#/ort/${encodeURIComponent(o.slug)}`)),
      item.deviceName ? h("span.kicker", `vom Gerät ${item.deviceName}`) : null,
      markLine({ recordedBy: item.recordedBy ?? null })))));
}

function collectionCard(collection, open, redraw) {
  const pills = h("div.wrap", { style: "margin-top:10px" }, h("span.mono.dim", "wird geladen …"));
  const card = h("div.panel",
    h("div.spread",
      h("span.display", { style: "font-size:var(--fs-card)" }, collection.name),
      h("span.mono.dim", `${collection.count ?? 0} ${collection.count === 1 ? "Ort" : "Orte"}`)),
    h("p.note", { style: "margin:3px 0 0" },
      collection.kind === "favourites"
        ? "Nach rechts gewischt oder mit dem Stern gemerkt."
        : api.guestSession() ? "Selbst angelegt." : "Selbst angelegt · für den ganzen Haushalt."),
    pills,
    collection.kind !== "favourites" && deviceMayUi("editList")
      ? h("button.linkbtn", { type: "button", style: "margin-top:6px", onclick: () => editListSheet(collection, redraw) }, "Bearbeiten")
      : null);

  collectionMembers(collection).then(({ items, complete }) => {
    clear(pills);
    if (!items.length) {
      pills.append(h("span.mono.dim", complete ? "noch leer" : "auf diesem Telefon nicht bekannt"));
    } else {
      // The name and the mark are separate words, also for a screen reader: "Testberg von Anna".
      pills.append(...items.map((o) => {
        const mark = markLine(o);
        return h("button.pill-item", { type: "button", onclick: () => open(o) }, h("span", o.name), mark ? " " : null, mark);
      }));
    }
    if (!complete) {
      pills.append(h("p.note", { style: "margin:6px 0 0;width:100%" },
        "Die Liste konnte gerade nicht geladen werden. Hier steht, was dieses Telefon zuletzt davon kannte."));
    }
  }).catch(() => {
    clear(pills).append(h("span.mono.dim", "nicht ladbar"));
  });

  return card;
}

/** The lists the system keeps: favourites live above, these are the marks and the refusals. */
async function fillSystemLists(slot, open, navigate) {
  // Each on its own: one that cannot be read must not make the others look empty.
  const mayUndiscard = deviceMayUi("undiscard");
  const [snoozedRes, eventsRes, discardedRes] = await Promise.allSettled([
    api.listSnoozed(),
    // Sold-out ones included: a Termin the household marked and that then filled up must
    // still appear under "Vorgemerkte Termine", or the mark looks like it was lost.
    api.listEvents({ withinDays: CALENDAR_DAYS, limit: 400, maxDriveMinutes: 60, includeFull: true }),
    mayUndiscard ? api.listDiscarded() : [],
    // So a Termin the other phone marked is already in this list on the first paint.
    refreshMarks(),
    checkPhone({ force: true }),
  ]);
  const snoozed = snoozedRes.value ?? [];
  // A mark carries its own title and day, so the list stands without the calendar too.
  const events = eventsRes.value ?? [];
  const discarded = discardedRes.value ?? [];
  const NOT_LOADED = "Konnte gerade nicht geladen werden.";
  const places = (n) => `${n} ${n === 1 ? "Ort" : "Orte"}`;

  // `fill`, not `append`: the last card is null on a paired device.
  fill(slot,
    systemCard(
      "Nicht heute",
      snoozedRes.reason ? "" : places(snoozed.length),
      "Kommt nach vier Wochen von allein wieder.",
      snoozed, open,
      snoozedRes.reason ? NOT_LOADED : "Gerade liegt nichts weg.",
      (outing) => ({
        label: "Zurückholen",
        run: async () => {
          try {
            const res = await api.unsnooze(outing.id);
            placeChanged(outing.id, { kind: "back", queued: res?.queued === true });
            toast(`„${outing.name}“ ist wieder dabei.`);
            renderAgain(slot, open, navigate);
          } catch (err) {
            toast(err.offline ? "Ohne Internet geht das gerade nicht." : failText(err));
          }
        },
      }),
      null,
      // One tap that empties the whole pile is a person's decision, not a tablet's.
      deviceMayUi("unsnoozeAll") ? {
        label: "Alle zurückholen",
        armedLabel: `Wirklich? ${snoozed.length}`,
        run: async () => {
          try {
            const { cleared } = await api.unsnoozeAll();
            placeChanged(null, { kind: "back" });
            toast(cleared
              ? `${cleared} ${cleared === 1 ? "Ort ist" : "Orte sind"} wieder dabei.`
              : "Es lag nichts mehr weg.");
            renderAgain(slot, open, navigate);
          } catch (err) {
            toast(err.offline
              ? "Ohne Internet geht das gerade nicht."
              : failText(err));
          }
        },
      } : null),

    /**
     * Vorgemerkte Termine.
     *
     * Shared like every other row on this screen: the mark is a row in `event_bookmark` on
     * the server, and the reminder the evening before is generated from it there. What this
     * screen reads is the local mirror, refreshed by the fetch above.
     *
     * Marks whose day has passed are dropped by `markedEvents()` itself, so this list empties
     * on its own. That is the difference between a Termin and an Ort.
     */
    systemCard(
      "Vorgemerkte Termine",
      `${markedEvents().length} gemerkt`,
      [
        api.guestSession() ? null : "Mit der Glocke gemerkt, für den ganzen Haushalt. ",
        "Termine verschwinden von allein, wenn ihr Tag vorbei ist. ",
        markedEvents().length
          ? h("span", { style: "display:block" }, reminderLine(() => renderAgain(slot, open, navigate)))
          : null,
      ],
      markedRows(events), (row) => navigate(`#/termin/${row.id}`),
      "Nichts vorgemerkt.",
      (row) => ({
        label: "Aufheben",
        run: () => {
          toggleMark({ id: row.id }, () => {
            toast(`„${row.name}“ konnte nicht aufgehoben werden.`);
            renderAgain(slot, open, navigate);
          });
          toast(`„${row.name}“ ist nicht mehr vorgemerkt.`);
          renderAgain(slot, open, navigate);
        },
      }),
      (row) => row.sub,
      {
        label: "Alle aufheben",
        armedLabel: `Wirklich? ${markedEvents().length}`,
        run: async () => {
          try {
            // Awaited, so the redraw's own `refreshMarks()` cannot ask the server before the
            // deletions have landed and be told the marks are still there.
            const { removed, failed: refused } = await unmarkAll();
            invalidateNotifs();
            toast(refused
              ? `${removed} aufgehoben, ${refused} nicht. Was noch vorgemerkt ist, steht hier.`
              : removed === 1
                ? "Die Vormerkung ist aufgehoben."
                : `${removed} Vormerkungen aufgehoben.`);
          } catch (err) {
            toast(err.offline ? "Ohne Internet geht das gerade nicht." : failText(err));
          }
          renderAgain(slot, open, navigate);
        },
      }),

    // A device discards nothing and may not undo a discard, so the card would be an empty
    // promise there.
    !mayUndiscard ? null : systemCard(
      "Für immer ausgeblendet",
      discardedRes.reason ? "" : places(discarded.length),
      "Mit Grund ausgeblendet. Aus manchen Gründen kommt ein Ort auf Wunsch wieder, aus den endgültigen nicht.",
      discarded.map((d) => ({ ...d, name: d.name ?? `Ort ${d.id}` })), open,
      discardedRes.reason ? NOT_LOADED : "Nichts ausgeblendet.",
      // A hard reason never reopens, so there is no button that could only refuse.
      (entry) => (entry.permanent ? null : {
        label: "Zurückholen",
        run: async () => {
          try {
            await api.undiscard(entry.id);
            placeChanged(entry.id, { kind: "back" });
            toast(`„${entry.name}“ ist wieder dabei.`);
            renderAgain(slot, open, navigate);
          } catch (err) {
            // A hard reason (kein Ausflugsziel / Kinder hassen es / kein Zutritt) never
            // reopens — that is the point of the distinction, so say so rather than
            // reporting the server's English.
            if (err.status === 409) {
              toast(`„${entry.name}“ ist für immer ausgeblendet und kommt nicht zurück.`);
            } else {
              toast(failText(err));
            }
          }
        },
      }),
      (entry) => `${REASON_LABEL.get(entry.reason) || entry.reason || "ohne Grund"}${entry.permanent ? " · endgültig" : ""}`));
}

const REASON_LABEL = new Map(DISCARD_REASONS);

/**
 * The marks, resolved against what is actually still on.
 *
 * A mark carries the title it was made with, so the list still reads correctly with no
 * signal. When the calendar answers, the live row wins — a municipality that moved its
 * Kinderflohmarkt by an hour should not be contradicted by a copy this phone made last week.
 */
function markedRows(events) {
  const byId = new Map(events.map((e) => [String(e.id), e]));
  return markedEvents().map((m) => {
    const ev = byId.get(String(m.id));
    const day = dayHeading(ev?.next_occurrence || m.date);
    const from = ev ? eventTimes(ev).from : null;
    return {
      id: m.id,
      name: ev?.title || m.title || `Termin ${m.id}`,
      recordedBy: m.recordedBy ?? null,
      via: m.via ?? null,
      viaName: m.viaName ?? null,
      off: eventOff(ev ?? m)?.title ?? null,
      sub: [day, from].filter(Boolean).join(", ") || "Datum unbekannt",
    };
  });
}

function renderAgain(slot, open, navigate) {
  clear(slot).append(loadingBlock(2));
  fillSystemLists(slot, open, navigate);
}

/**
 * An action on the whole list rather than on one row, asked for twice.
 *
 * Two taps, not a confirmation sheet: a sheet is what a permanent discard gets (ADR 0004),
 * and borrowing it here would say this is the same kind of decision. It is not — putting a
 * place back on offer is the safe direction, and the worst outcome is a longer stack next
 * Saturday. The second tap exists only because the button sits beside a count that may read
 * "94 Orte", and a thumb on a phone finds it by accident.
 *
 * The arming reverts after a few seconds. A button left armed on a page nobody is looking at
 * is a trap for whoever picks the phone up next.
 */
function bulkAction({ label, armedLabel, run }) {
  const btn = h("button.chip.sm", { type: "button" }, label);
  let armed = null;
  const disarm = () => {
    clearTimeout(armed);
    armed = null;
    btn.textContent = label;
    btn.classList.remove("on");
  };
  btn.onclick = () => {
    if (!armed) {
      btn.textContent = armedLabel;
      btn.classList.add("on");
      armed = setTimeout(disarm, 4000);
      return;
    }
    disarm();
    run();
  };
  return btn;
}

const CARD_ROWS = 12;

function systemCard(name, count, note, items, open, emptyText, actionFor, subFor, bulk) {
  const row = (o) => {
    const action = actionFor(o);
    return h("div.row", { style: "justify-content:space-between" },
      h("div", { style: "min-width:0;flex:1" },
        h("button.pill-item", { type: "button", onclick: () => open(o) }, o.name),
        o.off ? h("div.evoff", o.off) : null,
        subFor?.(o) ? h("div.mono.dim", { style: "margin-top:3px" }, subFor(o)) : null,
        markLine(o)),
      action ? h("button.chip.sm", { type: "button", onclick: action.run }, action.label) : null);
  };

  const body = h("div.stack-v", { style: "gap:var(--sp-4)" });
  const draw = (all) => {
    const shown = all ? items : items.slice(0, CARD_ROWS);
    // Every row can be reached: one that is only counted could never be fetched back.
    fill(body, ...shown.map(row), shown.length < items.length
      ? h("button.btn.quiet", { type: "button", style: "align-self:flex-start", onclick: () => draw(true) },
        `… und ${items.length - shown.length} weitere zeigen`)
      : null);
  };
  if (items.length) draw(false);
  else body.append(h("span.mono.dim", emptyText));

  return h("div.panel.dashed", { style: "border-radius:14px;display:flex;flex-direction:column;gap:var(--sp-5)" },
    h("div.spread",
      h("b", { style: "font-size:var(--fs-base)" }, name),
      h("div.row", { style: "gap:var(--sp-6);align-items:center" },
        h("span.mono.dim", count),
        // Only when there is something to act on: a bulk button over an empty list is a
        // control that cannot do anything, which is worse than no control.
        bulk && items.length ? bulkAction(bulk) : null)),
    h("p.note", { style: "margin:0" }, note),
    body);
}

// ── new list ──────────────────────────────────────────────────────────────────────

export function newListSheet(onDone, outingToAdd = null) {
  openSheet("Neue Liste anlegen", (close) => {
    const input = h("input", { type: "text", placeholder: "z. B. für Regentage", "aria-label": "Name der Liste" });
    const create = async () => {
      const name = input.value.trim();
      if (!name) return;
      try {
        const { id } = await api.createCollection(name, "list");
        if (outingToAdd) {
          await api.addToCollection(id, outingToAdd.id);
          rememberMembership(id, outingToAdd.id, true);
        }
        cache.collections = null;
        close();
        toast(`Liste „${name}“ angelegt${outingToAdd ? ". Der Ort ist drin." : "."}`);
        onDone?.();
      } catch (err) {
        toast(err.offline ? "Ohne Internet lässt sich keine Liste anlegen."
          : err.status === 409 ? err.message
            : failText(err));
      }
    };
    return [
      api.guestSession() ? null : h("p.note", { style: "margin:0" }, "Alle in eurem Haushalt sehen diese Liste."),
      h("div.row", input, h("button.btn.primary", { type: "button", style: "min-width:110px", onclick: create }, "Anlegen")),
    ];
  }, { focusField: true });
}

/** Another name for a list, or the end of it. Both need the server's answer, so neither waits for a signal. */
function editListSheet(collection, onDone) {
  openSheet("Liste bearbeiten", (close) => {
    const input = h("input", { type: "text", "aria-label": "Name der Liste" });
    input.value = collection.name;
    const change = async (write, done, gone) => {
      let said = done;
      try {
        await write();
      } catch (err) {
        // Deleted on another phone in the meantime: the page shows what there is.
        if (err.status === 404) said = gone;
        else {
          toast(err.offline || err.timeout ? "Dafür braucht ihr Internet."
            : err.status === 409 ? err.message
              : failText(err));
          return;
        }
      }
      cache.collections = null;
      close();
      toast(said);
      onDone();
    };
    const rename = async () => {
      const name = input.value.trim();
      if (!name) return;
      if (name === collection.name) { close(); return; }
      await change(() => api.renameCollection(collection.id, name), `Die Liste heißt jetzt „${name}“.`,
        "Diese Liste gibt es nicht mehr.");
    };
    return [
      h("div.row", input, h("button.btn.primary", { type: "button", style: "min-width:110px", onclick: rename }, "Speichern")),
      ...armedButton("Liste löschen", "Wirklich löschen?",
        api.guestSession() ? "Die Orte selbst bleiben." : "Sie ist dann für alle im Haushalt weg. Die Orte selbst bleiben.",
        () => change(() => api.deleteCollection(collection.id), `Liste „${collection.name}“ gelöscht.`,
          `Liste „${collection.name}“ gelöscht.`)),
    ];
  });
}

/** Puts an outing into (or out of) any list, from the detail sheet. */
export function listPickerSheet(outing, onDone) {
  openSheet("In welche Liste?", (close) => {
    const rows = h("div.stack-v", { style: "gap:var(--sp-6)" }, h("span.mono.dim", "wird geladen …"));

    collections({ force: true }).then(async (all) => {
      const usable = all.filter((c) => c.kind !== "favourites");
      if (!usable.length) {
        clear(rows).append(h("p.note", { style: "margin:0" }, deviceMayUi("newList")
          ? "Noch keine Liste. Leg unten eine an."
          : "Noch keine Liste. Listen werden am eigenen Telefon angelegt."));
        return;
      }
      const membership = new Map();
      await Promise.all(usable.map(async (c) => {
        const { items, complete } = await collectionMembers(c);
        // Guessing here would draw a place as missing from a list it is on.
        if (!complete) throw new Error("members unknown");
        membership.set(c.id, new Set(items.map((o) => o.id)));
      }));

      clear(rows).append(...usable.map((c) => {
        const on = membership.get(c.id)?.has(outing.id) ?? false;
        const row = h("button.pickrow", {
          type: "button",
          "aria-pressed": on ? "true" : "false",
          onclick: async () => {
            const now = row.getAttribute("aria-pressed") === "true";
            row.setAttribute("aria-pressed", now ? "false" : "true");
            row.querySelector(".box").textContent = now ? "" : "✓";
            try {
              if (now) await api.removeFromCollection(c.id, outing.id);
              else await api.addToCollection(c.id, outing.id);
              rememberMembership(c.id, outing.id, !now);
              cache.collections = null;
              toast(now ? `Aus „${c.name}“ entfernt.` : `In „${c.name}“ gelegt.`);
              onDone?.();
            } catch (err) {
              row.setAttribute("aria-pressed", now ? "true" : "false");
              row.querySelector(".box").textContent = now ? "✓" : "";
              toast(err.offline ? "Ohne Internet geht das gerade nicht." : failText(err));
            }
          },
        },
        h("span.box", on ? "✓" : ""),
        h("span.nm", h("b", c.name), h("span", `${c.count ?? 0} ${c.count === 1 ? "Ort" : "Orte"}`)));
        return row;
      }));
    }).catch((err) => {
      clear(rows).append(h("p.note", { style: "margin:0" },
        err.offline ? "Ohne Internet gerade nicht zu sehen." : "Listen konnten nicht geladen werden."));
    });

    return [
      h("p.note", { style: "margin:0" }, outing.name),
      rows,
      deviceMayUi("newList")
        ? h("div.stack-v", { style: "gap:var(--sp-7);border-top:1px solid var(--line);padding-top:13px" },
          h("button.btn", { type: "button", onclick: () => { close(); newListSheet(onDone, outing); } }, "Neue Liste anlegen"))
        : null,
      h("button.btn", { type: "button", onclick: close }, "Fertig"),
    ];
  });
}
