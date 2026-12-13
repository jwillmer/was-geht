/**
 * Is this block of text a DESCRIPTION of this event, or is it the town hall's furniture?
 *
 * A municipal detail page nearly always yields text, and most of that text is not about the
 * event. Measured over **133 fetched detail pages across 55 municipalities, 248 distinct
 * candidate blocks hand-labelled**: 44 are a real description and 204 are furniture — the
 * town's own postal address and phone number (`Gemeinde Dornstadt, Kirchplatz 2, 89160
 * Dornstadt, Telefonnummer: 07348 9867-0`, and 40 towns like it), the CMS's field echo
 * (`Datum … Uhrzeit … Veranstalter … Veranstaltungsort …`), `icon.date` template tokens
 * leaking through, Contao's `alle Angaben ohne Gewähr`, instructions for SUBMITTING an event
 * to the calendar, PDF-calendar download stubs, and blocks that repeat the event's own title
 * and nothing else.
 *
 * `docs/findings.md` states the rule this file exists to enforce: **a card reading "Gemeinde
 * Dornstadt, Kirchplatz 2, Telefonnummer 07348 9…" is worse than the blank space it
 * replaces.** So the cost here is asymmetric and the gate is tuned accordingly — a false
 * ACCEPT puts a phone book on a family's card, a false REJECT leaves a blank that was already
 * blank. Everything the gate cannot decide is refused, which is ADR 0002 in its usual clothes.
 *
 * WHAT A MODEL MAY DO HERE. The optional model tier answers exactly one yes/no question about
 * text this pipeline already fetched. It never writes, rewrites, shortens or summarises a
 * description; the string that reaches the caller is the string that came off the page, its
 * surrounding whitespace apart. Its answer is one input to `proseGate`, and code owns both
 * the veto in front of it and the default behind it.
 *
 * THE LAYERS, cheapest first, over the 185 blocks that come off the event's own content
 * wrapper — the scope `descriptionCandidates` in `events-detail.ts` actually hands over, and
 * the one checked into `fixtures/prose-gate-labelled.json` so `npm test` reproduces this:
 *
 *   1. code refuses     128 blocks, 0 of them a description. Template tokens (72), field echo
 *                       (48), contact blocks (4), download stubs (2), disclaimers (1), link
 *                       stubs (1).
 *   2. code accepts      31 blocks, every one a description — **100% precision at 70.5%
 *                       recall, no model involved at all.**
 *   3. the residue       26 blocks (13 descriptions, 13 furniture): thin, short, real
 *                       descriptions ("Dartturnier", "Infos, Aktionen, Diskussion") that look
 *                       exactly like the thin furniture. The model tier decides these; with
 *                       no key configured they are refused.
 *
 * With the model on the residue (10 right, 0 wrong, 3 refused): **41 of 44 descriptions, 0
 * furniture — 100% precision at 93.2% recall.**
 *
 * Over the WIDER scope, the whole content column (248 distinct blocks, the superset the first
 * measurement used), the same gate reaches 97.6% precision at the same recall. The single
 * false accept there is Ammerbuch's Bürgerbüro opening notice, which lives outside the
 * wrapper — which is the entire argument for the narrow scope.
 *
 * The recall bought that precision: 3 of the 44 descriptions are refused, all three thin —
 * `Während den Sommerferien findet wieder das Ferienprogramm statt`, `Herzlich willkommen zum
 * Begegnungs-Café`, `Fun Bogenturnier siehe beigefügte Einladung`. Both models tested refuse
 * all three and give the same reason: nothing there that the title does not already say.
 */

import { generate, cloudUsable } from "../../lib/ollama.ts";

/** What the calendar row already holds about this event. Every field may be absent. */
export type EventContext = {
  title: string;
  municipality: string;
  venueText?: string | null;
  organizer?: string | null;
  /**
   * Carried so a caller can pass the whole row, but the gate does not read it: a line that is
   * only a date is recognised by SHAPE, which also catches the twenty-odd pages printing a
   * date that disagrees with the one the calendar gave us.
   */
  startsAt?: string | null;
};

