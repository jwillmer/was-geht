/**
 * Is a municipal event something this household could take a 1-, 3- and 6-year-old to?
 *
 * 2 493 events landed from 66 town calendars, and the honest expectation going in was that
 * most would be Vereinsversammlungen, Blutspende and Gemeinderatssitzungen. A sample of 150
 * upcoming events was hand-labelled by reading each one — title, organiser and description
 * — and 29 of the 150 were suitable for a 1-, 3- and 6-year-old. 19%. Publishing the other
 * 81% would be worse than publishing nothing, because this app's whole premise is that a dud
 * costs a family more than a gap does.
 *
 * THIS FILE MOSTLY REFUSES. It answers `false` where the text rules the event out, `true` only
 * where the source itself states an audience age at or below the eldest child, and `null`
 * everywhere else. `null` is the common answer and it is an honest one: `Offener Treff`,
 * `BücherEcke`, `Maltreff`, `Zuhören.draussen` and `S6 | Höchste Eisenbahn` are undecidable
 * from what the municipality published, and a rule that cannot tell two cases apart must
 * decline both (ADR 0002).
 *
 * Read the labels before trusting them, including your own. The first pass at that sample was
 * labelled from titles alone and got four wrong in both directions: `Inklusiver Spieletreff`
 * turned out to be Canasta and Rummé with coffee and cake, and the `Glockenspiel live` of the
 * Esslinger Liederkranz turned out to be a carol singalong in front of the town hall. A fifth
 * correction cost more than the other four together — see the school-enrolment refusal.
 *
 * WHERE THIS STANDS, measured over every row rather than a sample. Of the 2 490 events that
 * have not yet finished — which is the population the deck serves, and NOT the same as those
 * that have not yet started — it refuses 635, accepts 267 and declines to say on 1 588. All
 * 142 distinct accepted titles were read; 7 rows are wrong, so acceptance runs at 97%. The
 * seven are named rather than hidden, because the next person should know what it still gets
 * wrong:
 *
 *   2  `Kinderuni`               probably eight-to-twelve, but the source never says so, and
 *                                refusing on what is usually true is the assertion ADR 0002
 *                                forbids
 *   3  camps and Freizeiten      `Kinderferiencamp`, `Kinder-Fussballcamp`, a Besinnungs-
 *                                wochenende: multi-day, booked in advance, not a Saturday
 *   1  `Ein Nachmittag mit den Kindergartenkindern`   open only to the enrolled, and one row
 *                                rather than a pattern
 *   1  a tower climb accepted on `ab 6 Jahren`        true for the eldest, and this family
 *                                has a one-year-old as well
 *
 * Mind which population you measure. An audit filtered on `starts_at >= today` looked clean
 * and missed every event ALREADY RUNNING — the long exhibition rows — and those are the ones
 * the deck labels `heute` and shows first. Four childcare notices were sitting there.
 *
 * A model was measured against the same 150 and did worse: `gpt-oss:120b` 67% precision at 21%
 * recall, `gemma4:31b` 44% at 14%, both refusing two children's plays whose whole description
 * is the words `ab 5 Jahren`. The cost ladder in `lib/ollama.ts` says code first; here code is
 * also where it stops.
 */

import { clockOfStamp } from "../core/time.ts";

/** The eldest child. An event whose stated minimum age is above this is for other people. */
export const OLDEST_CHILD = 6;

/**
 * `event.family_ok` for an event open to everyone, beside 1 (accepted) and 0 (refused). The read
 * path in `core/events.ts` lists 1 and 2 and spells this value out in its SQL.
 */
export const FAMILY_OPEN = 2;

export type FamilyVerdict = {
  /**
   * `false` to refuse, `true` only on a stated age or audience, `"open"` where nothing names an
   * audience but the event is an outing for everyone by its kind (see `OPEN_KINDS`), and `null`
   * where the text does not say.
   */
  ok: boolean | "open" | null;
  /** Why, for `event.family_verdict`. Null when nothing in the text decided it. */
  reason: string | null;
};

/** The published text a verdict may be drawn from. Nothing here is inferred or fetched again. */
export type EventText = {
  title: string;
  summary?: string | null;
  /**
   * The source's own statement of who the event is for, and ONLY that — a `Zielgruppe:` line
   * or a category naming an audience. Never a description: see `judgeEvent`.
   */
  audience?: string | null;
  organizer?: string | null;
  /** The stated start, read only to keep a late-evening fest from counting as open. */
  starts_at?: string | null;
  all_day?: boolean | number | null;
};

