import type { Db } from "../db/index.ts";
import { normalizeName } from "../lib/geo.ts";
import { queryWords } from "./search.ts";
import { REMEMBRANCE_WORDS } from "./search-words.ts";

/**
 * A place that remembers violence: a concentration camp, a killing centre, a war memorial.
 * Decided from the MAIN place only — a plaque 33 m from a castle does not make the castle one.
 *
 * Tight on purpose (review 2026-11-26): bare `historic=memorial` also covers the Bismarckturm,
 * a Schiller statue, a bench and a Stolperstein, and "Gedenkstätte Uhland" remembers a poet.
 * What counts:
 *  - OSM `memorial=concentration_camp` or `memorial=war_memorial` (the latter only because it
 *    is the main place: a war memorial next door says nothing about the playground);
 *  - a name with Tötungsanstalt, Konzentrationslager, KZ (as a word), Euthanasie or
 *    Kriegerdenkmal;
 *  - "Gedenkstätte" together with NS, Nazi, Nationalsozialismus, Opfer, Holocaust,
 *    Zwangsarbeit, Deportation, Synagoge or jüdisch.
 * Not: Mahnmal on its own ("Mahnmalweg"), memorial=tower|statue|bench|plaque|stolperstein|
 * bust|stone, or "Gedenkstätte <person>".
 */
const VIOLENCE_NAME_RE = /toetungsanstalt|konzentrationslager|\bkz\b|euthanasie|kriegerdenkmal/;
const GEDENKSTAETTE_OF_VIOLENCE_RE =
  /\b(ns|nazi\w*|nationalsozialis\w*|opfern?|holocaust|zwangsarbeit\w*|deportation\w*|synagoge\w*|juedisch\w*|juden)\b/;
const MEMORIALS_OF_VIOLENCE = new Set(["concentration_camp", "war_memorial"]);

export function isMemorialOfViolence(tags: Readonly<Record<string, string | undefined>>, nameNorm: string | null): boolean {
  if (MEMORIALS_OF_VIOLENCE.has(tags["memorial"] ?? "")) return true;
  if (nameNorm === null) return false;
  if (VIOLENCE_NAME_RE.test(nameNorm)) return true;
  return /gedenkstaette/.test(nameNorm) && GEDENKSTAETTE_OF_VIOLENCE_RE.test(nameNorm);
}

type Row = { id: number; name: string; municipality: string | null; anchor: string | null; memorial: string | null };

/** What `asksFor` compares a search with: every name of the place, and its town. */
export type Memorial = { names: string; municipality: string | null };

/**
 * The published places that remember violence, among `ids` or among all, by id. Asked of the main
 * place's own name and OSM element, as the pipeline does when it takes them out of the stack, and
 * of the card's name, which a person may have changed.
 */
export function memorialsOfViolence(db: Db, ids?: number[]): Map<number, Memorial> {
  const rows = db
    .prepare(
      `SELECT o.id, o.name, o.municipality, p.name AS anchor, json_extract(p.tags, '$.memorial') AS memorial
         FROM outing o
         LEFT JOIN outing_poi op ON op.outing_id = o.id AND op.role = 'anchor'
         LEFT JOIN poi p ON p.id = op.poi_id
        WHERE o.status = 'published'${ids === undefined ? "" : ` AND o.id IN (${ids.map(() => "?").join(", ")})`}`,
    )
    .all(...(ids ?? [])) as Row[];
  return new Map(
    rows
      .filter((r) => {
        const tags = typeof r.memorial === "string" ? { memorial: r.memorial } : {};
        return [r.name, r.anchor ?? ""].some((name) => isMemorialOfViolence(tags, normalizeName(name)));
      })
      .map((r) => [r.id, { names: `${r.name} ${r.anchor ?? ""}`, municipality: r.municipality }]),
  );
}

/** What many a harmless place is called as well: "Schloss" asks for castles, not for the memorial in one. */
const COMMON_WORDS = new Set(
  "schloss burg ruine turm kirche kloster kapelle park garten wald berg see platz stein weg friedhof haus muehle hoehle museum".split(" "),
);
/** Two letters that nobody types by chance; `queryWords` drops words this short. */
const SHORT_WORDS = ["kz", "ns"];

/**
 * Whether somebody who searches for `q` means this very place: one of the words is in its name, and
 * is neither its town nor a word for any castle or wood. A family that asks what there is in that
 * town, or for a castle, did not ask for it. Somebody who asks for a place of remembrance did,
 * whatever it is called.
 */
export function asksFor(q: string, { names, municipality }: Memorial): boolean {
  const asked = ` ${normalizeName(q)} `;
  if (REMEMBRANCE_WORDS.some((w) => asked.includes(` ${w} `))) return true;
  const name = new Set(normalizeName(names).split(" "));
  const town = new Set(normalizeName(municipality ?? "").split(" "));
  const words = [
    ...queryWords(q).flatMap((w) => normalizeName(w).split(" ")).filter((w) => w.length > 2 && !COMMON_WORDS.has(w) && !town.has(w)),
    ...normalizeName(q).split(" ").filter((w) => SHORT_WORDS.includes(w)),
  ];
  return words.some((w) => name.has(w));
}
