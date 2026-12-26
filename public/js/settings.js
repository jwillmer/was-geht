/**
 * EINSTELLUNGEN — everything that is *not* a decision about today.
 *
 * The setup screen asks how this particular Saturday should look. Who lives in this house
 * is not one of those questions: it changes once a year, and sitting between "Wie weit
 * fahren?" and "Neu oder bewährt?" it read as a filter on the deck. So it lives behind the
 * gear in the header, on Heute only — there is no fifth tab, because settings are not one
 * of the four surfaces.
 *
 * There is no appearance section any more. The app is one surface, drawn on warm paper, and
 * a dark variant of it was a second design to keep true rather than a setting.
 *
 * The household is the interesting half. Who is coming decides how far the family can walk,
 * and their ages are the one thing in the app that changes without anybody touching it — so
 * an age is entered once and stored as a birth year, on the server, where both phones see
 * the same people.
 */

import * as api from "./api.js";
import { household, humanDate, PAYOFF_LABELS, payoffLabel } from "./format.js";
import { invalidateDeck } from "./deck.js";
import { markLine } from "./cards.js";
import { guestLine } from "./guest-ui.js";
import { photoLinks } from "./review.js";
import { householdError, householdTitle, previewLines, PENDING_KEY, whenLabel } from "./household.js";
import {
  cache, checkHousehold, forgetAccount, invalidatePeople, isDevice, meta, people, rememberMembers,
} from "./state.js";
import { clear, fill, h, keepFocus, openScreen, openSheet, s, section, toast } from "./ui.js";

/** The gear. The header owns the button; this file owns the glyph. */
export const gearIcon = () => s("svg", {
  width: 21, height: 21, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
},
s("path", { d: "M10.32 2.6h3.36l.36 2.3c.63.22 1.22.55 1.74.97l2.18-.86 1.68 2.9-1.8 1.48c.07.34.1.7.1 1.06s-.03.72-.1 1.06l1.8 1.48-1.68 2.9-2.18-.86c-.52.42-1.11.75-1.74.97l-.36 2.3h-3.36l-.36-2.3a6.2 6.2 0 0 1-1.74-.97l-2.18.86-1.68-2.9 1.8-1.48a6.4 6.4 0 0 1 0-2.12L4.36 7.91l1.68-2.9 2.18.86c.52-.42 1.11-.75 1.74-.97Z" }),
s("circle", { cx: 12, cy: 10.45, r: 2.7 }));

// ── the sheet ─────────────────────────────────────────────────────────────────────

/**
 * `refresh` repaints whatever is behind the sheet.
 *
 * It is only called when the roster actually changed, and only once the family has left the
 * household screen: the deck's "Wer ist dabei?" chips read from that list, but repainting
 * mid-flow would tear down the screen they are still standing in.
 */
export function openSettings({ refresh, focus = null } = {}) {
  // A guest's family, lists and visits live in this browser and work as they are. Tablets and
  // a shared household are kept with an account: `guestLine` names them once at the top, and
  // their sections, whose buttons the server would refuse, are left out.
  const guest = api.guestSession();
  openSheet("Einstellungen", (close) => {
    // Filled by `sharingSection`, but shown at the very end: it is for the one household in
    // many that runs its own Home Assistant.
    const keySlot = h("div");
    return [
      guest ? guestLine() : null,

      section("Familie", guest ? "bleibt auf diesem Gerät" : "gilt für den ganzen Haushalt",
        h("button.linkrow", {
          type: "button",
          // The screen sits below the sheet layer, so the sheet has to step aside first.
          onclick: () => { close(); openHousehold({ refresh }); },
        },
        h("span.nm", h("b", "Wer gehört dazu"), h("span", householdLine())),
        h("span.mono.dim", "→"))),

      guest ? null : devicesSection(),
      guest || isDevice() ? null : sharingSection({ focus, keySlot }),

      guest ? null : photoLinks(),
      accountSection(),
      aboutSection(),
      keySlot,
      footerLine(),
    ];
  }, { wide: true });
}

/**
 * Who is signed in, and the way out.
 *
 * ABSENT ENTIRELY WHEN THERE IS NOTHING TO SIGN OUT OF. With `WASGEHT_AUTH=off` — a laptop,
 * the test suite — there is no account, and an "Abmelden" button that cannot do anything is
 * worse than no button: it invites a tap that ends on a login page nobody can get past. So the
 * section is built empty and filled only once `/auth/me` says there is a viewer.
 *
 * A REAL FORM, NOT A FETCH. `/auth/logout` is POST-only on purpose: the session cookie is
 * SameSite=Lax, so as a GET it would be a link anybody could put anywhere to sign the family
 * out. A form POSTs and follows the 302 to /login natively — no fetch, no manual redirect
 * handling, and it still works if the app's JavaScript is in a bad state, which is exactly the
 * moment somebody reaches for "melde mich ab".
 */
