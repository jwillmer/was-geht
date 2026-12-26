/**
 * What a guest sees of being a guest, and the step from guest to account.
 *
 * A guest (guest.js) browses without signing in and keeps their Merkliste in this browser.
 * Three things here say so, quietly:
 *
 *   - one panel in Einstellungen: where the entries are kept, what an account adds, and the
 *     way to sign in;
 *   - the first "Gespeichert." names the device it stays on;
 *   - a toast with the sign-in action for any `401 {reason:"guest"}` that still reaches the
 *     screen. Never an error page: a guest asking for an account-only thing is not a fault.
 *
 * AND THE IMPORT. After a Google sign-in, a browser that still holds guest state is asked
 * once per boot whether to carry it into the account's household (POST /api/guest/import).
 * The store is cleared only on the server's 200. A refusal keeps it and says why; no signal or
 * a server fault keeps it too, and the next boot asks again. The import is idempotent on the
 * store's `importId`, so asking again after a lost answer cannot import twice.
 *
 * The decisions are plain functions with their effects handed in (`runImport`, the counting),
 * so guest-ui.test.mjs can drive them without a browser.
 */

import { guestSession } from "./api.js";
import { clear as clearGuest, exportForImport, IMPORT_CAP, isEmpty } from "./guest.js";
import { h, openSheet, toast } from "./ui.js";

/** The door. An ordinary link: the server redirects to Google from here. */
export const SIGN_IN_URL = "/auth/google/start";

export const ACCOUNT_NEEDED = "Dafür brauchst du ein Konto.";

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// ── counting ──────────────────────────────────────────────────────────────────────

/**
 * What the question names: places (the favourites and every list's places, each place once)
 * and visits. Counted off the payload that would be sent, so the number is what goes, not
 * what the browser holds beyond the caps.
 */
export function importCounts(payload) {
  const places = new Set(payload?.favourites ?? []);
  for (const list of payload?.lists ?? []) for (const id of list.items ?? []) places.add(id);
  return { places: places.size, visits: (payload?.visits ?? []).length };
}

/** "3 Orte, 1 Besuch aus diesem Browser übernehmen?" — or a general line when neither counts. */
export function importQuestion({ places, visits }) {
  const parts = [
    places ? plural(places, "Ort", "Orte") : null,
    visits ? plural(visits, "Besuch", "Besuche") : null,
  ].filter(Boolean);
  return parts.length
    ? `${parts.join(", ")} aus diesem Browser übernehmen?`
    : "Deine Einträge aus diesem Browser übernehmen?";
}

const CAP_LABELS = {
  favourites: ["Merkliste-Eintrag", "Merkliste-Einträge"],
  lists: ["Liste", "Listen"],
  listItems: ["Listeneintrag", "Listeneinträge"],
  visits: ["Besuch", "Besuche"],
  snoozes: ["„Nicht heute“", "„Nicht heute“"],
  discards: ["aussortierter Ort", "aussortierte Orte"],
  people: ["Person", "Personen"],
  facts: ["Antwort", "Antworten"],
  bookmarks: ["vorgemerkter Termin", "vorgemerkte Termine"],
  recent: ["zuletzt angesehener Eintrag", "zuletzt angesehene Einträge"],
};

/** What the caps leave behind, as one sentence; null when nothing is left out. */
export function overCapLine(overCap) {
  const parts = Object.entries(overCap ?? {})
    .filter(([, n]) => n > 0)
    .map(([key, n]) => {
      const [one, many] = CAP_LABELS[key] ?? ["Eintrag", "Einträge"];
      return plural(n, one, many);
    });
  if (!parts.length) return null;
  return `Nicht alles passt: ${parts.join(", ")} (die ältesten) bleiben außen vor. Übernommen werden höchstens 2000 je Art.`;
}

/** Every count in an ImportResult `skipped` (src/core/guest-types.ts): flat numbers and per-kind objects. */
const totalOf = (value) => (typeof value === "number" ? value
  : value && typeof value === "object" ? Object.values(value).reduce((sum, v) => sum + totalOf(v), 0)
    : 0);

/** The toast after a 200: what arrived, and how much the server skipped. */
export function importedLine(result) {
  const got = result?.imported ?? {};
  const skipped = totalOf(result?.skipped);
  // Merkliste and lists under one word: a guest with only a Merkliste never made a "list".
  const entries = (got.favourites ?? 0) + (got.listItems ?? 0);
  const parts = [
    plural(entries, "Ort auf Listen", "Orte auf Listen"),
    plural(got.visits ?? 0, "Besuch", "Besuche"),
  ];
  return `Übernommen: ${parts.join(", ")}.${skipped ? ` ${skipped} übersprungen (nicht mehr vorhanden oder schon da).` : ""}`;
}

