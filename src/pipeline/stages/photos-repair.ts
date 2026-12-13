import type { Db } from "../../db/index.ts";
import { tx } from "../../db/index.ts";
import { finishRun, startRun } from "../run.ts";
import {
  commonsTitle,
  identifyingWords,
  isWikimediaHosted,
  searchName,
  titleMentionsPlace,
} from "./photos.ts";

/**
 * Remove the photographs the ungated clustering promotion wrote before it had any gates.
 *
 * Fixing `cluster.ts` stops the next run doing it again; it does nothing about the rows
 * already on the cards. Twelve of those were served from mapio.net, a district council CMS,
 * a town wiki and a Wayback capture of Panoramio, and every one carried `rights = 'free'`
 * and the credit line "Wikimedia Commons" — so `DELETE FROM image WHERE rights =
 * 'unverified'` did not touch them, and the sentence in migration 0008 calling that query
 * "a complete and sufficient purge" was, until this ran, false. The rest are correctly
 * hosted photographs of the wrong place: `Burg Bonlanden` showing the Fildorado swimming
 * pool, `Ruine Berg` showing the Stuttgart tram museum.
 *
 * A COMMAND RATHER THAN A MIGRATION, for three reasons.
 *
 * The name gate is TypeScript. `normalizeName`, `identifyingWords` and `commonsTitle` cannot
 * be written in SQLite's SQL, so a migration could only carry a hardcoded list of row ids —
 * and a migration also runs on a database rebuilt from scratch, where those same ids denote
 * completely different photographs. That is a data-destruction bug waiting for the first
 * `db:reset`.
 *
 * It prints before it deletes. Removing image rows is destructive; they are re-derivable by
 * re-running the stages, but the number should be stated rather than discovered, so the
 * default is a dry run and `--delete` is a separate decision by a human.
 *
 * And it calls the same two predicates the fixed stage calls. A repair that reimplemented
 * the gate would drift from it the first time either was touched, and the drift would be
 * invisible — the pictures look the same either way.
 *
 * WHAT IT SELECTS, in two halves, because `photos:licences` split the problem in two.
 *
 * Half one is `licence IS NULL`: every other writer of a wikimedia row passes a licence gate
 * before inserting, so a free wikimedia row with no licence can only have come from
 * clustering. Unambiguous, and it needs no date. It deliberately does NOT key on
 * `attribution = 'Wikimedia Commons'` — the fixed stage no longer writes that string, and
 * keying the repair to it would have made the order of the two changes matter.
 *
 * Half two had to be added after the fact. `backfillPhotoLicences` selects a SUPERSET of
 * half one — `rights = 'free' AND (licence IS NULL OR author IS NULL)` — and applies NO name
 * gate, so for a correctly hosted photograph of the WRONG PLACE it resolves a real licence
 * and a real author and writes them onto the row. That row then has a licence, and half one
 * can never see it again. 88 rows had already gone that way. They are reached here by
 * `distance_m IS NULL`, which is clustering's signature: `photos` and `wikipedia:geo` both
 * always record how far away the photograph was taken.
 *
 * So: RUN THIS BEFORE `photos:licences`, never after. The ordering is not a preference.
 *
 * `distance_m IS NULL` also catches `photos:tags`, which is the reason for the date bound.
 * That stage stores the members of a Commons CATEGORY without re-checking each file's name,
 * on purpose and correctly — membership of `Category:Ruine Wielandstein` is already somebody
 * saying the file depicts it, and re-checking would throw away every photograph of a detail.
 * Those rows fail `titleMentionsPlace` legitimately. No column tells the two writers apart,
 * so the only honest separator is time: `photos:tags` first ran at 2026-08-31T09:05Z
 * (`pipeline_run` 81), and everything older with no distance is clustering's. Five rows fall
 * on the far side of that line and are left alone.
 *
 * A DELETION COUNT IS NOT AN ERROR COUNT, and this is the last thing that has to be said.
 * Measured on the 88: for 22 of them (25%) a five-character prefix of the outing's own name
 * DOES appear in the filename, which is German compounding defeating a substring test —
 * `Dohlenbachwasserfall` against `File:Dohlenbach-Wasserfall Bild 1.jpg`, `Katzenbachsee`
 * against `File:...Stausee Katzenbach.jpg`, `Schwarzenbachstausee` against
 * `File:Schwarzenbachtalsperre...`. Those are almost certainly the right photograph. That
 * measurement is a floor, not a total: it cannot see an outright alias, and the set holds
 * plenty — `Ruine Hohengerhausen` / `File:Rusenschloß.jpg` (the Rusenschloss IS that ruin),
 * `Altes Schloss` / `File:Aerial image of the Old Castle Stuttgart...` (English),
 * `Burg Wirtemberg` / `File:900-52 Schloss Württemberg.jpg` (a spelling of the same castle),
 * `Katherinenlindenturm` / `File:Katharinenlindenturm.jpg` (the OUTING name is the
 * misspelling). Counting those it is closer to a third than a quarter.
 *
 * They go anyway, and the reason is ADR 0002 rather than confidence: nothing in a filename
 * distinguishes "known by another name" from "a photograph of somewhere else", and a rule
 * that cannot tell two cases apart declines both. An alias resolver would fix this properly
 * and does not exist. So read the number this prints as "rows this rule cannot vouch for",
 * never as "wrong photographs found".
 */