/**
 * Why the gate answered as it did. A string union rather than an enum: `erasableSyntaxOnly`
 * forbids enums, and a counter keyed on these is what tells a silent degradation from a real
 * refusal.
 */
export type ProseReason =
  | "empty"
  | "too_short"
  | "template_token"
  | "field_echo"
  | "contact_block"
  | "disclaimer"
  | "submission_instructions"
  | "calendar_furniture"
  | "link_stub"
  | "prose"
  | "model_yes"
  | "model_no"
  | "no_model";

export type ProseVerdict = {
  /** True only when this text may be shown to the family as this event's description. */
  accept: boolean;
  reason: ProseReason;
  /** Which tier decided. `code` for everything deterministic, `model` for the residue. */
  by: "code" | "model";
};

// ---------------------------------------------------------------------------
// The vocabulary the templates actually print.
//
// Every string below was READ OFF a fetched page, not imagined. The hw_ TYPO3 template
// prints its fields as `<label> <value>` lines, and three towns in the sample leak the
// template's own keys instead of the label — `icon.date`, `icon.organiser`, `icon.phone`,
// `icon.place.event`, and Neckartenzlingen's half-translated `organiser` / `Phonenumber` /
// `Date` / `Time of day`. Contao prints a `Im Kalender eintragen` button in the same block as
// the description, which is why the button words are here too.
// ---------------------------------------------------------------------------

/** Line-leading field labels. Matched at the start of a line, case-sensitively. */
const FIELD_LABELS: readonly string[] = [
  "Datum",
  "Uhrzeit",
  "Veranstalter",
  "Veranstaltungsort",
  "Telefonnummer",
  "Faxnummer",
  "Kostenpflichtig",
  "Ganztägig",
  "Öffnungszeiten",
  "Hausanschrift",
  "Postanschrift",
  "Ort:",
  // The template's own keys, leaking where a translation file is missing.
  "organiser",
  "Phonenumber",
  "Date",
  "Time of day",
];

/**
 * Button and icon captions. A line made only of these is chrome, never prose.
 *
 * `Icon` on its own is here because the template prints the word where the icon font failed
 * to load, and it then reads as a word in the middle of a field line.
 */
const BUTTON_WORDS: readonly string[] = [
  "E-Mail schreiben",
  "E-Mail",
  "zur Webseite",
  "Zur Website",
  "Website",
  "Auf Karte anzeigen",
  "Karte",
  "Termin übernehmen",
  "Im Kalender eintragen",
  "Tickets kaufen",
  "Vorverkaufsstelle für Tickets",
  "Zurück",
  "Icon",
];

/**
 * The template key leak, as a pattern rather than a list.
 *
 * `icon.` followed by a letter occurs in 72 of the 248 labelled blocks and in none of the 44
 * descriptions. It is the single most reliable signal in this file and costs nothing.
 */
const TEMPLATE_TOKEN = /\bicon\.[a-z]/i;

/**
 * Disclaimers, counted on the labelled set: `ist/sind bemüht` 3 blocks, `keine Haftung` 2,
 * `ohne Gewähr` 1, `keine Auskunft zu Veranstaltungen` 1. Small numbers, but they are whole
 * blocks — Walddorfhäslach's entire "description" for 4 of 12 pages in the earlier probe was
 * `alle Angaben ohne Gewähr`, and the one `ohne Gewähr` block here is 24 characters long.
 */
const DISCLAIMER =
  /ohne Gewähr|keine Gewähr|(ist|sind) (immer )?bemüht|keine Haftung|Irrtümer vorbehalten|Änderungen vorbehalten|keine Auskunft zu Veranstaltungen/i;

/**
 * The town explaining how to get YOUR event into ITS calendar. Sindelfingen, Gäufelden,
 * Burladingen, Wolfschlugen, Ammerbuch and Markgröningen all publish a version of this on
 * every event page, and it reads as perfectly fluent German prose — which is exactly why a
 * length-and-prose test cannot catch it and a phrase list must.
 *
 * Deliberately narrow. `Anmeldung` on its own is NOT here: "Anmeldung bis Montag 14.09.26"
 * is the event telling a family how to book, and three of the 44 descriptions say it.
 */
