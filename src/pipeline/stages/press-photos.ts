import type { Db } from "../../db/index.ts";
import { nowIso } from "../../db/index.ts";
import { cachedFetch } from "../../lib/http.ts";
import { finishRun, startRun } from "../run.ts";
import { mayFetch } from "./harvest-events.ts";
import { MAX_IMAGES_PER_OUTING } from "./photos.ts";

/**
 * Photographs from a venue's own Pressebilder page — the one source in this project where the
 * rights holder states, on the same page as the file, both a grant and a per-image credit.
 *
 * WHY THIS IS A DIFFERENT SOURCE CLASS FROM `photos:web`. That stage takes pictures off the
 * open web where nobody has said anything about reuse and nobody has said who took them; it
 * writes `rights = 'unverified'` with NULL licence, NULL attribution and NULL author, because
 * all three are genuinely unknown. Here two of those three are PUBLISHED BY THE RIGHTS HOLDER:
 *
 *   "Das Bildmaterial steht ihnen kostenfrei zur Nutzung zur Verfügung unter der Verwendung
 *    des jeweiligen Bildnachweises."
 *
 * and beside every file the Bildnachweis that sentence makes the condition — `© Sven Falk`,
 * `© Freilichtmuseum Beuren`. Storing that credit is not laundering: it is copying an
 * assertion the museum made about its own photographs, with the page it made it on kept in
 * `source_url`. Inventing a credit is what `findings.md` forbids, and this is the opposite of
 * inventing one.
 *
 * AND YET THE ROWS ARE STILL `rights = 'unverified'`, WHICH IS THE WHOLE ARGUMENT.
 * `rights = 'free'` in this schema means "ours to show" — a licence we could name, on a file
 * whose author we could name, from Commons or the destination.one pool. This grant names no
 * licence, and it names an audience: it is offered "für die Presse- und Öffentlichkeitsarbeit".
 * This app is very plausibly not that audience. Nobody here can decide that question, and the
 * honest way to hold an undecided rights position is the tier that already exists for them: an
 * `unverified` row is shown to nobody, and `photos:purge-unverified` removes it. These rows are in
 * that delete. So the row is more evidenced than a `photos:web` row and carries strictly less
 * claim than a `free` one — attribution filled because the museum published it, `licence` and
 * `author` NULL because the museum published neither a licence name nor a "photographer" field
 * we could read as one. Three fields, three different states of knowledge, none of them
 * rounded up.
 *
 * THE GRANT IS RE-CHECKED ON EVERY RUN AND IT IS A GATE, NOT A MEMORY. `PRESS_SOURCES` carries
 * the sentence verbatim; if the fetched page no longer contains it, the stage writes NOTHING
 * for that source and says so in `grantGone`. A licence position measured once and then
 * trusted forever is a claim about a page we have not read, which is the same mistake as a
 * model asserting a fact. Note that this does not RETRACT rows written earlier — deleting the
 * family's pictures because a CMS reworded a sentence would be its own kind of wrong — it
 * refuses to add more, and the counter is how a person finds out.
 *
 * WHAT THE PARSER REFUSES. An image whose Bildnachweis cannot be read is DROPPED rather than
 * stored with a NULL credit, and the reason is narrower than usual: the grant is *conditional*
 * on "der Verwendung des jeweiligen Bildnachweises", so a file whose credit we cannot state is
 * a file we could not satisfy the stated condition for even if we wanted to. Everywhere else
 * in this repo NULL is the correct value for something unknown; here the unknown thing is the
 * condition itself.
 */

/** One venue that publishes a Pressebilder page, verified by hand before it is listed here. */
export type PressSource = {
  /** The `outing` this venue IS. The pictures are pictures of that place. */
  outingId: number;
  /** The organiser key, as `core/hosts.ts` computes it. One picture serves the programme. */
  hostKey: string;
  /** The page the files and the grant are published on. Kept as every row's `source_url`. */
  pageUrl: string;
  /**
   * A phrase from the grant, verbatim from the page as it read when this row was added.
   *
   * Short enough to survive a comma being moved and long enough that no ordinary sentence
   * contains it by accident. If the page stops containing it, the stage stops adding pictures.
   */
  grantPhrase: string;
};

