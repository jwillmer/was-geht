/**
 * VERANSTALTER — every Termin from one organiser.
 *
 * Three surfaces, all of them the same idea seen from a different distance: a way in above
 * the calendar, an A–Z list of everyone who publishes anything within the hour, and a line
 * on an event's own sheet that gets you from "this Sunday at the Freilichtmuseum" to "what
 * else does the Freilichtmuseum do".
 *
 * WHERE THE NAMES COME FROM, because it is the whole reason this is trustworthy. Not from
 * `event.organizer` — that column holds 390 distinct strings across 511 rows and most of
 * them are sentences. The server derives the organiser from the CALENDAR the row was
 * harvested off: a town's own feed is that Gemeinde, and a curated venue row names the
 * museum. See `src/core/hosts.ts`. Two of the four kinds therefore have no rows at all yet,
 * and the interface is built to render them the day one lands rather than to pretend.
 *
 * ORGANISERS WITH NOTHING ON ARE STILL LISTED, and their line reads `zurzeit nichts`. The
 * list answers "who is out there", which does not change with the weather; a list that
 * silently shrank to the fourteen towns having a good month would make the region look
 * emptier than it is and would hide the fact that we do read that town's calendar.
 */

import * as api from "./api.js";
import { h, openScreen, s } from "./ui.js";

/**
 * The four kinds, as a fallback.
 *
 * The server sends its own list with every `/api/hosts` answer and that one wins — the same
 * arrangement as the payoff labels, so renaming a kind is a server edit rather than a
 * front-end one. These are here so a sheet opened before any host list was fetched still
 * draws the right colour beside the right word.
 */
const BUILT_IN = [
  { id: "gemeinde", label: "Gemeinde & Stadt", plural: "Gemeinden und Städte", colour: "var(--water)" },
  { id: "verein", label: "Verein", plural: "Vereine", colour: "var(--moss)" },
  { id: "museum", label: "Museum & Schauort", plural: "Museen und Schauorte", colour: "var(--cave)" },
  { id: "hof", label: "Hof & Laden", plural: "Höfe und Läden", colour: "var(--ochre)" },
];

let kinds = BUILT_IN;

/** Take the server's kind table when one arrives. Ignores an empty or malformed answer. */
export function learnHostKinds(fromServer) {
  if (Array.isArray(fromServer) && fromServer.length) kinds = fromServer;
}

const kindOf = (id) => kinds.find((k) => k.id === id) || null;

export const hostKindLabel = (kind) => kindOf(kind)?.label || "Veranstalter";
const hostColour = (kind) => kindOf(kind)?.colour || "var(--line2)";

const dot = (kind) => h("span.dot", { style: `background:${hostColour(kind)}` });

const searchIcon = (size = 17) => s("svg", {
  width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  "stroke-width": 1.7, "stroke-linecap": "round", "aria-hidden": "true",
},
s("circle", { cx: "10.6", cy: "10.6", r: "6.4" }),
s("path", { d: "m15.4 15.4 4 4" }));

/** `#/termine?host=museum:3984` — a real link, so the back button and a shared URL both work. */
export const hostHash = (id) => `#/termine?host=${encodeURIComponent(id)}`;

/**
 * Matching a typed name, which needs BOTH ways of writing a German umlaut.
 *
 * The server sends `sort_key`, the name with its umlauts written out — `Öpfingen` as
 * `oepfingen`. That is the right rule for SORTING, and it is only half the rule for typing:
 * somebody looking for Öpfingen on a phone types `öpfingen` if they reach for the key,
 * `oepfingen` if they were taught to, and `opfingen` if they are in a hurry. All three have
 * to land on the row. So a name is kept in two shapes and a hit in either counts.
 *
 * Done here rather than by asking the server per keystroke: 64 names is not a query. And a
 * fold that is slightly wrong here costs a missed hit rather than a wrong answer — the rule
 * that decides which SECTION a name is filed under lives on the server, where it is tested.
 */
const spelled = (raw) => raw
  .toLowerCase()
  .replaceAll("ä", "ae").replaceAll("ö", "oe").replaceAll("ü", "ue").replaceAll("ß", "ss")
  .normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const bare = (raw) => raw
  .toLowerCase()
  .normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const matches = (host, query) => {
  if (!query) return true;
  return host.sort_key.includes(spelled(query))
    || bare(host.name).includes(bare(query))
    || host.name.toLowerCase().includes(query.toLowerCase());
};

// ── the way in, above the calendar ────────────────────────────────────────────────

/**
 * The control that sits between the calendar's opening paragraph and its first day.
 *
 * Two states in one row, which is why it is a button and not a link: with no organiser
 * chosen it is a search field that has not been opened yet, and with one chosen it is the
 * name of whoever is being shown, still tappable to change. The dot carries the kind's
 * colour in both states — grey when nothing is chosen, because a coloured dot with no kind
 * behind it would be decoration pretending to be information.
 */