function accountSection() {
  const slot = h("div.stack-v", { style: "gap:var(--sp-7)" });

  fetch("/auth/me", { headers: { accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      if (!info || info.mode === "off" || !info.viewer) return;
      const who = info.viewer.email || info.viewer.name || "angemeldet";
      fill(slot, section("Konto", "nur dieses Telefon",
        h("form", { method: "POST", action: "/auth/logout", onsubmit: forgetAccount },
          h("button.linkrow", { type: "submit" },
            h("span.nm", h("b", "Abmelden"), h("span", who)),
            h("span.mono.dim", "→")))));
    })
    .catch(() => {
      // A failed probe means we do not know whether anybody is signed in, and a guess either
      // way is worse than silence. The rest of Einstellungen still works.
    });

  return slot;
}

// ── Geräte ────────────────────────────────────────────────────────────────────────

const CLOCK = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" });
const SEEN = new Intl.DateTimeFormat("de-DE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/**
 * Tablets that browse as this account, and the way to add one.
 *
 * ABSENT UNLESS THE SERVER ANSWERS THE LIST. Only a signed-in person may manage devices: with
 * sign-in off, or on a device itself, `/api/devices` refuses, and the section stays empty
 * rather than offering buttons that cannot work.
 *
 * THE CODE IS SHOWN ONCE. The server keeps only its hash, so the panel that shows it is the
 * only place it ever exists; once it is closed, "Neu koppeln" is the way to get another.
 */
function devicesSection() {
  const slot = h("div.stack-v", { style: "gap:var(--sp-7)" });
  const list = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const tail = h("div.stack-v", { style: "gap:var(--sp-6)" });

  const redraw = async () => {
    let devices;
    try {
      ({ devices } = await api.listDevices());
    } catch (err) {
      if (slot.firstChild) toast(deviceError(err, "Laden"));
      return;
    }
    if (!slot.firstChild) {
      fill(slot, section("Tablet für die ganze Familie", null,
        h("p.note", { style: "margin:0" }, "Zum Beispiel in der Küche. Es zeigt eure Listen und Vorschläge, ohne dass sich dort jemand anmeldet."),
        list, tail));
      showAdd();
    }
    fill(list, devices.length
      ? devices.map((d) => deviceRow(d))
      : h("p.note", { style: "margin:0" }, "Noch kein Tablet verbunden."));
  };

  /** The code panel, in place of the add button until "Fertig". Laid out like the invite's. */
  const showCode = (made) => {
    const until = CLOCK.format(new Date(made.expiresAt));
    fill(tail,
      h("div.panel.accent.hhinvite",
        h("p.note", { style: "margin:0", text: `Öffne auf „${made.name}“ diesen Link. Oder öffne dort ${location.host}/koppeln und gib den Code ein:` }),
        h("div.mono.hhcode", { text: made.code }),
        h("p.mono.dim.hhlink", { text: made.link }),
        h("p.mono.dim.hhvalid", { text: `gültig bis ${until} · nur jetzt angezeigt` }),
        h("div.row.hhactions",
          copyButton("Code kopieren", made.code, "Code kopiert."),
          copyButton("Link kopieren", made.link, "Link kopiert.")),
        h("button.btn", { type: "button", onclick: () => { showAdd(); redraw(); } }, "Fertig")));
  };

  const showAdd = () => {
    const start = h("button.btn.addrow", { type: "button" }, "+ Tablet hinzufügen");
    start.addEventListener("click", () => {
      const nameField = h("input", {
        type: "text", placeholder: "z. B. Wohnzimmer-Tablet", "aria-label": "Name des Tablets", maxlength: 40,
      });
      const create = h("button.btn.primary", { type: "button" }, "Code erzeugen");
      create.addEventListener("click", async () => {
        create.disabled = true;
        try {
          showCode(await api.addDevice(nameField.value));
          redraw();
        } catch (err) {
          create.disabled = false;
          toast(deviceError(err, "Anlegen"));
        }
      });
      fill(tail, nameField, h("div.row", create,
        h("button.btn", { type: "button", onclick: showAdd }, "Abbrechen")));
      nameField.focus();
    });
    fill(tail, start);
  };

  function deviceRow(d) {
    const status = d.pairedAt === null
      ? "noch nicht verbunden"
      : `zuletzt aktiv ${SEEN.format(new Date(d.lastSeenAt ?? d.pairedAt))}`;

    const repair = h("button.btn", { type: "button" }, "Neu koppeln");
    repair.addEventListener("click", async () => {
      repair.disabled = true;
      try {
        showCode(await api.repairDevice(d.id));
      } catch (err) {
        toast(deviceError(err, "Neu koppeln"));
        if (err?.status === 404) redraw();
      }
      repair.disabled = false;
    });

    // Asks twice, like removing a member: no browser dialog, and a second tap to mean it.
    const remove = armedButton("Entfernen", "Wirklich entfernen?", null,
      async () => {
        try {
          await api.removeDevice(d.id);
          toast(`„${d.name}“ ist entfernt.`);
        } catch (err) {
          toast(deviceError(err, "Entfernen"));
        }
        redraw();
      });

    // The same card as a member of the Haushalt: name and state, the actions beside them.
    return h("div.linkrow.hhrow",
      h("span.nm", h("b", d.name), h("span", status)),
      h("div.hhbtns", repair, ...remove));
  }

  redraw();
  return slot;
}

// ── Haushalt (wer die App teilt) ──────────────────────────────────────────────────

/** A copy button for `value`, saying `done` when it worked. */
function copyButton(label, value, done) {
  const btn = h("button.btn", { type: "button" }, label);
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast(done);
    } catch {
      toast("Kopieren ging nicht. Bitte von Hand abschreiben.");
    }
  });
  return btn;
}

