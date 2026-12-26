/**
 * DETAIL — the sheet where the product has to be honest.
 *
 * Known facts sit in a fixed grid. Unknown ones become "Offene Fragen" in dashed frames
 * with one-tap answers, so a place with eight gaps reads as eight things worth finding out
 * rather than eight broken rows (ADR 0002). Nothing here is greyed out and nothing looks
 * like a loading failure, because nothing is failing: nobody has looked yet.
 */

import * as api from "./api.js";
import { failText } from "./api.js";
import { creditLine, markLine, picture, tagChips } from "./cards.js";
import {
  answeredAdmission, backLine, DISCARD_REASONS, areaName, driveMinutes, evidence, factRows, featureDistance,
  household, humanDate, mapillaryAt, mapsSearch, navTarget, nearbyFeatures, OPEN_INTRO, placeLine, ringLabel, stars,
  summaryLine, todayKey, warning,
} from "./format.js";
import { accountToast, savedText } from "./guest-ui.js";
import { listPickerSheet } from "./listen.js";
import { placeUrl, shareButton } from "./share.js";
import { photoButton } from "./upload.js";
import {
  detail as loadDetail, deviceMayUi, isDevice, isFavourite, meta, people, placeChanged, setFavourite, setup, skipFact,
  skippedFacts,
} from "./state.js";
import { armedButton, clear, failBlock, h, keepFocus, loadingBlock, openSheet, pageTitle, section, stateBlock, toast } from "./ui.js";

const imageIndex = new Map();
/** Places whose open questions were unfolded here. */
const allQuestions = new Set();
/** How many are asked of somebody who has not said they were there. */
const QUESTIONS_SHOWN = 2;

export async function renderDetail(root, slug, ctx) {
  clear(root).append(loadingBlock(3));

  let outing;
  try {
    // The rating sheet pre-fills "Wer war dabei" from the roster, and this page is reachable
    // straight from a link, so the roster is settled before anything is drawn. Cached after
    // the first call, and it never rejects.
    [outing] = await Promise.all([loadDetail(slug), people()]);
  } catch (err) {
    const back = h("button.btn", { type: "button", onclick: () => ctx.back() }, "Zurück");
    clear(root).append(err.status === 404
      ? stateBlock("Diesen Ort gibt es nicht.", "Vielleicht wurde er ausgeblendet oder umbenannt.", back)
      : failBlock(err, "Für diese Seite braucht ihr Internet.", back,
        h("button.btn", { type: "button", onclick: () => renderDetail(root, slug, ctx) }, "Nochmal")));
    return;
  }

  if (root.isConnected) pageTitle(outing.name);
  api.recordInteraction("opened", [`o${outing.id}`]);
  draw(root, outing, ctx);
}

/**
 * `keepScroll` matters more than it looks: answering eight questions in a row means eight
 * redraws, and throwing the page back to the top after each one would make the thing
 * unusable exactly where it is meant to be easiest.
 */