const UNDECIDED: FamilyVerdict = { ok: null, reason: null };

/**
 * The lowest age the title admits, or null.
 *
 * Worth its own function because the Ludwigsburg workshops state it outright — `für Kinder ab
 * 8 Jahren`, `von 9-16 Jahren`, `(10+)` — and that is the single most reliable signal in the
 * whole corpus. It is also the one place where refusing a genuine children's event is right:
 * a clay workshop for eight-year-olds is a children's event, and it is not OUR children's
 * event.
 */
export function minAudienceAge(title: string): number | null {
  const ranges: RegExp[] = [
    /\bab\s+(\d{1,2})\s*(?:Jahren?|J\.)/i,
    /\bvon\s+(\d{1,2})\s*[-–bis]{1,3}\s*\d{1,2}\s*(?:Jahren?|J\.)/i,
    /\b(\d{1,2})\s*[-–]\s*\d{1,2}\s*(?:-?\s*)?(?:Jahren?|Jährige)/i,
    /\((\d{1,2})\+\)/,
    /\bfür\s+Kinder\s+ab\s+(\d{1,2})/i,
    /\bzwischen\s+(\d{1,2})\s+und\s+\d{1,2}\s*(?:Jahren?|J\.)/i,
  ];
  for (const re of ranges) {
    const n = Number(re.exec(title)?.[1]);
    // A "Jahre" that is really a birthday — "20 Jahre Kultur im Narrenstall" — reads as an
    // age of 20 to any of these patterns, so anything past `ab 18 Jahren` is an anniversary
    // rather than an audience. 18 itself is kept, because it is how a source says "adults".
    if (Number.isInteger(n) && n >= 1 && n <= 18) return n;
  }
  return null;
}

/**
 * The source naming children or families as the audience.
 *
 * This IS an acceptance signal, on the same footing as a stated age: `Kinderkleiderbörse`,
 * `Kinderbibelwoche`, `Bilderbuchkino`, `Familientag der Gesamtkirchengemeinde` are the
 * municipality saying who the event is for. Measured on the 150: it lifts what code can accept
 * from 4 to 15 and, far more to the point, from ZERO events inside twenty minutes to eight in
 * the next thirty days — which is the difference between a feature and an empty shelf.
 *
 * It also overrides ONE refusal category, `religious service`, because `Schulanfangs-
 * gottesdienst` and `Familien-Gottesdienst zum Abschluss der Kinderbibelwoche` are exactly the
 * mornings a six-year-old is the entire point. It overrides nothing else: `Betriebsausflug der
 * Gesamtgemeindeverwaltung mit Hausmeisterdiensten, Bauhof, Kindergärten` is a staff outing
 * that happens to name a kindergarten, and an explicit refusal in the title beats an
 * incidental word.
 */
const CHILD_MARKERS =
  /\bKinder|\bKind\b|Kids|Familie|Eltern-Kind|Krabbel|Kita|Kinderg|Bilderbuch|Vorles|Märchen|Puppen|Kasperle|Storytime|Geschichteninsel|Spielplatz|Ferienprogramm|Ferienspa|Kinderfest|Einschulung|Schulanfang|Laternen|Nikolaus|Ostereier|Schnitzeljagd/i;

/**
 * `Kinder-` compounds that are not about a child's afternoon, removed before `CHILD_MARKERS`
 * reads a title.
 *
 * `\bKinder` matches the start of any compound, and some compounds are about adults:
 * `Kulturfahrt: Kinderstuben berühmter Schwaben` (Pfullingen, 2026-12-04) is a coach trip to
 * famous Swabians' childhood homes and was accepted as a children's event. A "gute Kinderstube"
 * is manners; Kinderarzt, Kinderwunsch, Kindergeld and Kinderheilkunde are medicine and money; a
 * Kindergarten-Anmeldung is enrolment paperwork. Kinderstube is removed only in those figurative
 * phrases, because "Kinderstube im Wildpark" is the young animals' enclosure. Kinderschutz is NOT
 * here: the Kinderschutzbund is the ORGANISER of a Flohmarkt or a Spielenachmittag for children. Removing the compound only
 * withdraws the acceptance it would have given: any OTHER child word in the title still counts.
 */