/**
 * The venues whose press page has been read by a person and found to state a grant.
 *
 * ONE ROW, AND THE SWEEP THAT FOUND ONLY ONE IS THE REASON. All 64 configured organiser sites
 * were probed for an equivalent page — robots first, homepage navigation plus six guessed
 * paths per host — and 63 of them are municipalities whose "Presse" page is a list of press
 * RELEASES, not a picture library: 0 stated a grant and 0 carried a per-image credit. See
 * `docs/findings.md`. Adding a row here is a research job with a page at the end of it, never
 * a guessed path.
 */
export const PRESS_SOURCES: readonly PressSource[] = [
  {
    outingId: 3984,
    hostKey: "museum:3984",
    pageUrl: "https://www.freilichtmuseum-beuren.de/service/presse/pressebilder/",
    grantPhrase:
      "kostenfrei zur Nutzung zur Verfügung unter der Verwendung des jeweiligen Bildnachweises",
  },
];

/** One picture we can state a URL, a caption and a credit for. Anything less is refused. */
export type PressImage = {
  /** The file name the page keys the download on — the identity the two blocks agree on. */
  file: string;
  /** Absolute URL of the full-size file. */
  url: string;
  /** The page's own caption, verbatim. */
  caption: string;
  /**
   * The Bildnachweis line, VERBATIM AND WHOLE.
   *
   * Not "the bit after the ©". One of Beuren's twenty-two prints `Zentrum Museumspädagogik mit
   * Spielküche © Sven Falk` in the credit slot, and a rule that cut it back to `© Sven Falk`
   * would be editing a rights holder's own credit line to a shape we found tidier. What was
   * published is what is stored; whitespace is collapsed and nothing else.
   */
  credit: string;
  /** The page's STATED pixel size of the download, or null. Its claim, not our measurement. */
  width: number | null;
  height: number | null;
  /** True where the page's own caption describes people doing something. See `showsActivity`. */
  activity: boolean;
};

/** A block on the page that could not be turned into a `PressImage`, and why. */
export type PressRefusal = { file: string | null; reason: string };

export type PressPage = {
  /** The grant sentence found on the page, verbatim, or null. */
  grant: string | null;
  images: PressImage[];
  refused: PressRefusal[];
  /** How many picture blocks the page has at all — the denominator for the fraction. */
  blocks: number;
};