const SUBMISSION =
  /Veranstaltungsformular|Veranstaltung(en)?\s+(online\s+)?melden|eintragen lassen|einzutragen|Veranstaltungsdatenbank|Terminkalender.{0,40}einzustellen|Meldung Veranstaltungskalender|Anmeldformular|Veranstaltungen für den Veranstaltungskalender/i;

/**
 * The page talking about its own calendar rather than about this event: a PDF to download, a
 * brochure, "hier finden Sie alle Termine". 12 blocks on the labelled set, 0 descriptions.
 */
const CALENDAR_FURNITURE =
  /PDF-Dokument|PDF-Datei|Broschüre zum Scrollen|zum Download|herunterladen|Veranstaltungskalender.{0,12}\d{4}|Rubrik Veranstaltungen|Schlosskalender|Benutzungspläne/i;

/**
 * A block whose whole content is "more about this over there" — the page pointing at its own
 * calendar, its own downloads, or another town's. Five of these in the labelled set are
 * fluent German with nothing in them about any event.
 *
 * The 200-character guard beside it is load-bearing: the phrase matches 10 blocks and one of
 * them IS a description — Schelklingen's Biosphärentag, 529 characters of programme that ends
 * `Ausführlichere Details … finden Sie … auf unserer Homepage`. A pointer at the END of a
 * description is not a pointer INSTEAD of one.
 */
const LINK_STUB =
  /(Hier|Dort|Auf dieser Seite)\s+finden Sie|(finden Sie|finden sich)\s+(Sie\s+)?(auch\s+)?(hier|unter|dort|auf|im|in)\b/i;

/**
 * Contao prints its recurrence rule as a sentence inside the same block as the description,
 * and it is fluent enough to pass every prose test: `Dieser Termin wiederholt sich alle 7
 * Tage bis zum 22.10.2026 und findet das nächste Mal am 03.09.2026 17:00-19:00 statt.` It
 * appears in 4 blocks; three of them are nothing BUT the echo plus this sentence, and without
 * this line all three are accepted — the largest single source of false accepts measured.
 */
const RECURRENCE_LINE = /^Dieser Termin wiederholt sich/;

// ---------------------------------------------------------------------------
// Address and contact shapes.
// ---------------------------------------------------------------------------

/** German postcode plus a place, with or without the space this CMS sometimes drops. */
const POSTCODE_LINE = /^\d{5}\s*[A-ZÄÖÜ]/;
/** A street with a house number, both the compound and the stand-off form. */
const STREET_LINE =
  /^[A-ZÄÖÜ][\wäöüßÄÖÜ.\- ]*(straße|strasse|str\.|gasse|weg|platz|allee|ring|hof|Städtle|Grund)\s*\d/i;
const PHONE_LINE = /^(\+?\d[\d\s/\-()]{5,}|Tel\.?|Telefon)/i;
const EMAIL_ANY = /[\w.\-]+(@|\(@\)|\(at\))[\w.\-]+\.[a-z]{2,}/i;
const BANK_LINE = /^(IBAN|BIC|Bankverbindung)/i;
const ROOM_LINE = /^(Raum|Postfach|Zimmer|Sachbereich|Amt für|Bürgerbüro|Ortsverwaltung)/i;
/** `Frau Heike Löscher`, `Nicole Dietrich` — a staff name on its own line. */
const PERSON_LINE = /^((Frau|Herr)\s+)?[A-ZÄÖÜ][a-zäöüß]+(\s+[A-ZÄÖÜ][a-zäöüß.\-]+){1,2}$/;
/** `Rathaus Lichtenstein`, `Gemeinde Dornstadt`, `Stadtverwaltung Veringenstadt`. */
const AUTHORITY_LINE =
  /^(Gemeinde|Stadt|Rathaus|Stadtverwaltung|Gemeindeverwaltung|Bürgermeisteramt|Verbandsgemeinde|Ortsverwaltung)\b/;

// ---------------------------------------------------------------------------
// Thresholds. Every one of these was swept over the 248 labelled blocks rather than picked;
// each carries the curve it sits on.
// ---------------------------------------------------------------------------