function draw(root, outing, ctx, { keepScroll = false } = {}) {
  const scrollTop = root.scrollTop;
  const { known, open } = factRows(outing, skippedFacts(outing.id));
  const skipped = skippedFacts(outing.id);
  // Ten question boxes push everything below them off the page, and only somebody who was
  // there knows the answers: all of them once a visit is entered, two until then.
  const asked = outing.visitLog?.length || allQuestions.has(outing.id) ? open : open.slice(0, QUESTIONS_SHOWN);
  const sum = summaryLine(outing);
  const warn = warning(outing);
  const ev = evidence(outing);
  const nav = navTarget(outing);

  const body = h("div.body",
    h(sum.real ? "p.lede" : "p.lede.absent", { style: "margin:0" }, sum.text),

    h("div.wrap", ...tagChips(outing), h("span.mono", { style: `align-self:center;color:var(--${ev.tone === "warn" ? "warn" : "ink3"})` }, ev.text)),

    h("div.pagelinks",
      h("a.btn", { href: nav.url, target: "_blank", rel: "noopener noreferrer" },
        nav.short, nav.note ? h("span.mono.dim", nav.note) : null),
      shareButton(outing.name, placeUrl(outing))),

    // Look at the place elsewhere: Google's photographs and reviews, Mapillary's street view.
    // One group, so the two quiet links read as a pair rather than two separate sections.
    //
    // NOT ON A PAIRED DEVICE. The wall tablet shows this page inside ha-haushalt's kiosk panel,
    // and the household rule there is that the tablet stays on the panel: a link that opens
    // Google Maps or Mapillary leaves it stranded in another app. The Navi button above is the
    // one agreed exception. This is not a `deviceMayUi` control because those are defined by the
    // API routes they call, and an outbound link calls none.
    isDevice() ? null : h("div", { style: "display:flex;flex-direction:column;align-items:flex-start;gap:var(--sp-1)" },
      h("a.btn.quiet", {
        href: mapsSearch(outing), target: "_blank", rel: "noopener noreferrer",
        style: "text-decoration:none",
      }, "Fotos & Bewertungen auf Google Maps ↗"),

      mapillaryAt(outing) ? h("a.btn.quiet", {
        href: mapillaryAt(outing), target: "_blank", rel: "noopener noreferrer",
        style: "text-decoration:none",
      }, "Straßenansicht auf Mapillary ↗") : null,

      // The family's own picture of the place, for everyone (upload.js). Signed-in Google
      // accounts only: it settles to nothing for a guest, and this group is absent on a tablet.
      photoButton(outing)),

    warn ? h(`div.warn.${warn.cls}`, h("span.kicker", warn.kicker), h("p", warn.text)) : null,

    fallbackPanel(outing, ctx),

    section("Was wir wissen", null,
      h("dl.factgrid", { style: "margin:0" }, ...known.map((k) => h("div",
        h("dt", k.label),
        h("dd", k.href ? h("a", { href: k.href, target: "_blank", rel: "noopener noreferrer" }, `${k.value} ↗`) : k.value),
        k.byUs ? h("div.byus", "von uns geprüft") : null)))),

    section("Wisst ihr mehr?", null,
      // The intro asks for answers; a device has no answer buttons, so it is not asked.
      deviceMayUi("answerFact") ? h("p.note", { style: "margin:0 0 4px" }, OPEN_INTRO) : null,
      open.length
        ? h("div.stack-v", { style: "gap:var(--sp-5)" }, ...asked.map((def) => questionRow(root, outing, def, ctx)))
        : h("p.note", { style: "margin:0" }, "Nichts mehr offen. Ihr wisst über diesen Ort mehr als das Internet."),
      open.length > asked.length
        ? h("button.btn.quiet", {
          type: "button",
          style: "align-self:flex-start",
          onclick: () => { allQuestions.add(outing.id); draw(root, outing, ctx, { keepScroll: true }); },
        }, `Weitere Fragen (${open.length - asked.length})`)
        : null,
      skipped.length
        ? h("button.btn.quiet", {
          type: "button",
          style: "align-self:flex-start",
          onclick: () => { for (const f of skipped) skipFact(outing.id, f, false); draw(root, outing, ctx, { keepScroll: true }); },
        }, `${skipped.length} übersprungen · wieder zeigen`)
        : null),

    nearbySection(outing),
    visitsSection(root, outing, ctx),
    sourcesSection(outing),

    // Not on a paired device: a permanent decision is not one for whoever walks past the tablet.
    deviceMayUi("discard")
      ? h("button.btn.quiet", {
        type: "button",
        style: "align-self:flex-start;text-decoration:underline",
        onclick: () => discardSheet(root, outing, ctx),
      }, "Für immer ausblenden …")
      : null,
    mistakeLink(outing));

  const page = h("div.detail",
    hero(outing, ctx),
    body,
    footer(root, outing, ctx));

  clear(root).append(page);
  root.scrollTop = keepScroll ? scrollTop : 0;
}

/**
 * "Stimmt etwas nicht?": a mail to whoever runs this server, where they gave an address for it. It
 * says which place and nothing else. The address comes in two parts and is put together only in
 * the tap, so that nothing collecting addresses from pages finds it.
 */
function mistakeLink(outing) {
  if (isDevice()) return null;
  const link = h("button.btn.quiet", {
    type: "button", hidden: true, style: "align-self:flex-start;text-decoration:underline",
  }, "Stimmt etwas nicht?");
  meta().then(({ contact }) => {
    if (!Array.isArray(contact) || contact.length !== 2) return;
    link.hidden = false;
    link.addEventListener("click", () => { location.href = mailAbout(outing, contact); });
  }, () => {});
  return link;
}