/**
 * A button that asks twice, like "Person entfernen": the first tap arms it and shows `warning`
 * underneath (none when the screen already says it), the second runs `run`. A destructive one
 * (`.btn.dangerq`, the default) turns solid red once armed; a primary one stays as it is.
 */
function armedButton(label, armedLabel, warning, run, cls = "btn.dangerq") {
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

/** The invite code from a link (haushalt.js), taken once. */
function takePendingCode() {
  try {
    const code = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    return code;
  } catch {
    return null;
  }
}

/**
 * Who shares this account's data, and the ways in and out: invite, join by code, leave, remove,
 * and the keys the voice assistant uses. Those go into `keySlot`, folded and further down: they
 * are for somebody who runs Home Assistant, and nobody else should have to wonder about them.
 *
 * ABSENT UNLESS THE SERVER ANSWERS. With sign-in off there is no household to share, and on a
 * paired tablet the section is not built at all.
 *
 * A JOIN ALWAYS SHOWS WHAT IT MEANS FIRST. The preview names the household, its members, who
 * invited, and what the joiner brings; only "Beitreten" joins. A code from a link is filled in
 * and previewed, never sent as a join.
 */
function sharingSection({ focus = null, keySlot } = {}) {
  const slot = h("div.stack-v.hhsection", { style: "gap:var(--sp-10)" });
  const title = h("h3.hhtitle");
  const members = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const invites = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const inviteTail = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const join = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const leave = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const keys = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const keyTail = h("div.stack-v", { style: "gap:var(--sp-6)" });
  const pending = takePendingCode();

  /** After a join, a leave or a removal: if the household changed, state.js wipes and reloads. */
  const afterChange = async () => {
    await checkHousehold();
    redraw();
  };

  const redraw = async () => {
    let hh;
    try {
      hh = await api.getHousehold();
    } catch (err) {
      if (slot.firstChild) toast(householdError(err, "Laden"));
      return;
    }
    rememberMembers(hh.members?.length || 1);
    if (!slot.firstChild) {
      fill(slot,
        section("Haushalt", "wer die App mit dir teilt",
          title, members, invites, inviteTail, join, leave));
      fill(keySlot, h("details.fold",
        h("summary", "Für Bastler: Sprachsteuerung mit Home Assistant"),
        h("div.stack-v", { style: "gap:var(--sp-6)" }, keys, keyTail)));
      showInviteStart();
      showKeyStart();
      drawJoin(pending);
      if (focus === "haushalt") requestAnimationFrame(() => scrollToSection(slot));
    }
    const owner = (hh.members || []).find((m) => m.role === "owner");
    title.textContent = householdTitle(hh.name, owner?.name ?? null);
    drawMembers(hh);
    drawInvites(hh);
    drawLeave(hh);
    drawKeys(hh);
  };

  // The owner first: the household is titled by them.
  const drawMembers = (hh) => fill(members, ...[...(hh.members || [])]
    .sort((a, b) => (b.role === "owner") - (a.role === "owner")).map((m) => {
    const role = m.role === "owner" ? "Besitzer" : "Mitglied";
    const removable = hh.role === "owner" && !m.me;
    return h("div.linkrow.hhrow",
      h("span.nm", h("b", m.me ? `${m.name} · du` : m.name), h("span", role)),
      ...(removable
        ? armedButton("Entfernen", "Wirklich entfernen?",
            `${m.name} verliert den Zugriff. Was ${m.name} eingetragen hat, bleibt im Haushalt.`,
            async () => {
              try {
                await api.removeMember(m.userId);
                toast(`${m.name} ist nicht mehr im Haushalt.`);
              } catch (err) {
                toast(householdError(err, "Entfernen"));
              }
              await afterChange();
            })
        : []));
  }));

  const drawInvites = (hh) => fill(invites, ...(hh.invites || []).map((inv) =>
    h("div.linkrow.hhrow",
      h("span.nm", h("b", "Einladung läuft"),
        h("span", `von ${inv.createdBy} · gültig bis ${whenLabel(inv.expiresAt)}`)),
      h("button.btn.dangerq", {
        type: "button",
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api.withdrawInvite(inv.id);
            toast("Einladung zurückgezogen.");
          } catch (err) {
            toast(householdError(err, "Zurückziehen"));
          }
          redraw();
        },
      }, "Zurückziehen"))));

  const showInviteStart = () => {
    const start = h("button.btn.addrow", { type: "button" }, "+ Einladung erstellen");
    start.addEventListener("click", async () => {
      start.disabled = true;
      try {
        showInvite(await api.createInvite());
      } catch (err) {
        start.disabled = false;
        toast(householdError(err, "Einladen"));
      }
      redraw();
    });
    fill(inviteTail, start);
  };

  /** The code panel. Shown once: the server keeps only a hash of it. */
  const showInvite = (made) => fill(inviteTail,
    h("div.panel.accent.hhinvite",
      h("p.note", { style: "margin:0" }, "Schick den Link oder den Code an die Person, die dazukommen soll:"),
      h("div.mono.hhcode", { text: made.code }),
      h("p.mono.dim.hhlink", { text: made.link }),
      h("p.mono.dim.hhvalid", { text: `gültig bis ${whenLabel(made.expiresAt)}, bitte jetzt verschicken` }),
      h("div.row.hhactions",
        copyButton("Code kopieren", made.code, "Code kopiert."),
        copyButton("Link kopieren", made.link, "Link kopiert.")),
      h("button.btn", { type: "button", onclick: showInviteStart }, "Fertig")));

  const drawJoin = (prefill = null) => {
    const field = h("input", {
      type: "text", placeholder: "ABCDE-FGHJK", "aria-label": "Einladungscode", maxlength: 13,
      autocomplete: "off", autocapitalize: "characters", spellcheck: "false", value: prefill || "",
    });
    const card = h("div.stack-v", { style: "gap:var(--sp-6)" });
    const look = h("button.btn", { type: "button" }, "Ansehen");
    // A refused code is said under the field as well as in the toast, until the code changes.
    const error = h("p.note.hherr", { role: "alert", hidden: true });
    const showError = (text) => { error.textContent = text; error.hidden = !text; };
    field.addEventListener("input", () => showError(""));

    const preview = async () => {
      const code = field.value.trim();
      if (!code) { field.focus(); return; }
      look.disabled = true;
      showError("");
      try {
        const p = await api.previewInvite(code);
        const said = previewLines(p);
        // Two taps, like leaving: joining cannot be taken back (`said.warning`, already on the card).
        const [go] = armedButton("Beitreten", "Wirklich beitreten?", null, async () => {
          try {
            await api.joinHousehold(code);
            toast(`Willkommen im ${said.title}.`);
            fill(card);
            field.value = "";
            await afterChange();
          } catch (err) {
            toast(householdError(err, "Beitreten"));
          }
        }, "btn.primary");
        fill(card,
          h("div.panel.hhpreview",
            h("h4", { text: said.title }),
            ...said.lines.map((line) => h("p", { text: line })),
            h("div.warn.gem", h("p", { text: said.warning }))),
          h("div.row.hhactions", go, h("button.btn", { type: "button", onclick: () => fill(card) }, "Abbrechen")));
      } catch (err) {
        fill(card);
        const text = householdError(err, "Ansehen");
        showError(text);
        toast(text);
      }
      look.disabled = false;
    };
    look.addEventListener("click", preview);

    fill(join,
      h("span.kicker", "Mit Code beitreten"),
      h("div.row", field, look),
      error,
      card);
    if (prefill) void preview();
  };

  const drawLeave = (hh) => {
    // Alone there is nothing to leave: the server would refuse it as `sole_member`.
    if ((hh.members || []).length < 2) { fill(leave); return; }
    const [btn, note] = armedButton("Haushalt verlassen", "Wirklich verlassen?",
      "Du nimmst nichts mit: Besuche, Listen und Personen bleiben im Haushalt. Du fängst leer an.",
      async () => {
        try {
          await api.leaveHousehold();
          toast("Du hast den Haushalt verlassen.");
        } catch (err) {
          toast(householdError(err, "Verlassen"));
        }
        await afterChange();
      });
    fill(leave, h("div.row", btn), note);
  };

  const drawKeys = (hh) => {
    const list = hh.assistKeys || [];
    fill(keys, list.length
      ? list.map((k) => h("div.linkrow.hhrow",
        h("span.nm", h("b", k.name),
          h("span", [
            `erstellt von ${k.createdBy}`,
            k.lastUsedAt ? `zuletzt benutzt ${whenLabel(k.lastUsedAt)}` : "noch nie benutzt",
          ].join(" · "))),
        ...armedButton("Widerrufen", "Wirklich widerrufen?",
            "Der Sprachassistent mit diesem Schlüssel kommt danach nicht mehr an eure Daten.",
            async () => {
              try {
                await api.revokeAssistKey(k.id);
                toast(`„${k.name}“ ist widerrufen.`);
              } catch (err) {
                toast(householdError(err, "Widerrufen"));
              }
              redraw();
            })))
      : h("p.note", { style: "margin:0" }, "Noch kein Schlüssel."));
  };

  const showKeyStart = () => {
    const start = h("button.btn.addrow", { type: "button" }, "+ Schlüssel erstellen");
    start.addEventListener("click", () => {
      const nameField = h("input", {
        type: "text", placeholder: "z. B. Home Assistant", "aria-label": "Name des Schlüssels", maxlength: 40,
      });
      const create = h("button.btn.primary", { type: "button" }, "Erstellen");
      create.addEventListener("click", async () => {
        create.disabled = true;
        try {
          const made = await api.createAssistKey(nameField.value.trim());
          fill(keyTail,
            h("div.stack-v", { style: "gap:var(--sp-5)" },
              h("div.mono.hhkey", { text: made.key }),
              copyButton("Schlüssel kopieren", made.key, "Schlüssel kopiert."),
              h("p.note", { style: "margin:0" },
                "Der Schlüssel wird nur jetzt angezeigt und lässt sich später nicht noch einmal anzeigen."),
              h("button.btn", { type: "button", onclick: showKeyStart }, "Fertig")));
          redraw();
        } catch (err) {
          create.disabled = false;
          toast(householdError(err, "Erstellen"));
        }
      });
      fill(keyTail, nameField, h("div.row", create,
        h("button.btn", { type: "button", onclick: showKeyStart }, "Abbrechen")));
      nameField.focus();
    });
    fill(keyTail, start);
  };

  redraw();
  return slot;
}