const NOT_ABOUT_CHILDREN =
  /gute[nrs]? Kinderstube|Kinderstuben berühmter|Kinder(?:arzt|ärzt)\p{L}*|Kinderwunsch\p{L}*|Kindergeld\p{L}*|Kinderheilkunde|Kindergarten-?Anmeldung\p{L}*/giu;

/**
 * An audience statement that excludes this household. Children win first, so a `Zielgruppe`
 * reading `Erwachsene, Kinder, Familien` never reaches this.
 */
const ADULT_AUDIENCE = /Erwachsene|\bab 18\b|Fachpublikum|Fachkräfte/i;

/**
 * What a title has to say to be refused on the title alone.
 *
 * Every entry is a category counted in the corpus, not a guess at what municipalities publish.
 * They are deliberately narrow: `Sitzung` refuses a council meeting, but `Konzert` is NOT here,
 * because a brass band in the market square on a Sunday afternoon is a real family outing and
 * an oratorio is not, and the word alone does not separate them. Those go to the model.
 */
const REFUSALS: Array<{ re: RegExp; reason: string; titleOnly?: true; childOverridable?: true }> = [
  // Local government, which publishes more of these than anything else.
  //
  // TITLE ONLY, and the exception is the whole point: an organiser named `Ortschaftsrat und
  // Bürger für Bergfelden` publishes a Bürgerwanderung, and a council is the publisher of
  // every calendar in this corpus. Who published a thing says nothing about what it is.
  {
    re: /Gemeinderat|Ortschaftsrat|Kreistag|Ausschuss|\bSitzung\b|Bürgersprechstunde|Volkstrauertag|Bürgerversammlung|Wahlausschuss/i,
    reason: "council business",
    titleOnly: true,
  },
  // Childcare and holiday-programme administration, which is not an outing however many
  // children it concerns. `Sommerferien alle Kitas und Kernzeit` is a notice about opening
  // hours; `Ferienprogramm` is a season of bookable activities, not a thing happening on a
  // day. All four rows of this class run for WEEKS, so every one of them was showing as
  // `heute` at the front of the deck \u2014 the most prominent slot in the app.
  //
  // The programme pattern is anchored to the whole title on purpose: `Ferienspa\u00df f\u00fcr Kinder
  // im Rahmen des Ferienprogrammes der Gemeinde G\u00e4ufelden` names an actual afternoon and
  // survives, while a row titled only `Sch\u00fclerferienprogramm` does not.
  {
    re: /betreuung|Kernzeit|Schlie(?:\u00df|ss)zeit|^(?:Kinder|Sch\u00fcler)?ferienprogramm(?:\s+\w*ferien|\s+\d{4})?$/i,
    reason: "childcare or programme admin, not an outing",
    // TITLE ONLY, and not for the usual reason: the organiser is appended after a newline,
    // and `$` without the `m` flag would then never match the anchored programme pattern.
    titleOnly: true,
  },
  // School enrolment. This is the correction that cost the most to find: an Einschulungsfeier
  // or Schulanfangsgottesdienst reads like the perfect six-year-old event and is nothing of
  // the sort — you attend the one school your child was enrolled at, and the other 47 in the
  // hour are somebody else's morning. Seven of the seventy audited acceptances were these.
  {
    re: /Einschulung|Schulanfang|Schulanfänger|Erstklässler|Schulaufnahme/i,
    reason: "school enrolment, not an open event",
  },
  // Aimed at the parent, not the child. Elternbildung names children all over its titles and
  // is the one class the child-marker acceptance reliably gets wrong: `Resilienz bei Kindern -
  // wie Eltern innere St\u00e4rke f\u00f6rdern k\u00f6nnen` is an evening for adults.
  //
  // TITLE ONLY, and that is measured rather than cautious: `Werkstatt f\u00fcr Kinder` describes
  // itself as `Freie Zeit f\u00fcr Eltern`, so the same words in a description mean the opposite.
  // Across the corpus these patterns match 11 distinct titles and every one is an adult event.
  //
  // It sits after the stated age deliberately. `Leo stark! Resilienz und Selbstbehauptung` is
  // a course for five- to seven-year-olds, and its stated age settles it before this runs.
  {
    re: /\bwie Eltern\b|\bf\u00fcr Eltern\b|\bElternabend\b|\bElternkurs\b|\bWie Kinder\b|\bmein Kind\b|Familienalltag|Info(?:rmations)?veranstaltung|\bErziehung|verstehen und begleiten|Hochsensib|neurodivergent/i,
    reason: "aimed at parents, not children",
    titleOnly: true,
  },
  // Association and staff business: the meeting, not the festival the association runs.
  {
    re: /Mitgliederversammlung|Jahreshauptversammlung|Hauptversammlung|Generalversammlung|Vereinsversammlung|Vorstandssitzung|Mitarbeitertreff|Betriebsausflug|Stammtisch|Monatstreffen|Delegiertenversammlung/i,
    reason: "association business",
  },
  // Civic services. A parent does not spend a Saturday on the paper collection.
  {
    re: /Blutspende|Altpapier|Sperrmüll|Grünschnitt|Schrottsammlung|Häcksel|Wertstoffhof|Müllabfuhr|Christbaumsammlung|Kleidersammlung/i,
    reason: "civic collection",
  },
  // Appointments and advice sessions.
  {
    re: /Sprechstunde|Sprechtag|Rentenversicherung|Rentenberatung|Steuerberatung|Schuldnerberatung|Digitalsprechstunde|Bürgerbüro/i,
    reason: "consultation",
  },
  // Explicitly for older adults.
  {
    re: /Senior|Rentner|Wechseljahre|Ü60|60\+|Altenclub|Seniorennachmittag|Longevity/i,
    reason: "for seniors",
  },
  // Explicitly for adults, or built around alcohol.
  {
    // `Genussf\u00fchrung: M\u00e4rchenZauber & WeinGenuss` is a wine walk, and `M\u00e4rchen` was enough to
    // carry it past the child markers. A Weinfest is deliberately NOT here: the village wine
    // festival is somewhere a family goes.
    re: /\bab 18\b|Erwachsene|Weinprobe|Weinabend|Weingenuss|Genussf\u00fchrung|Bierprobe|Whisky|Cocktail|After.?Work|Absacker|\bBesen\b/i,
    reason: "for adults",
  },
  // Religious ritual, minus the two school-year services CHILD_MARKERS rescues.
  {
    re: /Gottesdienst|Andacht|Rosenkranz|Konfirmand|Firmung|Bibelkreis|Bibelstunde|Trauerfeier|Bestattung|Beerdigung|Seelsorge|Männerkreis|Frauenkreis/i,
    reason: "religious service",
    childOverridable: true,
  },
  // Firearms and hunting.
  { re: /Schießen|Schützenfest.*Preis|Jagdhorn|Hegering/i, reason: "shooting" },
  // A title that OPENS as an adult excursion. `Kulturfahrt` and `Studienreise` are coach trips
  // with a guide; a child word elsewhere in the title (`Kulturfahrt für Familien`) still wins,
  // because the trip is then said to be for them. A `Vortrag` needs no entry here: the talks
  // rule below refuses it anywhere in the title, child word or not.
  {
    re: /^\s*(?:Kulturfahrt|Studienreise)/i,
    reason: "excursion for adults",
    titleOnly: true,
    childOverridable: true,
  },
  // Talks, courses and classes: an adult sits and listens, a three-year-old does not.
  //
  // Mind the German compound. `Schulung` needs its word boundary or it fires on `Einschulung`
  // and refuses the one September morning that is entirely about a six-year-old.
  {
    re: /Vortrag|Lesung|Seminar|Vernissage|Finissage|Gesprächskreis|Infoabend|Informationsabend|Podiumsdiskussion|Fortbildung|\bSchulung\b|Yoga|Qigong|Pilates|Meditation|Line Dance|Gymnastik|Sprachkurs|Nähkurs|Computerkurs|PC-Café|Digitaler Treffpunkt/i,
    reason: "talk or course",
  },
];