/**
 * When `photos:tags` first ran, and therefore the line before which a wikimedia row with no
 * `distance_m` can only have come from clustering. A hardcoded instant is exactly as one-off
 * as this command is; it is not a rule, and it means nothing on any other database.
 */
const PHOTOS_TAGS_FIRST_RAN = "2026-08-31T09:00";

export type RepairRow = {
  id: number;
  outingId: number;
  outing: string;
  /** The Commons file title where we can read one, otherwise the raw tag value. */
  found: string;
  reason: "not on a Wikimedia server" | "names somewhere else";
  /** Deleting this leaves the outing with no photograph at all. */
  onlyPicture: boolean;
  /** Whether the family can actually see this card. An emptied candidate costs nothing. */
  published: boolean;
};

export type RepairStats = {
  considered: number;
  kept: number;
  deletedForeignHost: number;
  deletedWrongPlace: number;
  /** Outings left with no image at all. The coverage cost, stated. */
  outingsEmptied: number;
  /** The part of that cost the family would notice: a PUBLISHED card going blank. */
  publishedEmptied: number;
  deleted: boolean;
};

export function repairClusterPhotos(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: RepairStats; doomed: RepairRow[] } {
  const rows = db
    .prepare(
      `SELECT i.id, i.outing_id, i.url, o.name, o.municipality, o.status,
              (SELECT count(*) FROM image x WHERE x.outing_id = i.outing_id) AS held
         FROM image i JOIN outing o ON o.id = i.outing_id
        WHERE i.tier = 'wikimedia' AND i.rights = 'free'
          AND (i.licence IS NULL
               OR (i.distance_m IS NULL AND i.created_at < ?))
        ORDER BY i.id`,
    )
    .all(PHOTOS_TAGS_FIRST_RAN) as Array<{
    id: number;
    outing_id: number;
    url: string | null;
    name: string;
    municipality: string | null;
    status: string;
    held: number;
  }>;

  const doomed: RepairRow[] = [];
  for (const r of rows) {
    const url = r.url ?? "";
    const title = commonsTitle(url);
    // Same order as the stage: the host first, because a foreign URL is a rights leak
    // whatever its filename says, and only then the name. A Wikimedia URL we cannot read a
    // file title out of is counted with the foreign ones — it can be neither credited nor
    // gated, which is the same dead end by a different road.
    //
    // `searchName` because the gate here DELETES. `titleMentionsPlace` is satisfied by any
    // one identifying word, so a `(Gemeinde)` qualifier from `names:qualify` would let a
    // file that names only the town stand in for one that names the place — the gate gets
    // looser exactly where it is meant to be the last check.
    //
    // And the name has to be ASKABLE before its answer is acted on. `titleMentionsPlace` is
    // `identifyingWords(name).some(...)`, and `[].some()` is false — which on this gate,
    // where false means DELETE, turns a name with nothing long enough to identify anything
    // into an order to remove every Wikimedia photograph the outing holds. Stripping the
    // qualifier makes that reachable where it was not before: `Grillplatz (Sonnenbühl)` has
    // a ten-character word in it, `Grillplatz` on its own may not survive GENERIC_WORDS.
    // ADR 0002: a rule that cannot tell a wrong photograph from a right one declines.
    const name = searchName(r.name, r.municipality);
    let reason: RepairRow["reason"] | null = null;
    if (!isWikimediaHosted(url) || !title) reason = "not on a Wikimedia server";
    else if (identifyingWords(name).length === 0) reason = null;
    else if (!titleMentionsPlace(title, name)) reason = "names somewhere else";
    if (!reason) continue;
    doomed.push({
      id: r.id,
      outingId: r.outing_id,
      outing: r.name,
      found: title ?? url,
      reason,
      onlyPicture: r.held === 1,
      published: r.status === "published",
    });
  }

  // An outing is emptied only if EVERY photograph it holds is on the list, which is not the
  // same question as "was this its only picture" once a card can hold three.
  const lost = new Map<number, number>();
  for (const d of doomed) lost.set(d.outingId, (lost.get(d.outingId) ?? 0) + 1);
  const held = new Map<number, number>();
  const isPublished = new Map<number, boolean>();
  for (const r of rows) {
    held.set(r.outing_id, r.held);
    isPublished.set(r.outing_id, r.status === "published");
  }
  let outingsEmptied = 0;
  let publishedEmptied = 0;
  for (const [outingId, n] of lost) {
    if ((held.get(outingId) ?? 0) - n !== 0) continue;
    outingsEmptied++;
    if (isPublished.get(outingId) === true) publishedEmptied++;
  }

  const stats: RepairStats = {
    considered: rows.length,
    kept: rows.length - doomed.length,
    deletedForeignHost: doomed.filter((d) => d.reason === "not on a Wikimedia server").length,
    deletedWrongPlace: doomed.filter((d) => d.reason === "names somewhere else").length,
    outingsEmptied,
    publishedEmptied,
    deleted: opts.apply === true,
  };

  if (opts.apply === true && doomed.length > 0) {
    const runId = startRun(db, "photos-repair");
    try {
      tx(db, () => {
        const stmt = db.prepare("DELETE FROM image WHERE id = ?");
        for (const d of doomed) stmt.run(d.id);
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, doomed };
}

/**
 * Delete the second copy of a photograph an outing already holds.
 *
 * Same root cause as the repair above, different damage. The old promotion guarded itself
 * with `NOT EXISTS (... url = ?)`, and `photos:licences` rewrites `url` when it credits a
 * row — Wikidata's `Special:FilePath/Foo.jpg` becomes a rendered `800px-Foo.jpg` — so the
 * guard stopped matching and the next clustering pass re-inserted the same file. 291 outings
 * hold one photograph twice, 281 of them published. Every one of those cards currently shows
 * two or more pictures and cycles between two copies of the same image, which is worse than
 * showing one: it reads as a gallery and carries no second view.
 *
 * WHICH COPY SURVIVES. The credited one, always — it has the licence and the named author,
 * so it is both the legally publishable row and the one the app can put a credit line under.
 * The twin has NULL licence, NULL author, and a URL that no longer resolves to anything the
 * gallery would rather show.
 *
 * A group that is not exactly one credited row plus uncredited ones is REPORTED AND SKIPPED
 * rather than resolved by a tiebreak. Today there are none — all 291 groups are exactly one
 * and one — but "two credited copies of the same file" would mean something else is wrong,
 * and a sweep that quietly picked the lower id would hide it. Choosing between two rows we
 * cannot tell apart is the thing ADR 0002 forbids.
 *
 * This costs no coverage by construction: every group leaves a row behind, so no outing can
 * drop to zero. The dry run reports the number anyway, because that is the assumption most
 * worth having contradicted out loud.
 */

export type DuplicateRow = {
  /** The row that goes. */
  id: number;
  outingId: number;
  outing: string;
  title: string;
  /** The row that stays, with its credit — printed so the trade is visible. */
  keptId: number;
  keptAttribution: string | null;
};

export type DedupeStats = {
  /** Commons files an outing holds more than once. */
  groups: number;
  surplus: number;
  outings: number;
  /** Groups left alone because the credited copy was not unambiguous. */
  skippedAmbiguous: number;
  /** Must stay zero: a group always leaves one row behind. */
  outingsEmptied: number;
  deleted: boolean;
};

export function dedupeOutingPhotos(
  db: Db,
  opts: { apply?: boolean } = {},
): { stats: DedupeStats; doomed: DuplicateRow[] } {
  const rows = db
    .prepare(
      // Free wikimedia rows only. An unverified web or maps row is uncredited BY DESIGN and
      // lives under a different regime — its own accuracy gates, its own one-line purge, and
      // an explicit rule in `photos.ts` that it must never interact with the free ladder. An
      // earlier version of this sweep left the tier out and removed one such row: it was
      // genuinely the same Commons file as a credited row on the same outing, so nothing was
      // lost, but pruning the unverified pool is not this repair's job and it was not asked
      // for. Cluster's duplicate bug only ever produced free wikimedia rows.
      `SELECT i.id, i.outing_id, i.url, i.licence, i.author, i.attribution, o.name
         FROM image i JOIN outing o ON o.id = i.outing_id
        WHERE i.tier = 'wikimedia' AND i.rights = 'free'
        ORDER BY i.id`,
    )
    .all() as Array<{
    id: number;
    outing_id: number;
    url: string | null;
    licence: string | null;
    author: string | null;
    attribution: string | null;
    name: string;
  }>;

  // Grouped on (outing, Commons title). A row whose URL names no Commons file — the whole
  // web tier — cannot collide with one and is left out of the grouping entirely.
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const title = r.url ? commonsTitle(r.url) : null;
    if (!title) continue;
    const key = `${r.outing_id}|${title.replace(/_/g, " ").trim().toLowerCase()}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(r);
    else groups.set(key, [r]);
  }

  const doomed: DuplicateRow[] = [];
  const outings = new Set<number>();
  let skippedAmbiguous = 0;
  let deduped = 0;

  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    const credited = bucket.filter((r) => r.licence !== null && r.author !== null);
    if (credited.length !== 1) {
      skippedAmbiguous++;
      continue;
    }
    const keep = credited[0]!;
    deduped++;
    outings.add(keep.outing_id);
    for (const r of bucket) {
      if (r.id === keep.id) continue;
      doomed.push({
        id: r.id,
        outingId: r.outing_id,
        outing: r.name,
        title: commonsTitle(r.url ?? "") ?? "",
        keptId: keep.id,
        keptAttribution: keep.attribution,
      });
    }
  }

  // Belt and braces on the claim that this cannot empty a card: counted from the table
  // rather than assumed from the argument.
  const lost = new Map<number, number>();
  for (const d of doomed) lost.set(d.outingId, (lost.get(d.outingId) ?? 0) + 1);
  const held = db.prepare("SELECT count(*) AS n FROM image WHERE outing_id = ?");
  let outingsEmptied = 0;
  for (const [outingId, n] of lost) {
    if (((held.get(outingId) as { n: number }).n - n) === 0) outingsEmptied++;
  }

  const stats: DedupeStats = {
    groups: deduped,
    surplus: doomed.length,
    outings: outings.size,
    skippedAmbiguous,
    outingsEmptied,
    deleted: opts.apply === true,
  };

  if (opts.apply === true && doomed.length > 0) {
    if (outingsEmptied > 0) {
      throw new Error(
        `refusing to delete: ${outingsEmptied} outings would be left with no photograph, ` +
          `which means the keep-one-per-group rule did not hold`,
      );
    }
    const runId = startRun(db, "photos-dedupe");
    try {
      tx(db, () => {
        const stmt = db.prepare("DELETE FROM image WHERE id = ?");
        for (const d of doomed) stmt.run(d.id);
      });
      finishRun(db, runId, "ok", stats);
    } catch (err) {
      finishRun(db, runId, "failed", stats, (err as Error).message);
      throw err;
    }
  }

  return { stats, doomed };
}