/**
 * Below this, refuse without looking further.
 *
 * Kept LOW on purpose. The obvious floor is 40 or 60 characters, and it is wrong: the
 * labelled set holds `Dartturnier` (11), `Infos, Aktionen, Diskussion` (27) and
 * `Ein Spieleabend für die ganze Familie!` (38), all real. A floor at 40 would refuse three
 * true descriptions to remove furniture that `field_echo` removes for free.
 */
const MIN_CHARS = 10;

/**
 * A disclaimer only counts as one when it is the whole block. Measured: the six standalone
 * disclaimer blocks run 24 to 267 characters; the one real description that carries a
 * liability sentence — Denkendorf's Pedelec course — is 540.
 */
const DISCLAIMER_MAX_CHARS = 320;

/**
 * How many words a text must carry that the calendar row does not already hold, before code
 * will accept it without asking anything else.
 *
 * Swept over the 63 blocks that reach this rule. The curve has one bend and it is sharp:
 *
 *     novel ≥  4    42 accepted, 6 wrong    85.7% precision, 81.8% recall
 *     novel ≥  6    34 accepted, 1 wrong    97.1% precision, 75.0% recall
 *     novel ≥  8    33 accepted, 1 wrong    97.0% precision, 72.7% recall
 *     novel ≥ 12    30 accepted, 1 wrong    96.7% precision, 65.9% recall
 *
 * Six, because below it precision collapses (the five extra acceptances at four are all
 * furniture) and above it nothing is bought — the same single false accept survives every
 * setting, so raising the bar only costs true descriptions.
 */
const ACCEPT_MIN_NOVEL = 6;

/**
 * …and a length floor beside it. Measured: at `novel ≥ 6` this changes NOTHING between 0 and
 * 80 characters, so it is a guard rather than a working rule, and it is kept only because six
 * novel words inside forty characters would be a word list rather than a sentence.
 */
const ACCEPT_MIN_CHARS = 40;

/**
 * One informative line must be at least this many words long.
 *
 * Swept over the labelled set against the four blocks the first live run wrongly accepted:
 *
 *     words ≥ 5    labelled accepts 33 (0 wrong)   live: 2 of the 4 furniture blocks still in
 *     words ≥ 6    labelled accepts 33 (0 wrong)   live: 1 still in
 *     words ≥ 7    labelled accepts 31 (0 wrong)   live: all 4 out, 2 thin real ones with them
 *     words ≥ 8    labelled accepts 31 (0 wrong)   live: all 4 out, same 2 lost
 *
 * Seven is where the last of them goes. It costs four true descriptions across the two sets,
 * every one of which is a single short phrase, and all four fall to the model rather than
 * being refused. A false accept puts a venue's name and a street on a card as though it were
 * a description of the event; a false reject leaves a blank that was already blank.
 */
const ACCEPT_MIN_SENTENCE_WORDS = 7;

/** Words worth counting: a token with at least two letters or digits in it. */
function wordsIn(line: string): string[] {
  return line.split(/\s+/).filter((w) => w.replace(/[^\p{L}\p{N}]/gu, "").length >= 2);
}

/**
 * A line is address-shaped, and a block that is mostly address-shaped lines is a contact
 * block whatever else it says.
 */
const CONTACT_LINE_RATIO = 0.6;

/**
 * A pointer counts as the whole block only up to here. The phrase matches 10 blocks and the
 * longest of them, at 529 characters, is a real description that happens to END by pointing
 * at the organiser's homepage.
 */
const LINK_STUB_MAX_CHARS = 200;

// ---------------------------------------------------------------------------

/** Casefold, expand the umlauts, drop punctuation. The same shape `normalizeName` uses. */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const WEEKDAYS_MONTHS = new Set(
  [
    "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag", "sonntag",
    "januar", "februar", "maerz", "april", "mai", "juni", "juli", "august",
    "september", "oktober", "november", "dezember", "uhr", "bis", "ganztaegig",
  ],
);