/**
 * The few phrases worth reading a whole DESCRIPTION for.
 *
 * Deliberately tiny. Running the full refusal list over 479 characters of prose would refuse
 * any event whose blurb merely mentions a talk; these four are a description stating outright
 * who the event is for, and they caught `Die kleine Märchenstube für Genießer*innen` (whose
 * text reads `uralte Märchen für Erwachsene`) and `Schläft es schon durch?` (`Dieser Vortrag`)
 * — two adult events whose titles say nothing of the kind.
 */
const DESCRIPTION_REFUSALS: Array<{ re: RegExp; reason: string }> = [
  { re: /für Erwachsene|nur für Erwachsene/i, reason: "description says for adults" },
  { re: /\b(?:Dieser|Der) Vortrag\b|Vortragsreihe/i, reason: "description says it is a talk" },
];

/**
 * Kinds of event a family goes to by nature, whoever else goes too.
 *
 * The third answer, and deliberately NOT an acceptance. `Eninger Weihnachtsmarkt` names no
 * audience and no age, so it can never be `true`; it is also not undecidable in the way
 * `Offener Treff` is, because what a Weihnachtsmarkt IS settles the question for a parent.
 * The card says so in its own words — "Für alle", never "für Kinder" — so the family can tell
 * a stated audience from a kind of event (ADR 0002: the label claims only what the title says).
 *
 * Every entry is a whole kind, never a loose word: `Markt` alone would take the Weinmarkt, the
 * Antikmarkt and the Wochenmarkt, none of which is an outing. `Tag der offenen Tür` is taken
 * only at a fire brigade: at a school, a Kita or a care home it is an enrolment or a visit,
 * the Einschulung lesson in another form. The child-word kinds (Kasperle, Puppentheater,
 * Laternenlauf, Nikolaus, Kinderflohmarkt, Kinderfasching, Ostereiersuche, Familientag) already
 * ACCEPT through `CHILD_MARKERS` and never get this far.
 *
 * Read over the TITLE only, and that is measured: reading the description as well doubled the
 * matches, mostly wrongly — a city calendar's blurbs mention its Weihnachtsmarkt beside a jazz
 * session, a library night and a building exhibition. See `docs/findings.md`.
 */
