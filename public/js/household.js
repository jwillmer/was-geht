/**
 * The shared household (a family that uses the app from several accounts), as far as the
 * screens need it: who wrote an entry, what the server's refusals mean, and what a join brings.
 *
 * Pure functions only, so the tests can read them without a browser. The settings section that
 * uses them is in settings.js; the page that receives an invite link is haushalt.js.
 */

/**
 * Where the invite code waits across the sign-in round trip. The same string as `PENDING_KEY` in
 * haushalt.js (a test holds them equal). Not imported: that page answers signed out, and only
 * haushalt.js is published to a browser without a session.
 */
export const PENDING_KEY = "wg.household.code";

/**
 * The quiet line under an entry: who wrote it, and how.
 *
 * Whenever the payload names someone: the server sends `recordedBy` null for the viewer's own
 * entries, so the viewer's entries say nothing, and an entry by a member who has since left or
 * been removed still says whose it was (the member count does not gate it). `via` is null
 * for the app, `device:<id>` for a paired device and `assist` for the voice assistant. The
 * server names a device of the household as `viaName` (`snoozed_via_name` on a snoozed card);
 * one it does not name — another household's, or gone — is "von einem Gerät". `deviceName` is
 * used where the payload carries it instead ("Zuletzt angesehen").
 */
export function markText(entry) {
  if (!entry) return null;
  const by = entry.recordedBy ?? entry.snoozed_by ?? null;
  const via = entry.via ?? entry.snoozed_via ?? null;
  const device = entry.viaName ?? entry.snoozed_via_name ?? entry.deviceName ?? null;
  const parts = [];
  if (typeof by === "string") parts.push(by.trim() ? `von ${by.trim()}` : "von jemand anderem");
  if (typeof via === "string" && via.startsWith("device:")) {
    parts.push(device ? `vom Gerät ${device}` : "von einem Gerät");
  } else if (via === "assist") {
    parts.push("per Sprache");
  }
  return parts.length ? parts.join(" · ") : null;
}

/** The one line after a household change threw away writes still waiting for a signal. */
export const droppedLine = (count) =>
  count > 0 ? "Einträge aus dem alten Haushalt, die noch nicht gespeichert waren, sind verloren." : null;

const REASONS = {
  code: "Der Code ist abgelaufen, schon benutzt oder falsch.",
  already_member: "Du bist schon in diesem Haushalt.",
  not_alone: "Du teilst die App schon mit anderen. Verlass zuerst deinen jetzigen Haushalt.",
  invite_limit: "Es sind schon zu viele Einladungen offen. Zieh zuerst eine zurück.",
  sole_member: "Du bist allein in deinem Haushalt. Verlassen geht nur, wenn noch jemand dabei ist.",
  not_owner: "Nur die Besitzerin oder der Besitzer des Haushalts kann jemanden entfernen.",
  self: "Dich selbst kannst du nicht entfernen. Nimm dafür „Haushalt verlassen“.",
  not_member: "Diese Person ist nicht mehr im Haushalt.",
  name: "Bitte gib dem Schlüssel einen Namen (höchstens 40 Zeichen).",
};

/** A refusal from `/api/household…` as a German sentence. `err` is an `ApiError` from api.js. */
export function householdError(err, what = "Das") {
  if (err?.offline) return "Ohne Internet geht das gerade nicht.";
  if (err?.status === 429) return "Zu viele Versuche. Bitte später noch einmal.";
  if (err?.reason && REASONS[err.reason]) return REASONS[err.reason];
  if (err?.status === 403) return "Das geht nur, wenn du mit deinem eigenen Konto angemeldet bist.";
  return `${what} hat nicht geklappt. Versuch es in ein paar Minuten noch einmal.`;
}

const BRINGS = [
  ["visits", "Besuch", "Besuche"],
  ["lists", "Liste", "Listen"],
  ["listItems", "Ort in Listen", "Orte in Listen"],
  ["snoozes", "weggelegter Ort", "weggelegte Orte"],
  ["bookmarks", "gemerkter Termin", "gemerkte Termine"],
  ["roster", "Person", "Personen"],
  ["discards", "ausgeblendeter Ort", "ausgeblendete Orte"],
  ["answers", "Antwort", "Antworten"],
];

/** "12 Besuche, 2 Listen" — what the joiner takes along, without the zeros; null when nothing. */
export function bringsLine(brings) {
  const parts = [];
  for (const [key, one, many] of BRINGS) {
    const n = Number(brings?.[key]) || 0;
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  }
  return parts.length ? parts.join(", ") : null;
}

/**
 * Joining cannot be taken back: leaving later takes nothing along (`leave` in household.ts), so
 * what the joiner brings stays with the household. The preview says so as its own sentence.
 */
export const JOIN_IS_FINAL = "Wichtig: Was du mitbringst, bleibt im Haushalt, auch wenn du ihn später verlässt.";

/** The stored name when it is only the default ("Haushalt" or the owner's first name). */
const firstName = (name) => (typeof name === "string" ? name.trim().split(/\s+/)[0] : "") || null;

/**
 * The household as a heading: "Haushalt von Anna". A new household is stored under its owner's
 * first name (or "Haushalt"), which on its own reads as a quote without meaning, so the owner
 * names it; a name somebody chose stays as it is.
 */
export function householdTitle(name, ownerName) {
  const stored = typeof name === "string" ? name.trim() : "";
  const owner = firstName(ownerName);
  const isDefault = !stored || stored === "Haushalt" || (owner !== null && stored === owner);
  if (!isDefault) return stored;
  return owner ? `Haushalt von ${owner}` : "Haushalt";
}

/**
 * The preview as the join card shows it: a heading, one sentence per line, and the warning that
 * joining cannot be taken back (`JOIN_IS_FINAL`) apart, so the card can set it off.
 */
export function previewLines(preview) {
  const members = (preview.members || []).join(", ");
  const brings = bringsLine(preview.brings);
  return {
    title: householdTitle(preview.householdName, preview.owner),
    lines: [
      members ? `Mitglieder: ${members}` : null,
      preview.inviter ? `Eingeladen von ${preview.inviter}` : null,
      brings ? `Du bringst mit: ${brings}` : null,
      "Ab dann seht ihr alles gemeinsam.",
    ].filter(Boolean),
    warning: JOIN_IS_FINAL,
  };
}

const CLOCK = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
const DAY = new Intl.DateTimeFormat("de-DE", { day: "numeric", month: "short", timeZone: "Europe/Berlin" });
const BERLIN_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" });

/** "heute 14:05", "morgen 14:05" or "3. Dez. 14:05", against `now` (injected for the tests). */
export function whenLabel(iso, now = new Date()) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const day = BERLIN_DATE.format(at);
  const today = BERLIN_DATE.format(now);
  const tomorrow = BERLIN_DATE.format(new Date(now.getTime() + 24 * 3600 * 1000));
  const date = day === today ? "heute" : day === tomorrow ? "morgen" : DAY.format(at);
  return `${date} ${CLOCK.format(at)}`;
}

/**
 * Whether the household this phone mirrors is no longer the one the server names.
 *
 * Only a known, different id counts: the first answer after an update has nothing to compare
 * with, and an offline boot has no answer at all. Neither may wipe anything.
 */
export function householdChanged(remembered, current) {
  if (remembered === null || remembered === undefined) return false;
  if (current === null || current === undefined) return false;
  return String(remembered) !== String(current);
}