/** Words the calendar row already holds, so repeating them tells the family nothing new. */
function contextWords(ctx: EventContext): Set<string> {
  const blob = [ctx.title, ctx.municipality, ctx.venueText ?? "", ctx.organizer ?? ""].join(" ");
  const out = new Set<string>();
  for (const w of norm(blob).split(" ")) if (w) out.add(w);
  return out;
}

const LABEL_WORDS = new Set(
  [...FIELD_LABELS, ...BUTTON_WORDS]
    .flatMap((s) => norm(s).split(" "))
    .filter((w) => w.length > 0),
);

/**
 * Words this text carries that are neither in the calendar row nor part of the template's own
 * vocabulary. This is the closest thing to "does it say anything" that code can compute, and
 * it is what separates a description from an echo of the row it is attached to.
 */
export function novelWords(text: string, ctx: EventContext): string[] {
  const known = contextWords(ctx);
  const seen = new Set<string>();
  for (const w of norm(text).split(" ")) {
    if (w.length < 4) continue;
    if (/^\d+$/.test(w)) continue;
    if (known.has(w) || LABEL_WORDS.has(w) || WEEKDAYS_MONTHS.has(w)) continue;
    seen.add(w);
  }
  return [...seen];
}

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

/** A line that is only the template's label, its own value, or a button caption. */
function isTemplateLine(line: string): boolean {
  if (TEMPLATE_TOKEN.test(line)) return true;
  if (RECURRENCE_LINE.test(line)) return true;
  for (const label of FIELD_LABELS) if (line.startsWith(label)) return true;
  let rest = line;
  for (const word of BUTTON_WORDS) rest = rest.split(word).join(" ");
  return rest.trim().length === 0;
}

/** A line that only repeats what the calendar row already says, or a bare date or time. */
function isEchoLine(line: string, ctx: EventContext): boolean {
  const n = norm(line);
  if (n === "") return true;
  // A date, a time, or a range of either, and nothing else.
  if (/^[\d.:\s–—-]+(uhr)?$/.test(n)) return true;
  if (/^\d{1,2} \d{1,2} \d{4}( bis \d{1,2} \d{1,2} \d{4})?$/.test(n)) return true;
  for (const field of [ctx.title, ctx.venueText, ctx.organizer, ctx.municipality]) {
    if (!field) continue;
    const f = norm(field);
    if (f.length < 3) continue;
    // The line IS the field, or a piece of it, or the field plus a word or two of chrome.
    // The length guard is load-bearing and was found by measurement: without it, any
    // sentence that happens to contain the event's own title reads as an echo, and
    // `Unsere traditionelle Oktoberwanderung, voraussichtlich am 10.10.2026, ...` was
    // refused along with 10 other real descriptions.
    if (f === n || f.includes(n)) return true;
    if (n.includes(f) && n.length <= f.length + 12) return true;
  }
  return false;
}

function isContactLine(line: string): boolean {
  return (
    POSTCODE_LINE.test(line) ||
    STREET_LINE.test(line) ||
    PHONE_LINE.test(line) ||
    BANK_LINE.test(line) ||
    ROOM_LINE.test(line) ||
    AUTHORITY_LINE.test(line) ||
    PERSON_LINE.test(line) ||
    (EMAIL_ANY.test(line) && line.length < 60)
  );
}

/**
 * What the accept rule is looking at, exposed so the thresholds above can be swept over a
 * labelled set rather than argued about. Not used by the gate itself.
 */
export function proseSignals(
  text: string,
  ctx: EventContext,
): { chars: number; informative: string[]; novel: string[] } {
  const trimmed = text.trim();
  const informative = lines(trimmed).filter(
    (l) => !isTemplateLine(l) && !isEchoLine(l, ctx),
  );
  return {
    chars: trimmed.length,
    informative,
    novel: novelWords(informative.join(" "), ctx),
  };
}

/**
 * The deterministic tier. `accept` or a named refusal where code is sure; NULL for the
 * residue it cannot separate.
 *
 * Order matters only for which reason gets reported — the refusals do not overlap in a way
 * that changes the answer — and it is cheapest-first so the common case costs four regex
 * tests.
 */