const OPEN_KINDS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /Weihnachtsm(?:a|ä)rkt|Adventsm(?:a|ä)rkt|Christkind(?:les|l)?m(?:a|ä)rkt|Nikolausm(?:a|ä)rkt/i,
    reason: "Christmas market",
  },
  { re: /Kasperl?theater|Figurentheater|Marionettentheater/i, reason: "puppet theatre" },
  { re: /Martinsumz(?:u|ü)g|Martinsritt/i, reason: "lantern procession" },
  { re: /Spielzeugbasar|Spielzeugb(?:o|ö)rse|Spielzeugmarkt/i, reason: "toy market" },
  { re: /Osterfeuer/i, reason: "Easter custom" },
  // Not followed by `ival`: a Sommerfestival is an open-air concert, not the town's afternoon.
  {
    re: /(?:Dorffest|Stadtfest|Stra(?:ß|ss)enfest|Sommerfest|Herbstfest)(?!ival)/i,
    reason: "village or town fest",
  },
  { re: /Tag der offenen T(?:ü|ue)r.*Feuerwehr|Feuerwehr.*Tag der offenen T(?:ü|ue)r/is, reason: "fire brigade open day" },
  // A show or a concert built for joining in. Not `Mitmach` alone: `Mitmach-Fahrradwerkstatt`
  // is a repair session and `eine Mitmach-Tour zwischen Wirtshaus und Kaserne` a pub walk.
  {
    re: /Mitmach-?(?:theater|konzert|zirkus)|Mitsing-?(?:theater|konzert)|zum Mitsingen|zum Mitmachen/i,
    reason: "join-in show",
  },
];

/**
 * What keeps an open kind undecided — not a refusal, only no reason to say "open".
 *
 * A fest is a family afternoon or a party night, and the word does not tell them apart; these
 * are the ones that do. A party's or a firm's Sommerfest is for members and staff, and a trip
 * to a market (`Besuch Weihnachtsmarkt in Ludwigsburg`, `Ausflug zum Weihnachtsmarkt`) or a
 * concert inside one (`Adventskonzert im Rahmen des Winterbacher Weihnachtsmarkts`) is not the
 * market. A care home's or a hospice's fest is for its residents; a festival, a stage programme
 * (`Stadtfest-Rockbühne`, `Bühnenprogramm`) or a rock or metal night is the party half of a
 * town fest. `Rock` is the start of a word, so `Rockbühne` and `Rocknacht` block and `Rocky`
 * does not.
 */
