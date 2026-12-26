/**
 * What parents and grandparents type, and what that is called in the data.
 *
 * The live server has no language model, so this table is what stands between "Schwimmbad" and
 * the Freibad. It is a list to be read and extended by hand: a line belongs here only when its
 * places, looked at in the real data, are what the word asks for (`docs/findings.md` has the
 * counts). A word the data has nothing for stays out, however common: nobody records ice cream or
 * sledging slopes, and an empty answer is the honest one.
 *
 * All words are written the way `normalizeName` writes them: lower case, `ae oe ue ss`.
 */

/** Facts a word may ask for. Each is answered from what is RECORDED, never from a missing value. */
export type AskedFact = "indoor" | "stroller_ok" | "shade" | "toilets" | "picnic_ok" | "food_onsite" | "free";

export type Meaning = {
  /** What people type. An entry with a space is a phrase. */
  words: readonly string[];
  /** The German reading that travels with the answer, so nobody takes it for more than it is. */
  as: string;
  /** Kinds of the place itself (`pipeline/taxonomy.ts`). */
  kinds?: readonly string[];
  /** Parts of place names. */
  names?: readonly string[];
  /** Tags. Many come from something nearby, so these places are listed last. */
  tags?: readonly string[];
  /**
   * A condition rather than a thing: `Regen` asks for a place that is indoors. It matches the
   * recorded fact and nothing else. A cave whose text says it floods after rain is not an answer.
   */
  fact?: AskedFact;
  /**
   * The word means something else inside other words and texts: "Baden" is half a state, "Auto"
   * is in every Autobahn. It then counts only as a whole word of a name or municipality.
   */
  ambiguous?: true;
};

/** What somebody types who looks for a place that remembers violence, without knowing its name. */
export const REMEMBRANCE_WORDS: readonly string[] = [
  "gedenkstaette", "gedenkstaetten", "gedenkort", "gedenkorte", "gedenken", "mahnmal", "mahnmale", "erinnerungsort", "erinnerungsorte",
  "nationalsozialismus", "ns zeit", "ns verbrechen", "holocaust", "euthanasie",
];