export function codeVerdict(text: string, ctx: EventContext): ProseVerdict | null {
  const trimmed = text.trim();
  const code = (accept: boolean, reason: ProseReason): ProseVerdict => ({
    accept,
    reason,
    by: "code",
  });

  if (trimmed === "") return code(false, "empty");
  if (trimmed.length < MIN_CHARS) return code(false, "too_short");
  if (TEMPLATE_TOKEN.test(trimmed)) return code(false, "template_token");
  // Only where the disclaimer IS the block. `Es wird keine Haftung für Schäden und Unfälle
  // übernommen.` is the last sentence of a real 540-character description of a Pedelec
  // course, and an unbounded match refuses it.
  if (trimmed.length <= DISCLAIMER_MAX_CHARS && DISCLAIMER.test(trimmed)) {
    return code(false, "disclaimer");
  }
  if (SUBMISSION.test(trimmed)) return code(false, "submission_instructions");
  if (CALENDAR_FURNITURE.test(trimmed)) return code(false, "calendar_furniture");

  // Computed once, through the same helper the threshold sweep uses, so the numbers this
  // gate decides on and the numbers a sweep reports can never drift apart.
  const { informative, novel } = proseSignals(trimmed, ctx);

  // Nothing here that the calendar row does not already hold. This is the field echo the
  // hw_ template prints above every description, and Contao's title-plus-date header.
  if (informative.length === 0) return code(false, "field_echo");

  // What is left is an address, a phone number and a name. `Gemeinde Dornstadt, Kirchplatz 2,
  // 89160 Dornstadt, Telefonnummer: 07348 9867-0` survives every test above — it is fluent,
  // long enough, and full of words the calendar row does not hold — and this is the rule that
  // stops it.
  const contact = informative.filter(isContactLine).length;
  if (contact / informative.length >= CONTACT_LINE_RATIO) return code(false, "contact_block");

  if (LINK_STUB.test(trimmed) && trimmed.length < LINK_STUB_MAX_CHARS) {
    return code(false, "link_stub");
  }

  // `novel` is counted over the INFORMATIVE lines only, never the whole block: Contao writes
  // its recurrence rule and its buttons into the same block as the description, and counting
  // their words as content accepted three Eningen blocks whose only real line was the
  // organiser's name.
  // A LINE THAT IS A SENTENCE, not merely a block with enough unfamiliar words in it.
  //
  // Added after the first live run, which is the only place this class could show up: on all
  // 17 upcoming contao_epoch events `venue_text` and `organizer` are NULL in the database, so
  // the echo rules above have nothing to compare against and the template's own trailing
  // fields — `Gemeinde Walddorfhäslach - Bücherei / Sonstige Veranstalter / Alte Turnhalle,
  // Dettenhauser Straße 55` — read as eight novel words of content. Four such blocks were
  // accepted and written. Every one of them is a stack of short label-shaped lines, and every
  // real description in the labelled set has at least one line of seven words or more.
  //
  // Measured both ways. Labelled set: accepts 33 → 31, both losses real but title-shaped
  // (`Herbstrundgang - Anschließend gemütliches Beisammensein mit Bewirtung`), precision still
  // 100%. Live: the four furniture accepts go, and two thin real ones with them. They are not
  // REFUSED, they fall to the residue and the model answers for them — which is the whole
  // point of having a residue.
  const longestLine = Math.max(0, ...informative.map((l) => wordsIn(l).length));
  if (
    novel.length >= ACCEPT_MIN_NOVEL &&
    trimmed.length >= ACCEPT_MIN_CHARS &&
    longestLine >= ACCEPT_MIN_SENTENCE_WORDS
  ) {
    return code(true, "prose");
  }

  // Short, and saying something — which is what `Dartturnier` and `Ein Spieleabend für die
  // ganze Familie!` look like, and also what half the thin furniture looks like. Code stops
  // here rather than guessing.
  return null;
}

// ---------------------------------------------------------------------------
// The model tier: the residue only.
// ---------------------------------------------------------------------------