/**
 * The server's refusal in words the guest can act on. Its own `error` text is English
 * (GuestImportError) and names fields, so it is not passed through; the status and reason are
 * enough to say what to do.
 */
export function refusalLine(status, body) {
  const reason = typeof body?.reason === "string" ? body.reason : null;
  if (status === 413 || reason === "too_large") {
    return "Das ist zu viel auf einmal für den Server. Die Einträge bleiben in diesem Browser.";
  }
  if (reason === "version") return "Diese App-Version passt nicht zum Server. Lade die Seite neu und versuch es nochmal.";
  if (status === 401) return "Die Anmeldung ist abgelaufen. Melde dich wieder an, dann kommt die Frage nochmal.";
  return `Der Server hat die Einträge abgelehnt (${status}). Sie bleiben in diesem Browser.`;
}

// ── the import ────────────────────────────────────────────────────────────────────

/** POST /api/guest/import as `{status, body}`; throws only when the server was not reached. */
export async function postImport(payload, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl("/api/guest/import", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
  });
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON body */ }
  return { status: res.status, body };
}

/**
 * Sends the payload and clears the guest store only on 200.
 *
 *   {kind:"done", result}       200: the store is cleared
 *   {kind:"refused", status, line}  4xx: the store stays, `line` says why
 *   {kind:"later", line}        no connection or a server fault: the store stays, the next
 *                               boot asks again
 */
export async function runImport(payload, { post = postImport, clear = clearGuest } = {}) {
  let answer;
  try {
    answer = await post(payload);
  } catch {
    return { kind: "later", line: "Keine Verbindung — beim nächsten Öffnen fragt die App nochmal." };
  }
  const { status, body } = answer;
  if (status === 200) {
    clear();
    return { kind: "done", result: body };
  }
  if (status >= 400 && status < 500) return { kind: "refused", status, line: refusalLine(status, body) };
  return { kind: "later", line: "Der Server hat gerade ein Problem — beim nächsten Öffnen fragt die App nochmal." };
}

/**
 * The server also caps the places of ALL lists together at 2000 (src/core/guest-import.ts
 * `arraysOf`); `exportForImport` caps each list on its own. Trims the payload to that total,
 * newest kept, and counts what is left out in `overCap.listItems`, so the guest is told before
 * sending rather than refused with a 413 on every boot.
 */
export function capListItems(payload, overCap = {}) {
  const lists = payload?.lists ?? [];
  const total = lists.reduce((sum, l) => sum + (l.items?.length ?? 0), 0);
  if (total <= IMPORT_CAP) return { payload, overCap };
  const cut = total - IMPORT_CAP;
  // Oldest first: the first lists, and the front of each list, were made earliest.
  let left = cut;
  const trimmed = lists.map((l) => {
    const drop = Math.min(left, l.items.length);
    left -= drop;
    return drop ? { ...l, items: l.items.slice(drop) } : l;
  });
  return { payload: { ...payload, lists: trimmed }, overCap: { ...overCap, listItems: (overCap.listItems ?? 0) + cut } };
}

// ── the guest refusal ─────────────────────────────────────────────────────────────

/** A personal route the server refused because nobody is signed in. */
export const isGuestRefusal = (err) => err?.status === 401 && err?.reason === "guest";

const goSignIn = () => location.assign(SIGN_IN_URL);

/** The toast for an account-only action: a sentence and the way in, never an error. */
export function accountToast(message = ACCOUNT_NEEDED) {
  toast(message, { label: "Mit Google anmelden", run: goSignIn }, 8000);
}

/** The sign-in control, as the login page draws it: a link, so it works without a fetch. */
export const signInButton = (cls = "a.btn") => h(cls, { href: SIGN_IN_URL }, "Mit Google anmelden");

/**
 * What Einstellungen tells a guest, once and above everything else: where their entries are, how
 * they get lost, and what an account adds. One way to sign in instead of one per section.
 */
export function guestLine() {
  return h("div.panel.guestline",
    h("p.note", { style: "margin:0" },
      "Du nutzt die App ohne Konto. Was du speicherst, bleibt in diesem Browser auf diesem Gerät. "
      + "Löschst du die Browserdaten, ist es weg."),
    h("p.note", { style: "margin:0" }, "Mit Konto könnt ihr:"),
    h("ul.note.guestadds",
      h("li", "Listen und Besuche auf mehreren Telefonen teilen,"),
      h("li", "euch an vorgemerkte Termine erinnern lassen,"),
      h("li", "ein Tablet für die ganze Familie einrichten.")),
    signInButton());
}

