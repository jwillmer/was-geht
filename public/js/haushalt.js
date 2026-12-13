/**
 * The invite page: a link from somebody's "Einladung erstellen" brings the reader into their
 * household.
 *
 * The code arrives in the FRAGMENT (`/haushalt#code=ABCDE-FGHJK`), never in the path or the
 * query: a fragment is not sent to the server, so it lands in no access log, no proxy log and no
 * Referer. It is taken out of the address bar and the history entry the moment it has been read,
 * and kept in sessionStorage — this tab only — so it survives the Google sign-in round trip.
 *
 * Nothing is joined here. The page only hands the code to Einstellungen › Haushalt, which shows
 * what joining means and joins on the reader's tap: anybody can send anybody a link.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 10;

/** The same string as `PENDING_KEY` in household.js (a test holds them equal). */
export const PENDING_KEY = "wg.household.code";
/** Where the app opens the Haushalt section. */
export const TARGET = "/#/einstellungen/haushalt";

const ON_DEVICE = "Auf einem gekoppelten Gerät kann niemand einem Haushalt beitreten. Öffne den Link auf deinem eigenen Telefon.";
const BROKEN = "Da ist etwas dazwischengekommen. Lade die Seite neu.";

/** A code as somebody typed it, shown as `ABCDE-FGHJK`, or null. The same reading as koppeln.js. */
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

/** The code in `location.hash` (`#code=…`), or null. */
export function codeFromFragment(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#")) return null;
  const value = new URLSearchParams(hash.slice(1)).get("code");
  return value === null ? null : normaliseCode(value);
}

/** The page, against `env`: the browser's globals, or a stand-in in the tests. */
export async function boot(env = globalThis) {
  const fromLink = codeFromFragment(env.location.hash);
  // Out of the address bar and out of this history entry at once, before anything can go wrong.
  if (env.location.hash !== "") env.history.replaceState(null, "", env.location.pathname);
  if (fromLink !== null) {
    try { env.sessionStorage.setItem(PENDING_KEY, fromLink); } catch { /* blocked storage */ }
  }

  const say = (text) => {
    const note = env.document.getElementById("hh-note");
    note.textContent = text;
    note.hidden = false;
  };

  let info;
  try {
    const res = await env.fetch("/auth/me", { headers: { accept: "application/json" }, credentials: "same-origin" });
    info = res.ok ? await res.json() : null;
  } catch {
    info = null;
  }
  if (!info) {
    say(BROKEN);
    return;
  }
  if (info.viewer?.kind === "device") {
    try { env.sessionStorage.removeItem(PENDING_KEY); } catch { /* blocked storage */ }
    say(ON_DEVICE);
    return;
  }
  if (!info.viewer && info.mode !== "off") {
    // Back here after the sign-in, without the fragment: the code waits in sessionStorage.
    env.location.replace(`/login?weiter=${encodeURIComponent("/haushalt")}`);
    return;
  }
  env.location.replace(TARGET);
}

if (typeof document !== "undefined") void boot();
