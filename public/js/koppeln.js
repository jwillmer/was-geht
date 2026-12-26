/**
 * The pairing page: a wall tablet without a Google sign-in becomes a device of one family member.
 *
 * The code arrives in the FRAGMENT of the link Einstellungen shows (`/koppeln#ABCDE-FGHJK`), never
 * in the path or the query: a fragment is not sent to the server, so it lands in no access log, no
 * proxy log and no Referer. It is still in the address bar and the history entry, which is why it
 * is taken out of both the moment it has been read. Or somebody types it.
 *
 * A link never pairs by itself: it only fills in the code, and the page says what pressing
 * "Koppeln" will do. Anybody can send anybody a link, and one that paired on opening would turn
 * the reader's browser into the SENDER's device without asking.
 *
 * The server is the only judge of a code (`src/api/devices.ts`). The reading here mirrors it so a
 * typo is caught before a round trip, not to decide anything.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 10;

const WRONG = "Das hat nicht geklappt. Prüf den Code und versuch es noch einmal. Er gilt nur kurze Zeit.";
const INSECURE = "Koppeln geht nur über die sichere Adresse (https). Öffne den Link aus den Einstellungen.";
const BUSY = "Zu viele Versuche. Bitte später noch einmal.";
const BROKEN = "Da ist etwas dazwischengekommen. Versuch es nochmal.";
// The same line as `DEVICE_GONE` in device.js (a test holds them equal). Not imported: this page
// answers signed out, and only koppeln.js is published to a browser without a session.
export const DEVICE_GONE = "Dieses Gerät ist nicht mehr gekoppelt. Bitte in den Einstellungen neu koppeln.";
const SIGNED_IN = "Auf diesem Gerät ist jemand angemeldet. Bitte zuerst abmelden.";
const FROM_LINK =
  "Dieses Gerät wird als gemeinsames Gerät gekoppelt. Es zeigt dann die Daten des Kontos, das den Code erstellt hat.";

/**
 * A code as somebody typed it, shown as `ABCDE-FGHJK`, or null.
 *
 * Crockford's reading rules, as on the server: case does not matter, `O` is `0`, `I` and `L` are
 * `1`, spaces and the dash are decoration.
 */
export function normaliseCode(typed) {
  if (typeof typed !== "string" || typed.length > 32) return null;
  const s = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replaceAll("O", "0")
    .replace(/[IL]/g, "1");
  if (s.length !== CODE_LENGTH) return null;
  for (const c of s) if (!CROCKFORD.includes(c)) return null;
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** The code in `location.hash`, or null. */
export function codeFromFragment(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#")) return null;
  return normaliseCode(hash.slice(1));
}

/** The page, against `env`: the browser's globals, or a stand-in in the tests. */
export function boot(env = globalThis) {
  const el = (id) => env.document.getElementById(id);

  const showError = (text) => {
    el("kp-error-body").textContent = text;
    el("kp-error").hidden = false;
  };

  const showInsecure = () => {
    el("kp-form").hidden = true;
    showError(INSECURE);
  };

  const send = async (code) => {
    const button = el("kp-submit");
    button.disabled = true;
    el("kp-error").hidden = true;
    try {
      const res = await env.fetch("/auth/device/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
        credentials: "same-origin",
      });
      if (res.ok) {
        // `replace`, not `assign`: Back from the app should not land on a spent pairing page.
        env.location.replace("/#/heute");
        return;
      }
      if (res.status === 403) {
        const body = await res.json().catch(() => ({}));
        if (body.reason === "insecure") {
          showInsecure();
          return;
        }
      }
      showError(
        res.status === 409 ? SIGNED_IN : res.status === 429 ? BUSY : res.status === 400 ? WRONG : BROKEN,
      );
    } catch {
      showError(BROKEN);
    } finally {
      button.disabled = false;
    }
  };

  const fromLink = codeFromFragment(env.location.hash);
  // Out of the address bar and out of this history entry at once, before anything can go wrong.
  if (env.location.hash !== "") env.history.replaceState(null, "", env.location.pathname);

  // A secure context is what a Secure cookie needs. The server refuses too; this only spares the
  // family a code sent where it cannot work.
  if (!env.isSecureContext) {
    showInsecure();
    return;
  }

  // Sent here by the server because this tablet's device is gone (`grund=entfernt`).
  if (new URLSearchParams(env.location.search ?? "").get("grund") === "entfernt") {
    const removed = el("kp-removed-note");
    removed.textContent = DEVICE_GONE;
    removed.hidden = false;
  }

  const input = el("kp-code");
  el("kp-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = normaliseCode(input.value);
    if (code === null) {
      showError(WRONG);
      return;
    }
    void send(code);
  });

  // Filled in and explained, never sent: only the button pairs (see the top of this file).
  if (fromLink !== null) {
    input.value = fromLink;
    const note = el("kp-link-note");
    note.textContent = FROM_LINK;
    note.hidden = false;
  }
}

if (typeof document !== "undefined") boot();