/**
 * Cloud model for the residue, and it is `cloudOnly` for the same reason `photos-web`'s judge
 * is: this is a per-block call over hundreds of blocks, and on the local server it is hours.
 * A run without a key asks nothing and refuses the residue, which is counted separately from
 * a refusal the model made — "the gate did not run" must never look like "the gate found
 * nothing" (see `cloudStats` in `lib/ollama.ts`).
 *
 * FOUR FREE MODELS, THE SAME 29 RESIDUE BLOCKS (11 descriptions, 18 furniture) as the code
 * layer produced BEFORE the sentence rule was added, same prompt for each:
 *
 *     model                   tp  fp  fn  tn   precision  recall   s/block
 *     gemma4:31b               8   0   3  18      100%     72.7%      1.3
 *     gpt-oss:120b             8   0   3  18      100%     72.7%      1.6
 *     gpt-oss:20b              7   0   4  18      100%     63.6%      5.4   (1 empty answer)
 *     nemotron-3-nano:30b      4   8   7  10     33.3%     36.4%      2.2
 *
 * `gemma4:31b` because it ties the biggest model on every count and is the fastest. The two
 * top models are not merely equal in score — they answer the SAME 29 blocks the same way and
 * refuse the same three, so there is no accuracy being traded for the four-times-cheaper call.
 *
 * **The small model was tried first and it fails on the side that matters.**
 * `nemotron-3-nano:30b` accepted eight furniture blocks, among them two Contao headers that
 * are the event's title, its date and its organiser repeated — reasoning, in its own words,
 * that the text "beschreibt eine wiederkehrende Veranstaltung … mit konkretem Termin, Ort und
 * Veranstalter". That is precisely the card `docs/findings.md` says is worse than a blank, so
 * cheap is not the axis this choice is made on.
 *
 * `gpt-oss:20b` also returned one empty answer at `maxTokens: 600` — it reasons before it
 * answers and the budget covers both, the trap `CLOUD_MODELS` in `lib/ollama.ts` warns about.
 * Read as a refusal, which is the correct direction, but it is another reason not to pick it.
 *
 * RE-MEASURED on the current 26-block residue after the sentence rule moved four Contao
 * field-stacks and two one-line descriptions into it: **10 tp, 0 fp, 3 fn, 13 tn at 1.7s per
 * block.** It refuses all four field-stacks and accepts both one-liners, which is exactly the
 * split the residue exists for.
 */
export const MODEL = "gemma4:31b";

/**
 * The prompt the measurement ran on, word for word.
 *
 * It asks about text we already hold and forbids the model to produce any of its own: the
 * only thing that comes back is one of three words. That is the line ADR 0002 draws — a model
 * may find or process, it may never assert.
 */
const MODEL_SYSTEM =
  "Du prüfst Text von der Webseite einer deutschen Gemeinde. " +
  "Solche Seiten enthalten oft KEINE Beschreibung der Veranstaltung, sondern die Anschrift " +
  "des Rathauses, Formularhinweise, Haftungsausschlüsse oder nur Datum und Ort noch einmal. " +
  'Antworte nur mit JSON. Im Zweifel antwortest du "unklar".';

export function modelPrompt(text: string, ctx: EventContext): string {
  return [
    "Die Veranstaltung, wie sie im Kalender steht:",
    `Titel: ${ctx.title}`,
    `Gemeinde: ${ctx.municipality}`,
    `Ort: ${ctx.venueText ?? "(nicht angegeben)"}`,
    `Veranstalter: ${ctx.organizer ?? "(nicht angegeben)"}`,
    "",
    "Der gefundene Text:",
    text.length > 1200 ? `${text.slice(0, 1200)} …` : text,
    "",
    "Sagt dieser Text einer Familie etwas ÜBER DIESE VERANSTALTUNG, was oben noch nicht",
    "steht — was dort passiert, für wen sie ist, was man dort tut?",
    "",
    'Antworte als JSON: {"urteil":"beschreibung"|"beiwerk"|"unklar","grund":"<kurz>"}',
    '"beiwerk" heißt: Anschrift oder Telefonnummer der Gemeinde, Hinweis zum Eintragen',
    'einer Veranstaltung, Haftungsausschluss, Download, Navigation, oder nur eine',
    "Wiederholung von Titel, Datum, Ort oder Veranstalter.",
    '"beschreibung" nur, wenn der Text wirklich von dieser Veranstaltung handelt.',
  ].join("\n");
}