/**
 * Scrolls the sheet so `el` starts just below the sheet's sticky header, with some air: a plain
 * `scrollIntoView` put the section label against the clipped top edge, under the header.
 */
function scrollToSection(el) {
  const sheet = el.closest(".sheet");
  if (!sheet) return;
  const head = sheet.firstElementChild?.offsetHeight ?? 0;
  sheet.scrollTop += el.getBoundingClientRect().top - sheet.getBoundingClientRect().top - head - 16;
}

/** The server's own words for a refused name or a full account; a plain sentence otherwise. */
function deviceError(err, what) {
  if (err?.offline) return "Ohne Internet geht das gerade nicht.";
  if (err?.status === 400 || err?.status === 409) return err.message;
  if (err?.status === 404) return "Dieses Tablet ist nicht mehr verbunden.";
  return `${what} hat nicht geklappt. Versuch es in ein paar Minuten noch einmal.`;
}

/** Who is currently in the house, short enough to sit under a row label. */
function householdLine() {
  const roster = household();
  if (!roster.length) return cache.people ? "Noch niemand eingetragen" : "Konnte gerade nicht geladen werden";
  const label = (p) => (p.adult || typeof p.age !== "number" ? p.name : `${p.name} ${p.age}`);
  const shown = roster.slice(0, 4).map(label);
  const rest = roster.length - shown.length;
  return shown.join(", ") + (rest ? ` +${rest} weitere` : "");
}