const FIGURE_BLOCK = /<div\s+class=['"]c-float download['"]\s*>([^]*?)<\/div>/gi;
const TEXT_BLOCK = /<div\s+class=['"]c-text float download['"]\s*>([^]*?)<\/div>/gi;
const FILE_HREF = /href=['"]([^'"]*download\/\?file=([^'"&]+))['"]/i;
const CAPTION = /<strong>([^]*?)<\/strong>/i;
const SPAN = /<span[^>]*>([^]*?)<\/span>/i;
const SIZE_LINE = /^(\d+)\s*x\s*(\d+)\s*px\b/i;

/**
 * The grant, verbatim, or null.
 *
 * Deliberately a SENTENCE match rather than a keyword hit: the report and the config both
 * quote it, and a project that stores a rights position wants the words that were used, not
 * our summary of them. `kostenfrei` on its own is also the word a page uses for free parking.
 */
export function grantSentence(text: string): string | null {
  for (const s of text.split(/(?<=[.!?])\s+/)) {
    if (!/(bildmaterial|bilder|fotos|abbildungen|motive)/i.test(s)) continue;
    if (!/(kostenfrei|honorarfrei|zur freien Verwendung|frei zur Veröffentlichung)/i.test(s)) continue;
    return s.trim();
  }
  return null;
}

const decode = (s: string): string =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&copy;/gi, "©")
    .replace(/&#8211;|&ndash;/g, "–")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const stripTags = (html: string): string =>
  decode(
    html
      .replace(/<script[^]*?<\/script>/gi, " ")
      .replace(/<style[^]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );

/**
 * Does the page's own caption say people are DOING something here?
 *
 * WHAT THIS IS NOT. It is not a fact about the outing, it is not stored in any column, and it
 * never decides whether a picture is accepted. It decides the ORDER in which already-accepted
 * pictures of the same museum are offered, and nothing else. `findings.md` warns that German
 * compounds put child words everywhere and that child words in prose are not evidence about an
 * audience; that warning is why this list holds verbs of doing and museum activities rather
 * than `Kinder`, and why the answer is a preference rather than a claim.
 *
 * WHY IT IS WORTH HAVING AT ALL. Fourteen of Beuren's twenty-two press photographs are a
 * building, a garden or an aerial view of the site; five are the Tierfütterung, a Führung,
 * cooking on a two-hundred-year-old range, tasting, and the "Anfassen erlaubt!" Spielküche. A
 * Termin illustrated by a photograph of people doing the thing is a better card than one
 * illustrated by an empty farmhouse, and the page states which is which in its own words.
 */
const ACTIVITY_WORDS =
  /(mitmachen|ausprobieren|anfassen|f[üu]hrung|tierf[üu]tterung|kennengelernt|kennenlernen|kochen|backen|verkosten|verkostung|erkunden|probieren|spielk[üu]che|basteln|mitmachangebot|schäfertage|erleben|zum genuss)/i;

export const showsActivity = (caption: string): boolean => ACTIVITY_WORDS.test(caption);

/** The `file=` parameter of a download link inside a block, or null. */
function fileOf(block: string, pageUrl: string): { file: string; url: string } | null {
  const m = FILE_HREF.exec(block);
  if (!m) return null;
  const file = decode(m[2] ?? "");
  if (file === "") return null;
  try {
    return { file, url: new URL(decode(m[1] ?? ""), pageUrl).toString() };
  } catch {
    return null;
  }
}

/**
 * Pair every picture on a Pressebilder page with its caption and its Bildnachweis.
 *
 * THE PAIRING IS BY FILE NAME, NOT BY ADJACENCY, and that is the load-bearing choice. The page
 * emits a picture block and then a text block, so "the next text block" reads correctly today
 * and reads WRONGLY the first time an editor adds a picture with no caption or a caption with
 * no picture — every pair after it shifts by one, and the failure is a right-looking credit on
 * the wrong photograph, which is exactly the class of mistake this project treats as worse
 * than a missing picture. Both blocks carry `/download/?file=<name>`, so the page states the
 * identity itself and the parser only has to agree with it. A name that appears twice on
 * either side is refused rather than guessed at.
 */
export function parsePressPage(html: string, pageUrl: string): PressPage {
  const grant = grantSentence(stripTags(html));

  const figures = new Map<string, { url: string; count: number }>();
  const figureOrder: string[] = [];
  const refused: PressRefusal[] = [];
  let blocks = 0;

  for (const m of html.matchAll(FIGURE_BLOCK)) {
    blocks++;
    const found = fileOf(m[1] ?? "", pageUrl);
    if (!found) {
      refused.push({ file: null, reason: "picture block carries no /download/?file= link" });
      continue;
    }
    const seen = figures.get(found.file);
    if (seen) {
      seen.count++;
      continue;
    }
    figures.set(found.file, { url: found.url, count: 1 });
    figureOrder.push(found.file);
  }

  const texts = new Map<string, { caption: string | null; lines: string[]; count: number }>();
  for (const m of html.matchAll(TEXT_BLOCK)) {
    const body = m[1] ?? "";
    const found = fileOf(body, pageUrl);
    if (!found) continue;
    const seen = texts.get(found.file);
    if (seen) {
      seen.count++;
      continue;
    }
    const capRaw = CAPTION.exec(body)?.[1];
    const caption = capRaw === undefined ? null : decode(capRaw.replace(/<[^>]+>/g, " "));
    const spanRaw = SPAN.exec(body)?.[1] ?? "";
    const lines = spanRaw
      .split(/<br\s*\/?>/i)
      .map((l) => decode(l.replace(/<[^>]+>/g, " ")))
      .filter((l) => l !== "");
    texts.set(found.file, { caption, lines, count: 1 });
  }

  const images: PressImage[] = [];
  for (const file of figureOrder) {
    const fig = figures.get(file)!;
    if (fig.count > 1) {
      refused.push({ file, reason: `file name appears on ${fig.count} picture blocks` });
      continue;
    }
    const text = texts.get(file);
    if (!text) {
      refused.push({ file, reason: "no caption block names the same file" });
      continue;
    }
    if (text.count > 1) {
      refused.push({ file, reason: `file name appears on ${text.count} caption blocks` });
      continue;
    }
    if (text.caption === null || text.caption === "") {
      refused.push({ file, reason: "caption block has no <strong> caption" });
      continue;
    }

    let width: number | null = null;
    let height: number | null = null;
    const credits: string[] = [];
    for (const line of text.lines) {
      const size = SIZE_LINE.exec(line);
      if (size) {
        width = Number(size[1]);
        height = Number(size[2]);
        continue;
      }
      if (line.includes("©")) credits.push(line);
    }
    if (credits.length === 0) {
      refused.push({ file, reason: "no Bildnachweis line — the grant's own condition is unreadable" });
      continue;
    }
    if (credits.length > 1) {
      refused.push({ file, reason: `${credits.length} Bildnachweis lines, so which one is unclear` });
      continue;
    }

    images.push({
      file,
      url: fig.url,
      caption: text.caption,
      credit: credits[0]!,
      width,
      height,
      activity: showsActivity(text.caption),
    });
  }

  return { grant, images, refused, blocks };
}

export type PressPhotoStats = {
  sources: number;
  robotsRefused: number;
  fetchFailed: number;
  grantGone: number;
  blocks: number;
  paired: number;
  refused: number;
  stored: number;
  alreadyHeld: number;
  cappedOut: number;
  hostStored: number;
  hostAlreadyHeld: number;
};

/**
 * Which picture goes in first: an activity ahead of a building, page order inside each group.
 *
 * The cap is the reason this matters. An outing may hold `MAX_IMAGES_PER_OUTING` pictures and
 * Beuren already holds three free Commons ones, so five of twenty-two get in — and left in
 * page order those five are two aerial views, a Rathaus roof, geese and some hens. Sorted this
 * way they are the Tierfütterung, the tasting, the Führung, the cooking and the Spielküche.
 * Same pictures, same gate, same rights: only the order of an already-accepted list changes.
 */
const cardOrder = (a: PressImage, b: PressImage): number =>
  (a.activity === b.activity ? 0 : a.activity ? -1 : 1);

/**
 * Write the accepted pictures: all of them against the outing, one against the organiser.
 *
 * RE-RUNNABLE BY CONSTRUCTION, and the two guards are deliberately different. The outing rows
 * use `NOT EXISTS (outing_id, url)`, the guard `photos:web` uses, because an outing may hold
 * many rows from one page. The organiser row is guarded by a LOOKUP on `(host_key, source_url)`
 * first, because migration 0019 puts a unique partial index on exactly that pair: one row per
 * organiser per page is all the schema permits, so an insert guarded only on the url would
 * throw — not skip — the day the museum reorders its page and a different photograph sorts
 * first. `stored` counts rows written, never picks made; see the note in `photos-web.ts` about
 * a report that claimed 87 photographs and wrote 40.
 *
 * Separate from `runPressPhotos` so the storing half can be tested against the real image DDL
 * without a network fetch or a run row.
 */
export function storePressImages(
  db: Db,
  source: PressSource,
  images: readonly PressImage[],
  stats: PressPhotoStats,
): void {
  const held = db
    .prepare("SELECT count(*) AS n FROM image WHERE outing_id = ?")
    .get(source.outingId) as { n: number };
  const room = Math.max(0, MAX_IMAGES_PER_OUTING - Number(held.n));

  const ranked = [...images].sort(cardOrder);
  const holds = db.prepare("SELECT 1 FROM image WHERE outing_id = ? AND url = ?");
  const insert = db.prepare(
    `INSERT INTO image (outing_id, tier, url, width, height, licence, attribution,
                        author, source_url, distance_m, is_primary, rights, created_at)
     SELECT ?, 'press', ?, ?, ?, NULL, ?, NULL, ?, NULL, 0, 'unverified', ?
      WHERE NOT EXISTS (SELECT 1 FROM image WHERE outing_id = ? AND url = ?)`,
  );

  let written = 0;
  for (const img of ranked) {
    // ALREADY-HELD IS ASKED BEFORE THE CAP, and the order is the honest one. On a re-run the
    // outing is full of this stage's own rows, so a cap tested first would report all
    // twenty-two as `cappedOut` — "no room for them" — when five of them are the pictures
    // sitting in that room. The two counters mean different things and a re-run must not
    // launder one into the other.
    if (holds.get(source.outingId, img.url) !== undefined) {
      stats.alreadyHeld++;
      continue;
    }
    if (written >= room) {
      stats.cappedOut++;
      continue;
    }
    const r = insert.run(
      source.outingId,
      img.url,
      img.width,
      img.height,
      img.credit,
      source.pageUrl,
      nowIso(),
      source.outingId,
      img.url,
    );
    if (Number(r.changes) === 0) {
      // Lost a race with another writer between the look and the insert. The guard in the
      // INSERT is what makes that safe; this branch is only here so it is not counted as a
      // photograph stored.
      stats.alreadyHeld++;
      continue;
    }
    written++;
    stats.stored++;
    process.stdout.write(
      `  ${img.activity ? "act" : "   "} ${img.file.slice(0, 44).padEnd(44)} ${img.credit}\n`,
    );
  }

  // One picture for the organiser, so the museum's own Termine can be illustrated by the
  // museum's own photograph rather than by nothing.
  const bestForHost = ranked[0];
  if (!bestForHost) return;
  const existing = db
    .prepare("SELECT count(*) AS n FROM image WHERE host_key = ? AND source_url = ?")
    .get(source.hostKey, source.pageUrl) as { n: number };
  if (Number(existing.n) > 0) {
    stats.hostAlreadyHeld++;
    return;
  }
  db.prepare(
    `INSERT INTO image (host_key, tier, url, width, height, licence, attribution,
                        author, source_url, distance_m, is_primary, rights, created_at)
     VALUES (?, 'press', ?, ?, ?, NULL, ?, NULL, ?, NULL, 0, 'unverified', ?)`,
  ).run(
    source.hostKey,
    bestForHost.url,
    bestForHost.width,
    bestForHost.height,
    bestForHost.credit,
    source.pageUrl,
    nowIso(),
  );
  stats.hostStored++;
}

/** A zero'd counter set, so a caller that only stores can still report honestly. */
export const emptyPressStats = (): PressPhotoStats => ({
  sources: 0,
  robotsRefused: 0,
  fetchFailed: 0,
  grantGone: 0,
  blocks: 0,
  paired: 0,
  refused: 0,
  stored: 0,
  alreadyHeld: 0,
  cappedOut: 0,
  hostStored: 0,
  hostAlreadyHeld: 0,
});

/**
 * Fetch each configured press page, check its grant, and store what it credits.
 *
 * NOT YET WIRED INTO THE CLI, AND IT NEEDS TWO LINES IN FILES THIS STAGE DOES NOT OWN:
 * `UPSTREAMS_OF` in `run.ts` must gain `"press-photos": ["venue"]`, because the only source
 * today is the same host `harvest-venue-events` fetches and two runs on it at once is exactly
 * what that lock exists to stop; and `lanes.ts` needs the command-to-stage mapping. Until then
 * `startRun` opens a row holding NO upstream, so do not run this beside `venue:events`.
 */
export async function runPressPhotos(
  db: Db,
  opts: { force?: boolean; sources?: readonly PressSource[] } = {},
): Promise<PressPhotoStats> {
  const runId = startRun(db, "press-photos");
  const stats = emptyPressStats();

  try {
    for (const source of opts.sources ?? PRESS_SOURCES) {
      stats.sources++;

      if (!(await mayFetch(db, source.pageUrl, opts.force ?? false))) {
        stats.robotsRefused++;
        process.stdout.write(`  robots refuses ${source.pageUrl}\n`);
        continue;
      }

      const res = await cachedFetch(db, source.pageUrl, {
        ...(opts.force ? { force: true } : {}),
        timeoutMs: 30_000,
      });
      if (res.status !== 200) {
        stats.fetchFailed++;
        process.stdout.write(`  ${res.status} from ${source.pageUrl}\n`);
        continue;
      }

      const page = parsePressPage(res.body, source.pageUrl);
      stats.blocks += page.blocks;
      stats.paired += page.images.length;
      stats.refused += page.refused.length;
      for (const r of page.refused) {
        process.stdout.write(`  refused ${r.file ?? "(no file)"}: ${r.reason}\n`);
      }

      // The grant is the licence position, and it is checked against the page in front of us
      // rather than remembered from the day the source row was written.
      if (page.grant === null || !page.grant.includes(source.grantPhrase)) {
        stats.grantGone++;
        process.stdout.write(
          `  GRANT NOT FOUND on ${source.pageUrl} — ${page.images.length} pictures NOT stored\n`,
        );
        continue;
      }

      storePressImages(db, source, page.images, stats);
    }

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, String(err));
    throw err;
  }
}
