/**
 * Opening hours, from OpenStreetMap's notation into German.
 *
 * A parent does not read "Su[2],Su[4] 14:00-17:00". The common forms are translated here; any
 * other gives null, and the page then sends the reader to the website instead of showing code.
 */

const DAYS = { Mo: "Montag", Tu: "Dienstag", We: "Mittwoch", Th: "Donnerstag", Fr: "Freitag", Sa: "Samstag", Su: "Sonntag" };
const DAYS_SHORT = { Mo: "Mo", Tu: "Di", We: "Mi", Th: "Do", Fr: "Fr", Sa: "Sa", Su: "So" };
const WEEK = Object.keys(DAYS);
const MONTHS = {
  Jan: "Januar", Feb: "Februar", Mar: "März", Apr: "April", May: "Mai", Jun: "Juni", Jul: "Juli",
  Aug: "August", Sep: "September", Oct: "Oktober", Nov: "November", Dec: "Dezember",
};
const SUN = { sunrise: "Sonnenaufgang", dawn: "zur Morgendämmerung", sunset: "Sonnenuntergang", dusk: "zum Dunkelwerden" };

const DAY = `(?:${WEEK.join("|")})`;
const DAY_ITEM = `(?:PH|SH|${DAY}(?:-${DAY}|\\[-?\\d(?:,-?\\d)*\\])?)`;
const MONTH = `(?:${Object.keys(MONTHS).join("|")})`;
/** Not the hour in "May-Sep 10:00-20:00". */
const DAY_OF_MONTH = "(?: \\d{1,2}\\b(?!:\\d))?";
const DATE_ITEM = `(?:Karfreitag|${MONTH}${DAY_OF_MONTH}(?:-(?:${MONTH}${DAY_OF_MONTH}|\\d{1,2}\\b(?!:\\d)))?)`;
const CLOCK = `(?:\\d{1,2}:\\d{2}|${Object.keys(SUN).join("|")})`;
const SPAN = `${CLOCK}(?:-${CLOCK}|\\+)`;
const HOURS_RULE = new RegExp(`^(${DATE_ITEM}(?:,${DATE_ITEM})*)?:? ?(${DAY_ITEM}(?:,${DAY_ITEM})*)? ?(${SPAN}(?:,${SPAN})*)? ?`
  + "([Oo]pen|[Oo]ff|[Cc]losed)? ?(?:\u0001(\\d+))?$");
/**
 * A comma that starts a new rule rather than another day or another span of the same one. No
 * lookbehind: Safari before 16.4 refuses the whole file for one.
 */
const NEXT_RULE = new RegExp(`(\\d:\\d{2}|\\+|sunset|dusk|[Oo]ff|[Cc]losed|\u0001\\d+),(?=${DAY}|PH|SH|${MONTH})`, "g");

/** The one stock comment that is in English. */
const COMMENTS = { "weather dependent": "je nach Wetter" };