const pageRow = (href, name, note) =>
  h("a.linkrow", { href }, h("span.nm", h("b", name), h("span", note)), h("span.mono.dim", "→"));

/** What the app does with data, who runs it, the offer to ask an assistant, and, last, that it is open source. */
const aboutSection = () =>
  section("Über die App", null, h("div.stack-v", { style: "gap:var(--sp-6)" },
    pageRow("/datenschutz", "Datenschutz", "Was gespeichert wird und wo."),
    pageRow("/impressum", "Impressum", "Wer die App betreibt."),
    pageRow("/daten", "Offene Daten", "Woher die Orte und Termine kommen."),
    pageRow("/ki.html", "Mit einem KI-Assistenten fragen", "Freiwillig. Die App geht genauso ohne."),
    h("a.linkrow", {
      href: "https://github.com/jwillmer/was-geht", target: "_blank", rel: "noopener noreferrer",
    },
    h("span.nm", h("b", "Quellcode auf GitHub"), h("span", "Open Source. Fehler melden oder für die eigene Region anpassen.")),
    h("span.mono.dim", "↗"))));

/**
 * The footer: what this app is, how much of the region it holds, and how old that is.
 *
 * The count is asked of `/api/outings` rather than read off `meta.totals.outings`. That
 * total counts candidates too — 1235 against the 926 the app will ever actually offer —
 * and telling the family it knows a third more places than it can show them is a boast, not
 * a fact. The list endpoint counts exactly what they can reach: published, not
 * `look_at_only`. Snoozed ones are counted in deliberately, so the number does not shrink
 * every time somebody says "nicht heute".
 *
 * "Stand" is the clause that actually earns the footer its place — it says how stale the
 * corpus is — and it only appears once the server states a harvest date. Dating the database
 * from the clock on this phone would be exactly the invention ADR 0002 forbids, so until
 * `/api/meta` carries `dataDate` the clause is simply absent.
 */