export function hostPicker({ host, total, onOpen }) {
  const sub = host
    ? `${host.count_label} · antippen zum Wechseln`
    : `${total} Veranstalter durchsuchen`;

  return h("button.hostrow.hostpick", {
    type: "button",
    onclick: onOpen,
    "aria-label": host ? `Veranstalter: ${host.name}` : "Veranstalter suchen",
  },
  dot(host?.kind),
  h("div.nm",
    h("b", host ? host.name : "Veranstalter suchen"),
    h("span", sub)),
  h("span.go", searchIcon()));
}

// ── the A–Z list ──────────────────────────────────────────────────────────────────

/** One organiser in the list. A quiet one is dimmed rather than dropped. */
function hostRow(host, { current, onPick }) {
  const on = host.id === current;
  return h(`button.hostrow${host.events === 0 ? ".quiet" : ""}${on ? ".on" : ""}`, {
    type: "button",
    onclick: () => onPick(host),
  },
  dot(host.kind),
  h("div.nm",
    h("b", host.name),
    h("span", `${hostKindLabel(host.kind)} · ${host.count_label}`)),
  on ? h("span.go.mono", "✓") : null);
}

/**
 * `Alle Veranstalter`: the whole region, A to Z, with a name field over it.
 *
 * The sections come off the server, one uppercase letter per row, already in order — so this
 * groups consecutive rows and knows nothing about where `Öpfingen` belongs. That rule lives
 * in `src/core/hosts.ts` where it is tested; a second copy of it on the phone is how the two
 * would come to disagree.
 *
 * A screen rather than a bottom sheet, for the reason `openScreen` gives: this is a list you
 * scroll, not one decision made in three seconds.
 */
export function openHostScreen(ctx, { filter = {}, current = null } = {}) {
  const sub = h("span", "wird geladen …");
  const list = h("div.hostlist");
  const field = h("input", {
    type: "search",
    placeholder: "Name eintippen — Gemeinde, Verein, Museum …",
    "aria-label": "Veranstalter suchen",
    autocomplete: "off",
    autocorrect: "off",
    spellcheck: "false",
  });

  let hosts = [];
  let counts = { total: 0, events: 0 };

  const onPick = (host) => {
    close();
    ctx.navigate(hostHash(host.id));
  };

  const draw = () => {
    const query = field.value.trim();
    const hits = hosts.filter((host) => matches(host, query));

    sub.textContent = query
      ? `${hits.length} ${hits.length === 1 ? "Treffer" : "Treffer"} für „${query}“`
      : `${counts.total} Veranstalter im Umkreis · ${counts.events} Termine in vier Wochen`;

    if (hits.length === 0) {
      list.replaceChildren(h("div.hostempty",
        "Kein Veranstalter mit diesem Namen. Vielleicht steht er unter der Gemeinde — oder "
        + "er hat in den nächsten vier Wochen nichts angesetzt."));
      return;
    }

    const rows = [];
    let letter = null;
    for (const host of hits) {
      if (host.letter !== letter) {
        letter = host.letter;
        rows.push(h("div.hostletter", letter));
      }
      rows.push(hostRow(host, { current, onPick }));
    }
    list.replaceChildren(...rows);
  };

  field.addEventListener("input", draw);

  const close = openScreen("Alle Veranstalter", () => [
    h("div.hostsearch", searchIcon(), field),
    list,
  ], { sub });

  list.replaceChildren(h("div.skel", { style: "height:56px;width:100%" }));

  const load = () => api.listHosts(filter).then((data) => {
    learnHostKinds(data.kinds);
    hosts = data.items;
    counts = { total: data.total, events: data.events };
    draw();
  }).catch(() => {
    sub.textContent = "Der Server antwortet nicht";
    list.replaceChildren(h("div.hostempty",
      "Die Liste der Veranstalter kommt frisch vom Server. Der Kalender darunter steht noch.",
      h("button.btn", { type: "button", style: "display:block;margin:12px auto 0", onclick: load }, "Nochmal")));
  });
  load();

  return close;
}

// ── on an event's own sheet ───────────────────────────────────────────────────────

/**
 * `Freilichtmuseum Beuren · alle Termine zeigen`, under the price and the signup line.
 *
 * Null where the row has no organiser we can name, which is the honest state for anything
 * hand-entered or harvested from a feed whose config has since gone: a panel saying
 * "Veranstalter unbekannt" would be a row of chrome carrying no information, and a guess
 * would be worse than either.
 */
export function hostLink(ev, ctx) {
  if (!ev.host_id || !ev.host_name) return null;
  return h("button.hostrow", {
    type: "button",
    title: `Alle Termine von ${ev.host_name}`,
    onclick: () => ctx.navigate(hostHash(ev.host_id)),
  },
  dot(ev.host_kind),
  h("div.nm",
    h("b", ev.host_name),
    h("span", `${hostKindLabel(ev.host_kind)} · alle Termine zeigen`)),
  h("span.go.mono", "→"));
}