const andList = (items) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} und ${items.at(-1)}` : items[0]);

const dateText = (text) => andList(text.split(",").map((item) => {
  const [from, to] = item.split("-").map((end) => end.replace(/^([A-Z][a-z]{2})(?: 0?(\d+))?$/,
    (_all, month, day) => (day ? `${day}. ${MONTHS[month]}` : MONTHS[month])));
  if (!to) return from;
  // "Dec 24-26": the month is said once, at the end.
  return /^\d+$/.test(to) ? `${from.replace(/ .*/, "")} bis ${Number(to)}.${from.replace(/^\S+/, "")}` : `${from} bis ${to}`;
}));

/** `{ text, monthly }`; "2. und 4. Sonntag im Monat" wants a comma before the hours. */
function daysText(text) {
  const items = text.match(new RegExp(DAY_ITEM, "g"));
  if (items.every((i) => i.includes("["))) {
    const parts = items.map((i) => ({ day: DAYS[i.slice(0, 2)], nth: i.slice(3, -1).split(",") }));
    const which = ({ nth, day }) => `${andList(nth.map((n) => (n === "-1" ? "letzter" : `${n}.`)))} ${day}`;
    const oneDay = parts.every((p) => p.day === parts[0].day);
    const said = oneDay ? which({ day: parts[0].day, nth: parts.flatMap((p) => p.nth) }) : andList(parts.map(which));
    return { text: `${said} im Monat`, monthly: true };
  }
  const words = items.flatMap((i) => {
    if (i === "PH") return "an Feiertagen";
    if (i === "SH") return "in den Schulferien";
    if (i.includes("[")) return daysText(i).text;
    const [from, to] = i.split("-");
    if (!to) return DAYS_SHORT[from];
    if (i === "Mo-Su") return "täglich";
    if (WEEK.indexOf(to) === WEEK.indexOf(from) + 1) return [DAYS_SHORT[from], DAYS_SHORT[to]];
    return `${DAYS_SHORT[from]} bis ${DAYS_SHORT[to]}`;
  });
  return { text: andList(words.sort((a, b) => (b === "täglich") - (a === "täglich"))) };
}

/** "10 bis 17", or null for a time that is none ("00:00-24:59"). */
function spanText(span) {
  const open = span.endsWith("+");
  const ends = span.replace("+", "").split("-").map((t) => {
    if (SUN[t]) return SUN[t];
    const [hour, minute] = t.split(":").map(Number);
    if (hour > 24 || minute > 59 || (hour === 24 && minute > 0)) return null;
    return minute ? `${hour}:${String(minute).padStart(2, "0")}` : String(hour);
  });
  if (ends.includes(null) || ends[0] === ends[1]) return null;
  if (open) return `ab ${ends[0]}`;
  if (ends[0] === "0" && ends[1] === "24") return "rund um die Uhr";
  return /^\d/.test(ends[0]) && !/^\d/.test(ends[1]) ? `${ends[0]} Uhr bis ${ends[1]}` : `${ends[0]} bis ${ends[1]}`;
}

function ruleText(rule, comments, alone) {
  const [all, dates, days, times, state, comment] = HOURS_RULE.exec(rule) ?? [];
  if (!all) return null;
  const note = comment === undefined ? null : comments[Number(comment)];
  const shut = /^(off|closed)$/i.test(state ?? "");
  if (shut && times) return null;
  // Days without hours say "open then" only when they are all there is to say.
  if (!times && !state && !(alone && days)) return dates || days ? null : note;

  const said = days ? daysText(days) : null;
  let when = null;
  if (times) {
    const spans = times.split(",").map(spanText);
    if (spans.includes(null)) return null;
    const text = andList(spans);
    when = /\d$/.test(text) ? `${text} Uhr` : text;
    // Without a day it is every day: that is what the notation means. A single date needs no word.
    if (said) when = `${said.text}${said.monthly ? "," : ""} ${when}`;
    else if (!dates || /^[A-Z][a-z]{2}(,|$)|-/.test(dates)) when = `täglich ${when}`;
  } else {
    when = [shut && days === "Mo-Su" ? null : said?.text, shut ? "geschlossen" : state ? "offen" : null].filter(Boolean).join(" ");
  }
  const line = !dates ? when : `${dateText(dates)}${when === "geschlossen" ? " " : ": "}${when}`;
  return note ? `${line} (${note})` : line;
}

/**
 * OpenStreetMap's opening-hours code as German text, one line per rule; null when any part of it
 * is not understood. Never half: a rule left out could be the one that says "closed".
 *
 * It says what the source says and judges nothing: whether a place is open today would need the
 * holidays, and somebody to have kept the entry up to date.
 */
export function hoursText(raw) {
  const comments = [];
  const code = String(raw ?? "").trim()
    .replace(/"([^"]*)"/g, (_all, said) => `\u0001${comments.push(COMMENTS[said.trim()] ?? said.trim()) - 1}`)
    .replace(/easter -2 days/g, "Karfreitag")
    .replace(/\s*([,;-]|\|\|)\s*/g, "$1").replace(/\s+/g, " ").replace(/ \[/g, "[");
  if (!code) return null;
  if (code === "24/7") return "Immer offen";
  const rules = code.split(/;|\|\|/).filter(Boolean).map((rule) => rule.replace(NEXT_RULE, "$1\n").split("\n"));
  const alone = rules.length === 1 && rules[0].length === 1;
  const lines = rules.map((parts) => parts.map((part) => ruleText(part.trim(), comments, alone)));
  if (lines.flat().some((line) => !line)) return null;
  // Hours that share the months named before them stay on that line; a new season gets its own.
  const SEASON = new RegExp(`^(?:\\d+\\. )?(?:${Object.values(MONTHS).join("|")})\\b`);
  return lines.flatMap((parts) => parts.reduce((out, part) => {
    if (!out.length || SEASON.test(part)) return [...out, part];
    return [...out.slice(0, -1), `${out.at(-1)}, ${part}`];
  }, [])).map((l) => l[0].toUpperCase() + l.slice(1)).join("\n");
}