function footerLine() {
  const line = h("p.appline", "Wohin heute");
  const quiet = () => null;

  Promise.all([
    api.listOutings({ limit: 1, includeSnoozed: true }).then((r) => r.total).catch(quiet),
    meta().then((m) => humanDate(m?.dataDate)).catch(quiet),
  ]).then(([total, stand]) => {
    line.textContent = ["Wohin heute", total ? `${total} Orte` : null, stand ? `Stand ${stand}` : null]
      .filter(Boolean).join(" · ");
  });

  return line;
}

// ── Haushalt & Gäste ──────────────────────────────────────────────────────────────

/**
 * The roster, as a screen rather than a sheet: it is a list you scroll and edit, and the
 * person editor opens on top of it.
 *
 * The back arrow returns to Einstellungen, which is where the family came from — dropping
 * them onto the setup screen instead would lose the place they were in.
 */
function openHousehold({ refresh } = {}) {
  const body = h("div.stack-v", { style: "gap:var(--sp-12)" });
  let changed = false;

  const draw = () => {
    // A roster in hand — from the server or from this phone's mirror of it — is authoritative
    // even when empty, and carries the server's ids, so it can be edited. Without one we are
    // nobody, and adding is off because there is nothing on the server to send an edit to.
    const known = Array.isArray(cache.people);
    const roster = known ? cache.people : household();

    fill(body,
      h("p.note", { style: "margin:0" },
        "Das Alter zählt aus dem Geburtsjahr von allein mit. "
        + (api.guestSession() ? "Die Angaben bleiben auf diesem Gerät." : "Alle im Haushalt sehen dieselben Personen.")),

      known ? null : h("div.panel.dashed",
        h("p.note", { style: "margin:0" },
          "Wer dazugehört, konnte gerade nicht geladen werden. Versucht es später noch einmal.")),

      section("Familie", null, rosterGroup(roster.filter((p) => !p.guest), known, redraw,
        "Noch niemand in der Familie. Mit „Person anlegen“ tragt ihr die erste ein.")),

      section("Gäste & Freunde", null, rosterGroup(roster.filter((p) => p.guest), known, redraw,
        "Wer nur manchmal mitkommt: Oma oder ein Freund aus dem Kindergarten.")),

      h("button.btn.addrow", {
        type: "button",
        disabled: !known,
        onclick: () => personSheet(null, redraw),
      }, h("span.mono", { style: "font-size:var(--fs-row)" }, "+"), "Person anlegen"));
  };

  const redraw = () => { changed = true; draw(); };

  openScreen("Familie & Gäste", () => [body], {
    onClose: () => {
      if (changed) refresh?.();
      openSettings({ refresh });
    },
  });
  draw();

  // Draw first, ask second: the roster is usually already in hand and the screen should not
  // wait on a promise to show it. It is not in hand after a first-ever offline boot, and —
  // the case that actually bites — after the phone comes back online, because that drops the
  // cache without refetching. Without this the family would be staring at a read-only list
  // on a phone with four bars.
  const before = cache.people;
  people().then(() => { if (cache.people !== before) draw(); });
}

function rosterGroup(rows, editable, redraw, empty) {
  if (!rows.length) return h("p.note", { style: "margin:0" }, empty);
  return h("div.stack-v", { style: "gap:var(--sp-7)" }, ...rows.map((p) => personRow(p, editable, redraw)));
}