export const MEANINGS: readonly Meaning[] = [
  // Conditions.
  {
    words: ["regen", "regenwetter", "regentag", "regentage", "schlechtwetter", "schlechtes wetter", "schlechtem wetter", "drinnen", "indoor"],
    as: "als drinnen erfasst", fact: "indoor",
  },
  { words: ["kinderwagen", "buggy", "rollator"], as: "als kinderwagentauglich erfasst", fact: "stroller_ok" },
  { words: ["schatten", "schattig", "schattige", "schattigen", "schattiger", "schattiges"], as: "Schatten erfasst", fact: "shade" },
  { words: ["toilette", "toiletten", "wc", "klo"], as: "Toilette am Ort oder in der Nähe erfasst", fact: "toilets" },
  { words: ["kostenlos", "kostenlose", "kostenloser", "kostenfrei", "gratis", "umsonst", "ohne eintritt", "eintritt frei", "freier eintritt", "kein eintritt"], as: "als kostenlos erfasst", fact: "free" },
  { words: ["picknick", "picknicken", "picknickplatz"], as: "Picknickplatz am Ort oder in der Nähe erfasst", fact: "picnic_ok" },
  {
    words: ["einkehr", "einkehren", "gasthaus", "gaststaette", "wirtschaft", "restaurant", "biergarten", "essen", "kaffee", "kuchen", "cafe"],
    as: "Einkehr am Ort oder in der Nähe erfasst", fact: "food_onsite",
  },

  // Water.
  {
    words: ["schwimmbad", "schwimmbaeder", "schwimmen", "baden", "bad", "erlebnisbad", "spassbad"],
    as: "Freibad oder Hallenbad", ambiguous: true, kinds: ["water_park", "swimming"], names: ["freibad", "hallenbad"],
  },
  {
    words: ["planschen", "plantschen", "plansch", "matschen"],
    as: "Wasserspielplatz, Kneippbecken oder Schwimmbad",
    kinds: ["water_park", "swimming", "kneipp"], names: ["wasserspiel", "kneipp", "freibad"],
  },
  { words: ["wasserspielplatz", "wasserspielplaetze"], as: "Wasserspielplatz", names: ["wasserspiel"] },
  { words: ["see", "seen", "teich", "weiher"], as: "See", kinds: ["lake"] },
  { words: ["wasserfall", "wasserfaelle"], as: "Wasserfall", kinds: ["waterfall"] },
  { words: ["kneippen"], as: "Kneippbecken", kinds: ["kneipp"], names: ["kneipp"] },

  // Animals.
  {
    words: ["zoo", "zoos", "tierpark", "tiergarten", "wildpark", "tiere", "tier", "wildgehege"],
    as: "Tiere", kinds: ["zoo", "wildlife"], names: ["gehege"], tags: ["tiere"],
  },
  { words: ["streicheln", "streichelzoo", "streichelgehege", "bauernhof", "ziege"], as: "Streichelzoo, Ziegen oder Ponys", names: ["streichelzoo", "ziegen", "pony"] },
  { words: ["pferd", "pferde", "ponys", "ponyreiten", "reiten"], as: "Ponys", names: ["pony"] },
  { words: ["reh", "rehe", "hirsch", "hirsche"], as: "Wildgehege", names: ["wildgehege", "rotwild", "damwild", "hirschgehege", "rehgehege"] },
  { words: ["wildschweine", "wildsau"], as: "Wildschweine", names: ["wildschwein", "schwarzwild"] },

  // Playing and moving.
  { words: ["spielplatz", "spielplaetze", "toben"], as: "Spielplatz", kinds: ["playground"], names: ["spielplatz"], tags: ["spielplatz"] },
  { words: ["rutsche", "rutschen"], as: "Rutschen", tags: ["rutschen"] },
  { words: ["rodeln", "rodelbahn", "sommerrodelbahn"], as: "Sommerrodelbahn", kinds: ["toboggan"], names: ["rodelbahn"] },
  { words: ["minigolf", "mini golf", "minigolfplatz"], as: "Minigolf", kinds: ["minigolf"] },
  { words: ["trampolin", "trampoline", "trampolinpark"], as: "Trampolinhalle", kinds: ["trampoline"] },
  { words: ["kletterwald", "kletterpark", "klettergarten", "hochseilgarten"], as: "Kletterpark", kinds: ["climb_park"] },
  { words: ["freizeitpark", "vergnuegungspark"], as: "Freizeitpark", kinds: ["theme_park", "toboggan"], names: ["rodelbahn"] },
  {
    words: ["spazieren", "spaziergang", "spazierengehen", "wandern", "wanderung", "wanderweg", "rundweg"],
    as: "Pfade und Lehrpfade", names: ["pfad", "sagenweg", "maerchenweg", "planetenweg", "traufgang"],
  },

  // Fire.
  {
    words: ["grillen", "grillplatz", "grillplaetze", "grillstelle", "grillstellen", "feuerstelle", "lagerfeuer"],
    as: "Grillstelle", kinds: ["bbq", "firepit"], names: ["grill"], tags: ["feuer", "grillstelle"],
  },

  // Things to see.
  { words: ["hoehle", "hoehlen"], as: "Höhle", kinds: ["cave"], tags: ["hoehle"] },
  { words: ["burg", "burgen", "ritter", "ritterburg"], as: "Burg", kinds: ["castle"], tags: ["burg"] },
  { words: ["ruine", "ruinen", "burgruine"], as: "Burg oder Ruine", kinds: ["ruin", "castle"], tags: ["burg"] },
  { words: ["schloesser"], as: "Schloss", kinds: ["palace"], names: ["schloss"] },
  { words: ["turm", "tuerme", "aussichtsturm"], as: "Turm", kinds: ["obs_tower", "hist_tower"] },
  { words: ["aussicht", "ausblick", "aussichtspunkt"], as: "Aussicht", kinds: ["obs_tower", "viewpoint"], tags: ["aussicht"] },
  { words: ["museum", "museen"], as: "Museum", kinds: ["museum"] },
  {
    // Also what opens the memorials of violence in the open lists: `asksFor` in `memorial.ts`.
    words: REMEMBRANCE_WORDS, as: "Ort des Gedenkens",
    names: ["gedenkstaette", "toetungsanstalt", "konzentrationslager", "kriegerdenkmal", "euthanasie"],
  },
  { words: ["zug", "zuege", "eisenbahn", "lok", "dampflok", "lokomotive"], as: "Eisenbahn", names: ["eisenbahn"] },
  {
    words: ["auto", "autos", "motorrad", "motorraeder", "oldtimer", "fahrzeuge"],
    as: "Fahrzeugmuseum", ambiguous: true, names: ["kraftfahrzeug", "oldtimer", "porsche", "mercedes", "zuendapp"],
  },
  { words: ["dino", "dinos", "dinosaurier", "fossilien", "versteinerungen"], as: "Naturkundemuseum", names: ["naturkundemuseum"] },
];

/**
 * Words that say nothing about a place. A question ("Wo kann man bei Regen hin?") has to come
 * down to its one word. Only words that change nothing when they are dropped: `nicht`, `ohne`
 * and `Winter` are not here, because an answer that ignored them would be wrong.
 */
export const FILLER_WORDS: ReadonlySet<string> = new Set(
  `der die das den dem des ein eine einen einem einer eines und oder mit fuer von vom zum zur bei beim
   im in ins am an auf aus nach um zu wo was wie wir man ich uns unser unsere unseren unserem es ist sind
   kann koennen koennte koennten gibt geht gehen hin wohin fahren machen unternehmen erleben finden suche
   suchen sucht will wollen moechte moechten bitte mal auch noch gern gerne gut gute guter guten schoen schoene schoener
   schoenen schoenes toll tolle toller tollen etwas irgendwas irgendwo irgendwohin welche welcher welches wer
   kinder kindern kind kids kleinkind kleinkinder kleinkindern klein kleine kleinen kleiner familie familien
   oma opa grosseltern enkel enkeln enkelkinder enkelkindern
   heute morgen wochenende samstag sonntag nachmittag vormittag tag
   ausflug ausfluege ausflugsziel ausflugsziele ort orte orten platz idee ideen tipp tipps
   naehe umgebung hier rund`.split(/\s+/),
);

/** With one of these a condition is asked the other way round, and only "yes" is recorded. */
export const NEGATIONS: ReadonlySet<string> = new Set(["ohne", "nicht", "kein", "keine", "keinen", "keinem", "keiner"]);