/**
 * Only the word `beschreibung` is a yes. A truncated answer, an unexpected key, a fence the
 * unwrapper missed — every one of those is a refusal, because the cost is asymmetric and a
 * rule that cannot tell two cases apart declines both.
 */
export function modelSaysDescription(raw: string): boolean {
  try {
    return (JSON.parse(raw) as { urteil?: unknown }).urteil === "beschreibung";
  } catch {
    return false;
  }
}

/**
 * The whole gate. Code first; the model only for what code left undecided; a refusal when
 * there is no model to ask.
 *
 * Never throws, and never returns a text — the caller keeps the string it passed in. That is
 * deliberate: the model is not permitted to hand back prose of its own making.
 */
export async function proseGate(
  text: string,
  ctx: EventContext,
  opts: { model?: string } = {},
): Promise<ProseVerdict> {
  const decided = codeVerdict(text, ctx);
  if (decided !== null) return decided;

  const model = opts.model ?? MODEL;
  if (!cloudUsable(model)) return { accept: false, reason: "no_model", by: "code" };

  const raw = await generate(modelPrompt(text, ctx), {
    cloudModel: model,
    cloudOnly: true,
    system: MODEL_SYSTEM,
    format: "json",
    maxTokens: 600,
  });
  if (raw === null) return { accept: false, reason: "no_model", by: "code" };
  return modelSaysDescription(raw)
    ? { accept: true, reason: "model_yes", by: "model" }
    : { accept: false, reason: "model_no", by: "model" };
}

/**
 * The one call a fetch stage needs: of the blocks pulled off a page, which — if any — may be
 * shown as this event's description.
 *
 * Returns the winning block's own text, trimmed and otherwise untouched, or null. Where
 * several pass, the LONGEST wins: on the labelled set no page has two accepted blocks that
 * disagree, and the longer of two descriptions is the one carrying the programme rather than
 * the one-liner.
 *
 * The model is asked ONLY when code accepted nothing on this page, and that is free: code
 * accepts long prose while the whole residue is short, so a model-accepted block could never
 * have won the length comparison anyway. On the labelled set it saves about a third of the
 * calls the naive loop would make and changes no answer.
 */
export async function pickDescription(
  blocks: readonly string[],
  ctx: EventContext,
  opts: { model?: string; stats?: ProseGateStats } = {},
): Promise<string | null> {
  let best: string | null = null;
  const undecided: string[] = [];

  for (const block of blocks) {
    const verdict = codeVerdict(block, ctx);
    if (verdict === null) {
      undecided.push(block);
      continue;
    }
    if (opts.stats) countVerdict(opts.stats, verdict);
    if (!verdict.accept) continue;
    if (best === null || block.trim().length > best.length) best = block.trim();
  }
  if (best !== null) return best;

  for (const block of undecided) {
    const verdict = await proseGate(block, ctx, opts);
    if (opts.stats) countVerdict(opts.stats, verdict);
    if (!verdict.accept) continue;
    if (best === null || block.trim().length > best.length) best = block.trim();
  }
  return best;
}

/**
 * Per-run counters, so a stage can print WHY it refused rather than only how often. A run
 * whose refusals are all `no_model` is a misconfigured run, and it must not read as a page
 * with nothing on it.
 */
export type ProseGateStats = Record<ProseReason, number>;

export const emptyStats = (): ProseGateStats => ({
  empty: 0,
  too_short: 0,
  template_token: 0,
  field_echo: 0,
  contact_block: 0,
  disclaimer: 0,
  submission_instructions: 0,
  calendar_furniture: 0,
  link_stub: 0,
  prose: 0,
  model_yes: 0,
  model_no: 0,
  no_model: 0,
});

export function countVerdict(stats: ProseGateStats, verdict: ProseVerdict): void {
  stats[verdict.reason]++;
}