function personRow(p, editable, redraw) {
  const name = p.name || "Ohne Namen";
  const adult = p.role === "adult" || p.adult;
  const age = adult
    ? "erwachsen"
    : [typeof p.age === "number" ? `${p.age} J.` : null, p.bornYear || null].filter(Boolean).join(" · ")
      || "Alter offen";

  return h("button.personrow", {
    type: "button",
    disabled: !editable,
    onclick: () => personSheet(p, redraw),
  },
  h("span.av", p.initial || name[0].toUpperCase()),
  h("span.nm",
    h("span.top", h("b", name), h("span.mono.dim", age)),
    h("span.likes", likeLine(p)),
    markLine(p)),
  editable ? h("span.mono.dim", "ändern") : null);
}

const likeLine = (p) => {
  const likes = (p.likes || []).map(payoffLabel).join(", ");
  if (likes && p.note) return `${likes} · ${p.note}`;
  return likes || p.note || "keine Vorlieben hinterlegt";
};

// ── Person bearbeiten ─────────────────────────────────────────────────────────────

const THIS_YEAR = new Date().getFullYear();
const MAX_KID_AGE = 17;

/**
 * The editor. `person` is null for a new one.
 *
 * The age is entered as an age, because that is what a parent knows, and stored as a birth
 * year, because that is what stays true: the whole point of the server holding this is that
 * a child turns two without anybody editing anything.
 */
export async function personSheet(person, redraw) {
  const tags = await payoffTags();
  const isNew = !person;

  const draft = {
    name: person?.name || "",
    role: person?.role === "adult" || person?.adult ? "adult" : "kid",
    age: typeof person?.age === "number"
      ? person.age
      : (person?.bornYear ? THIS_YEAR - person.bornYear : 5),
    likes: [...(person?.likes || [])],
    note: person?.note || "",
    guest: person?.guest ? 1 : 0,
  };

  openSheet(isNew ? "Neue Person" : "Person bearbeiten", (close) => {
    const nameField = h("input", {
      type: "text", value: draft.name, placeholder: "z. B. Anna", "aria-label": "Name",
      oninput: (e) => { draft.name = e.target.value; },
    });

    const roleRow = h("div.pickpair");
    const ageBlock = h("div.stack-v", { style: "gap:var(--sp-5)" });
    const tagRow = h("div.wrap");
    const scopeRow = h("div.pickpair");

    const pickPair = (row, options, isOn, choose) => keepFocus(row, () => fill(row,
      ...options.map(([value, label]) => h("button.pickbtn", {
        type: "button",
        "aria-pressed": isOn(value) ? "true" : "false",
        onclick: () => choose(value),
      }, label))));

    const drawAge = () => {
      // An adult has no age in this app: nothing in the product depends on it, and asking
      // for one would be a field nobody can be bothered to keep true.
      ageBlock.hidden = draft.role !== "kid";
      if (ageBlock.hidden) { clear(ageBlock); return; }
      const step = (delta) => {
        draft.age = Math.min(MAX_KID_AGE, Math.max(0, draft.age + delta));
        keepFocus(ageBlock, drawAge);
      };
      fill(ageBlock,
        h("span.kicker", `Alter · Geburtsjahr ${THIS_YEAR - draft.age}`),
        h("div.stepper",
          h("button", { type: "button", "aria-label": "Ein Jahr jünger", onclick: () => step(-1) }, "−"),
          h("span", `${draft.age} ${draft.age === 1 ? "Jahr" : "Jahre"}`),
          h("button", { type: "button", "aria-label": "Ein Jahr älter", onclick: () => step(1) }, "+")));
    };

    const drawRole = () => pickPair(roleRow, [["kid", "Kind"], ["adult", "Erwachsene"]],
      (v) => draft.role === v,
      (v) => { draft.role = v; drawRole(); drawAge(); });

    const drawScope = () => pickPair(scopeRow, [[0, "Haushalt"], [1, "Gast"]],
      (v) => draft.guest === v,
      (v) => { draft.guest = v; drawScope(); });

    const drawTags = () => fill(tagRow, ...tags.map(({ key, label }) => {
      const on = draft.likes.includes(key);
      return h("button.chip", {
        type: "button",
        "aria-pressed": on ? "true" : "false",
        onclick: () => {
          draft.likes = on ? draft.likes.filter((k) => k !== key) : [...draft.likes, key];
          keepFocus(tagRow, drawTags);
        },
      }, label);
    }));

    drawRole();
    drawAge();
    drawScope();
    drawTags();

    const noteField = h("input", {
      type: "text", value: draft.note, "aria-label": "Was ist wichtig?",
      placeholder: "z. B. kurzer Weg, Bank unterwegs",
      oninput: (e) => { draft.note = e.target.value; },
    });

    const saveBtn = h("button.btn.primary", { type: "button" }, "Speichern");
    saveBtn.addEventListener("click", async () => {
      const name = draft.name.trim();
      if (!name) { toast("Ohne Namen geht es nicht. Wie soll die Person heißen?"); nameField.focus(); return; }

      const payload = {
        name,
        role: draft.role,
        bornYear: draft.role === "kid" ? THIS_YEAR - draft.age : null,
        guest: draft.guest,
        likes: draft.likes,
        note: draft.note.trim() || null,
      };

      saveBtn.disabled = true;
      try {
        if (isNew) await api.createPerson(payload);
        else await api.updatePerson(person.id, payload);
        await reloadRoster();
        close();
        redraw();
        toast(payload.bornYear === null
          ? `„${name}“ gespeichert.`
          : `„${name}“ gespeichert · ${draft.age} ${draft.age === 1 ? "Jahr" : "Jahre"}, das Alter zählt ab jetzt von allein mit.`);
      } catch (err) {
        saveBtn.disabled = false;
        toast(personError(err, "Speichern"));
      }
    });

    return [
      section("Name", null, nameField),
      section("Wer ist das?", null, roleRow),
      ageBlock,
      section("Mag am liebsten", tags.length ? "mehrere möglich" : null,
        tags.length
          ? tagRow
          : h("p.note", { style: "margin:0" }, "Ohne Internet gibt es hier gerade nichts zu wählen.")),
      section("Was ist wichtig?", null, noteField),
      section("Gehört zum", null, scopeRow),
      saveBtn,
      isNew ? null : removeButton(person, close, redraw),
    ];
  }, { focusField: isNew });
}

