/**
 * The login screen's three states, on top of a page that already works without them.
 *
 * The sign-in control is an ordinary link to `/auth/google/start`, so the flow runs with
 * JavaScript disabled and this file only adds the busy label. The mock drives its states from a
 * `demoOutcome` prop; here the outcome arrives the only way it can in a real round trip — as a
 * `?fehler=` on the URL the callback redirected back to.
 *
 * The reasons are named, not free text, and the sentence for each lives here rather than in the
 * redirect: an error message assembled on the server would either leak what went wrong to anyone
 * who can reach the page, or have to be sanitised twice.
 */

// A null prototype on purpose. `REASONS[reason]` with a reason of `toString` or `constructor`
// would otherwise find an inherited function, which is truthy, so the `?? REASONS.fehler`
// fallback never fires and the card renders the word "undefined" at the family.
const REASONS = Object.assign(Object.create(null), {
  abgebrochen: {
    title: "Anmeldung abgebrochen",
    body: "Du hast das Google-Fenster geschlossen, bevor die Anmeldung fertig war. Versuch es einfach nochmal.",
  },
  abgelaufen: {
    title: "Das hat zu lange gedauert",
    body: "Die Anmeldung ist abgelaufen. Tipp nochmal auf „Mit Google anmelden“.",
  },
  keine_adresse: {
    title: "Adresse nicht bestätigt",
    body: "Google hat für dieses Konto keine bestätigte E-Mail-Adresse. Ohne die können wir dich nicht wiedererkennen.",
  },
  fehler: {
    title: "Anmeldung fehlgeschlagen",
    body: "Da ist etwas dazwischengekommen. Versuch es nochmal — wenn es bleibt, hilft ein Blick ins Server-Log.",
  },
});

const el = (id) => document.getElementById(id);

/** Set by the callback on a refused sign-in. Mirrors DENIED_COOKIE in src/api/auth.ts. */
const DENIED_COOKIE = "wg_abgelehnt";

/**
 * Reads the one cookie this page is allowed to see, and takes it away again.
 *
 * The server sets `wg_abgelehnt` on the redirect that follows a refused sign-in, rather than
 * putting the address in the URL where it would land in history and in every log in front of
 * this. It is expired here the moment it has been read: the value has been used, and a phone
 * left sitting on this screen should not still be carrying a family member's address.
 *
 * Returns null when it is not there — a browser that dropped it, or any other failure — and
 * the account card is then simply left out. Never a placeholder: an empty circle over a blank
 * line looks like the app lost the address rather than never having had it.
 */
function takeDeniedAddress() {
  const found = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${DENIED_COOKIE}=`));

  // Expire it whether or not it parsed. Path has to match the one it was set with or this
  // writes a second cookie instead of clearing the first.
  document.cookie = `${DENIED_COOKIE}=; Path=/login; Max-Age=0; SameSite=Lax`;
  if (found === undefined) return null;

  const raw = found.slice(DENIED_COOKIE.length + 1);
  if (raw === "") return null;
  try {
    return decodeURIComponent(raw) || null;
  } catch {
    return null;
  }
}

/**
 * The refusal takes over the page instead of appearing under the button.
 *
 * Every other reason on this screen is retryable and the button still means something. This
 * one is not: the same account will be refused again, so leaving "Mit Google anmelden" there
 * offers a loop. The sign-in half is hidden, and `boot` returns the moment this has run — that
 * early return, not the hiding, is what keeps the rest of the file from wiring up a control
 * nobody can see. Anything added below it has to make that check for itself.
 */
function showDenied(address) {
  el("lg-signin-body").hidden = true;
  el("lg-denied").hidden = false;

  if (address === null) return;
  el("lg-account-mail").textContent = address;
  el("lg-initial").textContent = (address[0] || "?").toUpperCase();
  el("lg-account").hidden = false;
}

function showError(reason) {
  const copy = REASONS[reason] ?? REASONS.fehler;
  el("lg-error-title").textContent = copy.title;
  el("lg-error-body").textContent = copy.body;
  el("lg-error").hidden = false;
}

function boot() {
  const params = new URLSearchParams(location.search);
  const reason = params.get("fehler");
  // A refusal is not one of the messages — it replaces the page. Nothing below this matters
  // once it has: the sign-in control it would wire up is no longer on screen.
  if (reason === "nicht_freigegeben") {
    showDenied(takeDeniedAddress());
    return;
  }
  if (reason !== null) showError(reason);

  const link = el("lg-signin");

  // The gate sends a signed-out navigation here as `/login?weiter=<where they were going>`,
  // and `/auth/google/start` accepts the same parameter — so the callback puts the family back
  // on the page they asked for rather than on the start page. Checked here AND on the server:
  // this value came off the address bar, and only a same-site path may ever be followed.
  // A backslash counts as a slash to the browser, so `/\evil.example` is another origin.
  const weiter = params.get("weiter");
  if (weiter !== null && weiter.startsWith("/") && !weiter.startsWith("//") && !weiter.includes("\\")) {
    link.href = `/auth/google/start?weiter=${encodeURIComponent(weiter)}`;
  }

  link.addEventListener("click", () => {
    // A second tap during the redirect would start a second flow and orphan the first one's
    // state row. `pointer-events` rather than `disabled`, because this is an anchor.
    link.setAttribute("aria-disabled", "true");
    link.style.pointerEvents = "none";
    link.style.opacity = ".72";
    el("lg-label").textContent = "Wird angemeldet …";
    el("lg-error").hidden = true;
  });

  // Coming back from a successful callback the server redirects straight into the app, so the
  // success note is only ever seen if that redirect is slow. It is here because the mock has it
  // and because a blank pause with no acknowledgement reads as a failure.
  if (params.get("ok") === "1") el("lg-ok").hidden = false;
}

boot();