const mailAbout = (outing, contact) =>
  `mailto:${contact.join("@")}?subject=${encodeURIComponent(`${outing.name} ${placeUrl(outing)}`)}`;

// ── hero ──────────────────────────────────────────────────────────────────────────

function hero(outing, ctx) {
  const index = imageIndex.get(outing.id) || 0;
  const { layer, shot, count } = picture(outing, { index });
  const min = driveMinutes(outing);

  // "Wildschweingehege" tells nobody anything; "Eninger Weide · Wildschweingehege" says
  // where the family will actually be standing. The area is the most specific thing we know
  // about the location, so it leads — and it displaces the proximity ring, which is the
  // vaguest and is anyway redundant next to an exact drive time.
  const area = areaName(outing);
  const meta = [area, placeLine(outing), min === null ? null : `${min} Min`, area || min !== null ? null : ringLabel(outing)]
    .filter(Boolean).join(" · ");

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
      h("div.meta", meta),
      h("h1", outing.name),
      // Inside the caption, so a long author wraps and pushes the title up instead of being
      // cut to an ellipsis: the sheet is where the whole credit is readable.
      credit));

  if (count > 1) {
    el.style.cursor = "pointer";
    onTap(el, (e) => {
      if (e.target.closest("button, a")) return;
      imageIndex.set(outing.id, (index + 1) % count);
      el.replaceWith(hero(outing, ctx));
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


// ── the safety net ────────────────────────────────────────────────────────────────

/**
 * The fallback, given its own panel rather than a line in a table.
 *
 * It is what makes betting on an unknown place cheap: the worst case is a short detour to
 * somewhere the family already rated. When there is none, because nowhere has been rated yet,
 * there is no panel either.
 */
function fallbackPanel(outing, ctx) {
  const fb = outing.fallback;
  if (!fb) return null;
  return h("div.panel", { style: "display:flex;gap:var(--sp-10);align-items:center" },
    h("div", { style: "flex:1;min-width:0" },
      h("div.kicker", { style: "margin-bottom:4px" }, "Plan B in der Nähe"),
      h("div", { style: "font-size:var(--fs-md);font-weight:600" }, fb.name),
      h("div.note", { style: "margin:0" },
        [fb.detour_km ? `${String(fb.detour_km).replace(".", ",")} km Umweg` : null,
          fb.drive_minutes === null || fb.drive_minutes === undefined ? null : `${fb.drive_minutes} Min ab Eningen`]
          .filter(Boolean).join(" · "))),
    h("button.chip.sm", { type: "button", onclick: () => ctx.navigate(`#/ort/${fb.slug}`) }, "Ansehen"));
}

// ── offene Fragen ─────────────────────────────────────────────────────────────────

function questionRow(root, outing, def, ctx) {
  // A paired device may read the open questions but not answer them: an answer is a `human`
  // fact, and the tablet in the hall is nobody in particular.
  if (!deviceMayUi("answerFact")) {
    return h(`div.q${def.key ? ".key" : ""}`, h("span.lbl", def.ask, def.why ? h("small", def.why) : null));
  }
  const buttons = def.options.map(([label, value]) => h("button", {
    type: "button",
    onclick: () => answer(root, outing, def, value, ctx),
  }, label));

  buttons.push(h("button", {
    type: "button",
    title: "Bleibt unbekannt",
    onclick: () => { skipFact(outing.id, def.field); draw(root, outing, ctx, { keepScroll: true }); },
  }, "Weiß nicht"));

  return h(`div.q${def.key ? ".key" : ""}`,
    h("span.lbl", def.ask, def.why ? h("small", def.why) : null),
    h("div.opts", ...buttons));
}

/**
 * Answering writes a `human` fact — the highest authority in the database, and the only way
 * these fields ever get filled.
 *
 * Every answer is one tap, and every answer is takeable back in one tap, because a mistyped
 * fact is indistinguishable from a verified one afterwards. "Weiß nicht" writes nothing at
 * all: unknown is the correct value, not a value to record.
 */
async function answer(root, outing, def, value, ctx) {
  try {
    const res = await api.patchFacts(outing.id, { [def.field]: value });
    // Another answer was given while this one hung: that one is on the page.
    if (res?.superseded) return;
    if (Array.isArray(res?.updated) && !res.updated.includes(def.field)) {
      toast(`„${def.label}“ wurde nicht gespeichert.`);
      return;
    }

    placeChanged(outing.id, { kind: "facts", queued: res?.queued === true });
    const fresh = await afterWrite(outing, res, withFact(outing, def, value));
    draw(root, fresh, ctx, { keepScroll: true });

    if (res?.signIn) {
      accountToast("Gemerkt. Melde dich wieder an, dann wird es gespeichert.");
      return;
    }
    toast(res?.queued
      ? "Gemerkt. Wird gespeichert, sobald ihr Internet habt."
      : savedText(), {
      label: "Rückgängig",
      run: () => undoAnswer(root, fresh, def, ctx),
    });
  } catch (err) {
    toast(failText(err));
  }
}

const withFact = (outing, def, value) => ({
  ...outing,
  // Taken back, nobody here can say what the server would make of the place without it.
  ...(def.field === "cost_note" ? { admission: answeredAdmission({ cost_note: value }) ?? "unknown" } : {}),
  facts: { ...outing.facts, [def.field]: value },
  field_layers: { ...outing.field_layers, [def.field]: "human" },
});

/**
 * The place as it is after a write. The write itself went well, here or into the outbox, so a
 * page that cannot be fetched again right now must not turn into an error: then `known`
 * stands in, the page as it was plus what was just entered.
 */
async function afterWrite(outing, res, known) {
  if (res?.queued) return known;
  try {
    return await loadDetail(outing.slug || outing.id, { force: true });
  } catch {
    return known;
  }
}

async function undoAnswer(root, outing, def, ctx) {
  try {
    const res = await api.patchFacts(outing.id, { [def.field]: null });
    if (res?.superseded) return;
    placeChanged(outing.id, { kind: "facts", queued: res?.queued === true });
    const fresh = await afterWrite(outing, res, withFact(outing, def, null));
    const stillSet = fresh.facts?.[def.field] !== null && fresh.facts?.[def.field] !== undefined;
    draw(root, fresh, ctx, { keepScroll: true });
    toast(stillSet
      ? `„${def.label}“ konnte nicht zurückgenommen werden.`
      : `„${def.label}“ ist wieder offen.`);
  } catch (err) {
    toast(failText(err, "Zurücknehmen ging nicht"));
  }
}

// ── sections ──────────────────────────────────────────────────────────────────────

function nearbySection(outing) {
  const rows = nearbyFeatures(outing);
  if (!rows.length) return null;
  return section("In der Nähe", null,
    // No slice here any more: `nearbyFeatures` caps the list itself and says out loud what
    // it left off, so this used to truncate a truncated list and print nothing about it.
    h("div.wrap", ...rows.map((row) => {
      const far = featureDistance(row);
      // The trailing "N weitere Punkte" is a count of what did not fit, not a place you can
      // walk to, so `.rest` dims the whole chip to read as the end of the list. The colour
      // lives in app.css because `.chipline span` outranks anything set on the chip here.
      return h(`span.chipline${row.rest ? ".rest" : ""}`,
        h("span", { style: "font-size:var(--fs-sm)" }, row.label),
        far ? h("span", far) : null);
    })));
}

function visitsSection(root, outing, ctx) {
  const log = outing.visitLog || [];
  return section("Unsere Besuche", log.length ? `${log.length}×` : null,
    log.length
      ? h("div.stack-v", { style: "gap:var(--sp-7)" }, ...log.map((v) => {
        let ages = null;
        try { ages = v.kids_ages ? JSON.parse(v.kids_ages) : null; } catch { ages = null; }
        // Older entries hold a null for a child whose birth year was not known.
        if (Array.isArray(ages)) ages = ages.filter((age) => typeof age === "number");
        const meta = [
          Array.isArray(ages) && ages.length ? `Kinder ${ages.join(" · ")}` : null,
          v.weather,
        ].filter(Boolean).join(" · ");
        return h("div.visit",
          h("div.spread",
            h("span.mono.muted", humanDate(v.visited_on)),
            v.rating ? h("span.stars", stars(v.rating)) : h("span.mono.dim", "ohne Bewertung")),
          v.note ? h("p", v.note) : null,
          meta ? h("div.kicker", { style: "margin-top:6px" }, meta) : null,
          markLine(v),
          (v.id || v.clientRef) && deviceMayUi("deleteVisit")
            ? armedButton("Löschen", "Wirklich löschen?", null, () => takeBack(root, outing, v, ctx), "linkbtn")
            : null);
      }))
      : h("div.panel.dashed", { style: "border-radius:12px" },
        h("p.note", { style: "margin:0" },
          "Hier wart ihr noch nicht.")));
}

/** Removes one visit, from its own button or from the toast right after it was entered. */
async function takeBack(root, outing, visit, ctx, here = location.hash) {
  try {
    const res = await api.removeVisit({ ...visit, outingId: outing.id });
    placeChanged(outing.id, { kind: "unvisited", clientRef: visit.clientRef ?? null, queued: res?.queued === true });
    toast(res?.queued ? "Besuch gelöscht. Wird übertragen, sobald ihr Internet habt." : "Besuch gelöscht.");
    const isIt = (v) => (visit.id ? v.id === visit.id : v.clientRef === visit.clientRef);
    const fresh = await afterWrite(outing, res, { ...outing, visitLog: (outing.visitLog || []).filter((v) => !isIt(v)) });
    // The toast outlives the page it was made on.
    if (location.hash === here) draw(root, fresh, ctx, { keepScroll: true });
  } catch (err) {
    toast(err.offline || err.timeout ? "Dafür braucht ihr Internet." : failText(err, "Löschen ging nicht"));
  }
}

function sourcesSection(outing) {
  const sources = outing.sources || [];
  if (!sources.length) {
    return section("Quellen", null,
      h("p.note", { style: "margin:0" },
        "Diesen Ort kennen wir nur von der Landkarte (OpenStreetMap)."));
  }
  return section("Quellen", null,
    h("div.stack-v", { style: "gap:var(--sp-4)" }, ...sources.slice(0, 8).map((src) => {
      const by = src.attribution?.replace(/ contributors\b/, "-Mitwirkende");
      const label = src.title || by || src.source_kind;
      const licence = [src.licence, by && src.title ? by : null].filter(Boolean).join(" · ");
      return h("div.note", { style: "margin:0" },
        src.url
          ? h("a", { href: src.url, target: "_blank", rel: "noopener noreferrer" }, label)
          : label,
        licence ? ` · ${licence}` : "");
    })));
}

// ── footer actions ────────────────────────────────────────────────────────────────

function footer(root, outing, ctx) {
  let on = false;
  const star = h("button.fav", { type: "button", "aria-label": "Favorit", title: "Favorit" });
  const drawStar = () => {
    star.classList.toggle("on", on);
    star.textContent = on ? "★" : "☆";
    star.setAttribute("aria-pressed", on ? "true" : "false");
  };
  drawStar();

  // A tap can come before the answer: it waits for it, so it always turns the star over and
  // never "adds" a place that is on the list already.
  const known = isFavourite(outing).then((yes) => { on = yes; drawStar(); }, () => {
    star.title = "Ob das ein Favorit ist, ließ sich gerade nicht laden";
  });
  star.addEventListener("click", async () => {
    star.disabled = true;
    await known;
    try {
      await setFavourite(outing, !on);
      on = !on;
      drawStar();
      toast(on ? "Gemerkt. Steht unter Listen." : "Nicht mehr gemerkt.");
    } catch (err) {
      toast(err.offline ? "Ohne Verbindung geht das nicht." : failText(err));
    } finally {
      star.disabled = false;
    }
  });

  return h("div.foot",
    h("button.btn.primary", { type: "button", onclick: () => ratingSheet(root, outing, ctx) }, "Wir waren da"),
    star,
    h("button.btn", { type: "button", onclick: () => listPickerSheet(outing) }, "In Liste"));
}

// ── "Wir waren da" ────────────────────────────────────────────────────────────────

/**
 * Rating is the opposite of discarding: as cheap as it can be made.
 *
 * It is the most valuable data in the system and the only thing that makes the app smarter
 * over time, so it is two taps, the children's ages come pre-filled from the household, and
 * it saves without a signal.
 */
const FIRST_DAY = "2000-01-01";

function ratingSheet(root, outing, ctx) {
  openSheet("Wie war's?", (close) => {
    let rating = 0;

    const other = h("input", { type: "date", min: FIRST_DAY, max: todayKey(), "aria-label": "Tag des Besuchs", hidden: true });
    const days = [["Heute", () => todayKey()], ["Gestern", () => { const d = new Date(); d.setDate(d.getDate() - 1); return todayKey(d); }], ["anderer Tag", () => other.value]];
    let day = days[0][1];
    const dayRow = h("div.wrap", ...days.map(([label, pick]) => h("button.chip", {
      type: "button",
      "aria-pressed": pick === day ? "true" : "false",
      onclick: (e) => {
        day = pick;
        for (const chip of dayRow.children) chip.setAttribute("aria-pressed", chip === e.currentTarget ? "true" : "false");
        other.hidden = label !== "anderer Tag";
      },
    }, label)));

    /**
     * Who was along, pre-filled but editable.
     *
     * This used to render `setup.present` as dead text. The two are not the same fact:
     * `setup.present` is "who is coming today", the filter that decides which cards appear,
     * and this is "who was actually there", a permanent line in the only table in the system
     * that cannot be re-derived. Ben goes to a friend's, Oma takes Carla for the afternoon,
     * and the trip happens anyway — with the old sheet the only way to record that was to go
     * back to Einstellen and change the deck, which is the wrong lever and loses the deck.
     *
     * So the selection is local to this sheet and never writes back to `setup`.
     */
    const allKids = household().filter((p) => !p.adult);
    const present = new Set(allKids.filter((k) => setup.present.includes(k.id)).map((k) => k.id));
    // A child without a birth year was along all the same, but has no age to put on record.
    // Ages are for the year of the visit, which "anderer Tag" may put in an earlier one.
    const kidsAges = () => {
      const yearsAgo = Number(todayKey().slice(0, 4)) - Number(day().slice(0, 4));
      return allKids.filter((k) => present.has(k.id) && typeof k.age === "number").map((k) => k.age - yearsAgo).filter((age) => age >= 0);
    };

    const whoRow = h("div.wrap");
    // Empty is a real answer — adults scouting a place is a visit worth recording — so it is
    // stated rather than left looking like nothing has been chosen yet.
    const whoNote = h("p.note", { style: "margin:0" });
    const drawWho = () => {
      clear(whoRow).append(...allKids.map((k) => h("button.chip", {
        type: "button",
        "aria-pressed": present.has(k.id) ? "true" : "false",
        onclick: () => {
          if (present.has(k.id)) present.delete(k.id);
          else present.add(k.id);
          keepFocus(whoRow, drawWho);
        },
      }, typeof k.age === "number" ? `${k.name}, ${k.age}` : k.name)));
      whoNote.textContent = present.size ? "" : "Ohne Kinder, wird so eingetragen.";
      whoNote.hidden = present.size > 0;
    };
    drawWho();

    const dots = h("div.rating", ...[1, 2, 3, 4, 5].map((n) => h("button", {
      type: "button",
      "aria-label": `${n} von 5`,
      "aria-pressed": "false",
      onclick: () => {
        rating = n;
        for (const b of dots.children) {
          b.classList.toggle("on", Number(b.textContent) <= n);
          b.setAttribute("aria-pressed", Number(b.textContent) === n ? "true" : "false");
        }
      },
    }, String(n))));

    const weather = h("input", { type: "text", placeholder: "Wetter, z. B. 11°, trocken (muss nicht sein)", "aria-label": "Wetter" });
    const note = h("textarea", { placeholder: "Notiz für später: was ihr in zwei Jahren noch wissen wollt", "aria-label": "Notiz" });

    const saveBtn = h("button.btn.primary", {
      type: "button",
      onclick: async () => {
        const visitedOn = day();
        // A date field can be left empty, and typed past its `min` and `max`.
        if (!visitedOn || visitedOn < FIRST_DAY || visitedOn > todayKey()) {
          toast(visitedOn > todayKey() ? "Dieser Tag kommt erst noch." : "An welchem Tag wart ihr da?");
          return;
        }
        saveBtn.disabled = true;
        try {
          const visit = {
            visitedOn,
            rating: rating || null,
            weather: weather.value.trim() || null,
            note: note.value.trim() || null,
          };
          const res = await api.addVisit({ outingId: outing.id, kidsAges: kidsAges(), ...visit });
          close();
          const here = location.hash;
          let fresh = outing;
          const entry = { id: res.id, clientRef: res.clientRef, visited_on: visitedOn, kids_ages: JSON.stringify(kidsAges()), ...visit };
          if (res.signIn) accountToast("Besuch gemerkt. Melde dich wieder an, dann wird er gespeichert.");
          else toast(res.queued
            ? "Besuch gemerkt. Wird gespeichert, sobald ihr Internet habt."
            : "Besuch gespeichert.",
          deviceMayUi("deleteVisit") ? { label: "Rückgängig", run: () => takeBack(root, fresh, entry, ctx, here) } : null, 8000);
          placeChanged(outing.id, { kind: "visited", on: visitedOn, clientRef: res.clientRef, queued: res.queued === true });
          fresh = await afterWrite(outing, res, {
            ...outing,
            visitLog: [entry, ...(outing.visitLog || [])].sort((a, b) => b.visited_on.localeCompare(a.visited_on)),
          });
          if (location.hash === here) draw(root, fresh, ctx);
        } catch (err) {
          saveBtn.disabled = false;
          toast(failText(err));
        }
      },
    }, "Eintragen");

    return [
      h("p.note", { style: "margin:0" }, outing.name),
      h("div.stack-v", { style: "gap:var(--sp-7)" }, dayRow, other),
      section("Wie hat es euch gefallen?", "1 = gar nicht, 5 = sehr", dots),
      allKids.length
        ? section("Wer war dabei?", "vorbelegt · antippen, wenn es anders war", whoRow, whoNote)
        : deviceMayUi("settings")
          ? h("p.note", { style: "margin:0" }, "Wer dabei war, könnt ihr unter Einstellungen eintragen.")
          : null,
      weather,
      note,
      saveBtn,
      // A guest's visit stays in this browser: nothing is sent later.
      api.guestSession()
        ? null
        : h("p.kicker", { style: "margin:0;text-align:center;letter-spacing:.06em" }, "Geht auch ohne Internet, wird dann später gespeichert"),
    ];
  });
}

// ── "Für immer ausblenden" ────────────────────────────────────────────────────────

/** The undo in the toast after hiding a place. */
async function showAgain(outing) {
  try {
    const res = await api.undiscard(outing.id);
    placeChanged(outing.id, { kind: "back" });
    toast(backLine(outing.name, res));
  } catch (err) {
    toast(failText(err, "Zurückholen ging nicht"));
  }
}

/**
 * The permanent discard: two gestures and a reason, on purpose (ADR 0004, §7a of the brief).
 *
 * A flick of the thumb must never erase one of the six hundred spots the whole system
 * exists to find, so the fast path is a snooze and this one is deliberately slow. It can be
 * taken back like everything else: from the toast right away, under Listen at any time.
 */
function discardSheet(root, outing, ctx) {
  openSheet("Für immer ausblenden", (close) => {
    let reason = null;
    const confirm = h("button.btn", { type: "button", disabled: true }, "Grund wählen");

    const chips = DISCARD_REASONS.map(([key, label]) => h("button.chip", {
      type: "button",
      "aria-pressed": "false",
      onclick: (e) => {
        reason = key;
        for (const c of chips) c.setAttribute("aria-pressed", "false");
        e.currentTarget.setAttribute("aria-pressed", "true");
        confirm.disabled = false;
        confirm.textContent = "Ausblenden";
        confirm.classList.add("danger");
      },
    }, label));

    confirm.addEventListener("click", async () => {
      if (!reason) return;
      confirm.disabled = true;
      try {
        await api.discard(outing.id, reason);
        placeChanged(outing.id, { kind: "hidden" });
        close();
        toast(`„${outing.name}“ ist ausgeblendet.`, { label: "Rückgängig", run: () => showAgain(outing) });
        ctx.back();
      } catch (err) {
        confirm.disabled = false;
        toast(failText(err));
      }
    });

    return [
      h("p.note", { style: "margin:0" },
        "Das ist kein „Nicht heute“. Der Ort verschwindet aus Vorschlägen, Karte und Suche. "
        + "Ein Grund gehört dazu, damit ihr in drei Jahren noch wisst, warum."),
      h("div.wrap", ...chips),
      h("p.note", { style: "margin:0" }, "Ihr könnt den Ort unter Listen wieder zurückholen."),
      h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:var(--sp-7)" },
        h("button.btn", { type: "button", onclick: close }, "Abbrechen"),
        confirm),
    ];
  });
}