/**
 * Removing somebody takes two taps.
 *
 * Not because it is as grave as discarding an outing (ADR 0004), but because a person
 * carries a note, a set of likes and the ages recorded against every past visit — and the
 * button sits directly under "Speichern", where a thumb aiming for one can find the other.
 */
function removeButton(person, close, redraw) {
  const btn = h("button.btn.quiet.remove", { type: "button" }, "Person entfernen");
  let armed = false;

  btn.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      btn.textContent = `„${person.name}“ wirklich entfernen?`;
      btn.classList.add("armed");
      return;
    }
    btn.disabled = true;
    try {
      await api.deletePerson(person.id);
      await reloadRoster();
      close();
      redraw();
      toast(`„${person.name}“ ist entfernt.`);
    } catch (err) {
      btn.disabled = false;
      toast(personError(err, "Entfernen"));
    }
  });
  return btn;
}

/** Refetch the roster and drop the deck: who is along decides which cards are dealt. */
async function reloadRoster() {
  invalidatePeople();
  await people({ force: true });
  invalidateDeck();
}

/**
 * The server answers in English; the family reads German.
 *
 * Every case is mapped by status rather than passed through, so a message written for a
 * developer never lands in front of somebody trying to add their mother-in-law.
 */
function personError(err, what) {
  if (err?.offline) {
    return "Ohne Internet geht das gerade nicht.";
  }
  if (err?.status === 409) {
    // 409 covers deleting the last resident adult and demoting one — to a child, or to a
    // guest. All three leave a household with no grown-up in it, and the app would then be
    // planning a Saturday for nobody who can drive.
    return "Eine erwachsene Person muss im Haushalt bleiben, sonst weiß die App nicht, für wen sie suchen soll.";
  }
  if (err?.status === 404) {
    return "Diese Person gibt es nicht mehr. Vielleicht hat sie jemand anders schon entfernt.";
  }
  if (err?.status === 400) {
    return "Das hat nicht geklappt. Prüft den Namen und das Alter.";
  }
  return `${what} hat nicht geklappt. Versuch es in ein paar Minuten noch einmal.`;
}

/**
 * The payoff tags, from the server.
 *
 * `/api/meta` is the source of truth for which payoffs exist and what they are called, so a
 * renamed one needs no front-end edit. The built-in list stands in only when meta cannot be
 * reached at all — the same fallback `payoffLabel` already uses.
 */
async function payoffTags() {
  try {
    const m = await meta();
    const payoff = (m.tags || []).filter((t) => t.kind === "payoff" && t.key);
    if (payoff.length) return payoff.map((t) => ({ key: t.key, label: t.label || payoffLabel(t.key) }));
  } catch {
    // fall through to the built-in labels
  }
  return Object.keys(PAYOFF_LABELS).map((key) => ({ key, label: payoffLabel(key) }));
}