const OPEN_BLOCKERS =
  /Pflegeheim|Seniorenheim|Seniorenzentrum|Altenheim|Hospiz|Festival|\bMetal|\bRock(?!y)|B(?:ü|ue)hne|\bAusflug|\bBesuch\b|\bFahrt\b|Busfahrt|im Rahmen de|Party|\bDJ\b|Disco|Ü\s?\d\d|\bBar\b|Clubbing|\bCDU\b|\bSPD\b|\bFDP\b|\bAfD\b|(?:die|der|den) Grünen|Freie Wähler|Ortsverband|Ortsverein|Betrieb|Firmen|Mitarbeiter/i;

/** A start at or after this Berlin clock is an evening out, whatever the event is called. */
const OPEN_LATEST_START = "19:00";

function openKind(ev: EventText): FamilyVerdict {
  const kind = OPEN_KINDS.find(({ re }) => re.test(ev.title));
  if (!kind) return UNDECIDED;
  if (OPEN_BLOCKERS.test(`${ev.title}
${ev.organizer ?? ""}`)) return UNDECIDED;
  if (ev.starts_at && !ev.all_day) {
    const clock = clockOfStamp(ev.starts_at);
    if (clock !== null && clock >= OPEN_LATEST_START) return UNDECIDED;
  }
  return { ok: "open", reason: `open to everyone: ${kind.reason}` };
}

/**
 * Judge the published text, and only the published text.
 *
 * Order matters and is argued.
 *
 * The stated age goes first because it is the only thing in this corpus that decides the
 * question outright, in BOTH directions, without anybody inferring anything. 136 of the 2 479
 * upcoming events state one — 60 in the title, 76 only in the description, which is why the
 * first version of this function, reading titles alone, refused `Dornröschen` and
 * `Pettersson kriegt Weihnachtsbesuch`: two children's plays whose whole description is the
 * words `ab 5 Jahren`. Above six it refuses even a children's event, because
 * `für Kinder ab 8 Jahren` is a children's event and is not for THIS family. At or below six
 * it accepts, and that is the one `true` this file will return: the source has stated that
 * children of that age are the audience. It is reading a fact, not forming an opinion.
 *
 * Then a child marker rescues the broad keywords, then the refusals run over the title and the
 * organiser — the organiser matters because the 479 `hw_typo3` rows carry no description at
 * all and `Schützenverein 1960 Hemmingen` is the only thing on the record that says what the
 * event is. What is left gets one more look, for a kind of event that is open to everyone
 * (`OPEN_KINDS`); everything else is `null`.
 */
export function judgeEvent(ev: EventText): FamilyVerdict {
  const stated = `${ev.title}
${ev.summary ?? ""}`;
  const minAge = minAudienceAge(stated);
  if (minAge !== null) {
    return minAge > OLDEST_CHILD
      ? { ok: false, reason: `stated minimum age ${minAge}` }
      : { ok: true, reason: `source states from age ${minAge}` };
  }

  // A STATED AUDIENCE, which is evidence of the same kind as a stated age and settles the
  // question the same way, in both directions.
  //
  // It is read only from `audience`, never from the description, and that restraint is
  // measured: scanning the 2 521 upcoming descriptions for the same child words accepted 193
  // more events, and reading them shows why they are wrong — `BücherEcke` stocks Kinderbücher,
  // the `Martin Auer Quintett` plays "Kind of Blue", `Stoffmarkt Holland` sells Kinderstoffe.
  // A German compound in prose is not an audience. A source that names its audience is.
  const audience = ev.audience ?? "";
  if (audience !== "") {
    if (CHILD_MARKERS.test(audience)) {
      return { ok: true, reason: `source states the audience: ${audience}` };
    }
    if (ADULT_AUDIENCE.test(audience)) {
      return { ok: false, reason: `source states the audience: ${audience}` };
    }
  }

  for (const { re, reason } of DESCRIPTION_REFUSALS) {
    if (ev.summary && re.test(ev.summary)) return { ok: false, reason };
  }

  const withOrganizer = `${ev.title}
${ev.organizer ?? ""}`;
  const forChildren = CHILD_MARKERS.test(withOrganizer.replace(NOT_ABOUT_CHILDREN, " "));
  for (const { re, reason, titleOnly, childOverridable } of REFUSALS) {
    if (forChildren && childOverridable) continue;
    if (re.test(titleOnly ? ev.title : withOrganizer)) return { ok: false, reason };
  }
  if (forChildren) {
    return { ok: true, reason: "source names children or families as the audience" };
  }
  // Last, so every refusal and every stated audience above has already had its say.
  return openKind(ev);
}