const SAID_KEY = "wg.guest.said-local.v1";

/** "Gespeichert." after an entry; a guest's first one also says where it is kept. */
export function savedText() {
  if (!guestSession()) return "Gespeichert.";
  try {
    if (localStorage.getItem(SAID_KEY)) return "Gespeichert.";
    localStorage.setItem(SAID_KEY, "1");
  } catch { /* no storage: nothing to remember, and nothing kept either */ }
  return "Gespeichert. Das bleibt auf diesem Gerät.";
}

/**
 * Push on the lock screen needs an account: the server keeps the subscription with it. In a
 * guest session the switches under the bell still decide what the in-app tray shows (that is
 * stored here), but nothing is registered: no permission prompt, no request the server would
 * refuse — the toast says what the account would add.
 */
export function guardPush(push = globalThis.wgPush) {
  if (!push?.setToggles || push.guestGuarded) return;
  const real = push.setToggles;
  push.setToggles = (kinds, options) => {
    if (!guestSession()) return real(kinds, options);
    if (options?.register) accountToast("Auf den Sperrbildschirm kommt das nur mit Konto. Unter der Glocke steht es trotzdem.");
    return Promise.resolve(null);
  };
  push.guestGuarded = true;
}

// ── the import sheet ──────────────────────────────────────────────────────────────

const IMPORTED_KEY = "wg.guest.imported.v1";

/** The "Übernommen" line a reload after an import carries to the next page; null otherwise. */
export function takeImportedLine() {
  try {
    const line = localStorage.getItem(IMPORTED_KEY);
    if (line) localStorage.removeItem(IMPORTED_KEY);
    return line;
  } catch {
    return null;
  }
}

let offered = false;

/**
 * Asks, once per boot, whether to carry this browser's guest state into the account. Only for
 * a signed-in person (`viewer.kind === "user"`): never a paired tablet, never a guest.
 */
export function offerImport(viewer) {
  if (offered || viewer?.kind !== "user" || guestSession()) return;
  let empty = true;
  try { empty = isEmpty(); } catch { /* unreadable storage: nothing to offer */ }
  if (empty) return;
  offered = true;

  const exported = exportForImport();
  const { payload, overCap } = capListItems(exported.payload, exported.overCap);
  const capLine = overCapLine(overCap);

  openSheet("Aus diesem Browser übernehmen", (close) => {
    const status = h("p.note.guestimport-status", { hidden: true, role: "status" });
    const take = h("button.btn.primary", { type: "button" }, "Übernehmen");
    const drop = h("button.btn.dangerq", { type: "button" }, "Verwerfen");
    const say = (line) => { status.textContent = line; status.hidden = false; };

    take.addEventListener("click", async () => {
      take.disabled = true;
      drop.disabled = true;
      take.textContent = "Wird übernommen …";
      const outcome = await runImport(payload);
      if (outcome.kind === "done") {
        // The lists, visits and roster on screen were drawn before the import: reload, and say
        // what arrived on the page that comes back.
        try { localStorage.setItem(IMPORTED_KEY, importedLine(outcome.result)); } catch { /* the toast is lost, the data is not */ }
        location.reload();
        return;
      }
      if (outcome.kind === "later") {
        close();
        toast(outcome.line);
        return;
      }
      if (outcome.status === 401) {
        // The session ran out while the sheet was open: the way on is a sign-in, and the
        // question comes back after it.
        close();
        accountToast(outcome.line);
        return;
      }
      take.textContent = "Übernehmen";
      take.disabled = false;
      drop.disabled = false;
      say(outcome.line);
    });

    // Asks twice, like the other removals: no browser dialog, and a second tap to mean it.
    let armed = false;
    drop.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        drop.textContent = "Wirklich verwerfen?";
        drop.classList.replace("dangerq", "danger");
        say("Die Einträge aus diesem Browser werden gelöscht. Im Konto ändert sich nichts.");
        return;
      }
      clearGuest();
      close();
      toast("Verworfen. Die Einträge aus diesem Browser sind gelöscht.");
    });

    return [
      h("p.note", { style: "margin:0" }, importQuestion(importCounts(payload))),
      h("p.note", { style: "margin:0;color:var(--ink3)" },
        "Sie kommen in deinen Haushalt, zu dem, was schon da ist. Danach sind sie aus diesem Browser gelöscht."),
      capLine ? h("p.note.guestimport-cap", { style: "margin:0" }, capLine) : null,
      status,
      h("div.row.guestimport-actions", take, drop),
    ];
  });
}
