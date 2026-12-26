import type { Db } from "../../db/index.ts";
import { nowIso, tx } from "../../db/index.ts";
import { eventFunctions } from "../../core/events.ts";
import { localNow } from "../../core/time.ts";
import { cachedFetch, isCached } from "../../lib/http.ts";
import { HOST_GAP_MS, mayFetch } from "./harvest-events.ts";
import { finishRun, startRun } from "../run.ts";
import { emptyStats, pickDescription } from "./prose-gate.ts";
import type { EventContext, ProseGateStats } from "./prose-gate.ts";

/**
 * A picture AND a description for a Termin, off the page the Termin already links to.
 *
 * One fetch, two answers. The picture half is described below; the description half hands the
 * page's text blocks to `prose-gate.ts`, which decides whether any of them describes THIS event
 * or is the town hall's address, a disclaimer or the date printed twice. Measured over 133 real
 * detail pages, scoped as `descriptionCandidates` scopes them: **100% precision at 93.2%
 * recall**, of which the code layer alone is 100% at 70.5% — see `descriptionCandidates` for
 * the scope decision and `prose-gate.ts` for the rules. `summary` is only ever filled where it
 * is NULL.
 *
 * Every municipal event now links to its own detail page rather than to a calendar index
 * (see `parseHwTypo3`), and 280 upcoming events had no picture path at all until `image`
 * learnt to hold an `event_id`. This stage walks those pages and keeps the photographs an
 * editor actually uploaded for the Termin.
 *
 * ALMOST EVERYTHING ON THOSE PAGES IS A TEMPLATE ASSET, and that is the entire difficulty.
 * Sampled over 55 real detail pages, 23 published an `og:image` and 16 an in-content image,
 * for 27 distinct URLs — of which the great majority are the CMS's own furniture:
 * `dummy_teaser.jpg`, `dummy_teaser03.jpg`, `dummy_teaser_home.jpg`, `Facebook-Linkvorlage.jpg`,
 * and one file named literally `ChangeMe`. Taking `og:image` at face value would have put a
 * grey placeholder on nine cards out of eleven. A dummy teaser is not a cheap win over a blank
 * card; it is a card that looks answered and is not.
 *
 * THREE GATES, cheapest first, and all of them are code:
 *
 *   1. WHERE THE FILE LIVES. TYPO3 puts an editor's upload under `/fileadmin/_processed_/`
 *      with a `csm_` prefix and its own shipped assets under `/fileadmin/templates/`. That one
 *      path split separated every sampled URL correctly.
 *   2. WHAT IT IS CALLED. `ChangeMe`, `dummy…`, `Facebook-Linkvorlage`, `platzhalter`, `logo`.
 *   3. HOW OFTEN IT REPEATS — the only gate that needs no knowledge of any CMS, and the one
 *      that will still work when a template changes. Walddorfhäslach's two header images turned
 *      up on twelve events each. **A picture shared by twelve Termine is a picture of none of
 *      them**, whatever it is called and wherever it lives.
 *
 * RIGHTS. A town calendar's photograph is not licensed for reuse and nobody says otherwise, so
 * every row lands `rights = 'unverified'` with NULL licence, NULL attribution and NULL author,
 * keeping the page it was found on. The app shows such a row to nobody, and
 * `photos:purge-unverified` removes it. Laundering one of these into `rights = 'free'` with an
 * invented credit is the single thing this stage must never do.
 */

/** How many distinct events may share one image before it is furniture rather than a picture. */
const MAX_EVENTS_PER_IMAGE = 2;

/** Extensions worth storing. An SVG at this size is a logo or an icon, never a photograph. */
const PHOTO_EXT = /\.(jpe?g|png|webp|avif)(?:$|\?)/i;

/**
 * Paths and names that mark a file as the CMS's, not the editor's.
 *
 * Measured over the 27 distinct image URLs on 55 sampled detail pages. `/fileadmin/templates/`
 * is where every single placeholder lived and `_processed_/csm_` is where every real upload
 * lived, so the first rule alone does most of the work; the rest are belt and braces for the
 * other families, whose conventions were not sampled as deeply.
 */
const TEMPLATE_ASSET =
  /\/fileadmin\/templates\/|\/typo3conf\/|\/typo3temp\/|\/bundles\/|\/assets\/(?:img|images)\/|\/system\/modules\//i;

const PLACEHOLDER_NAME =
  /(?:^|\/)(?:changeme|dummy[\w-]*|platzhalter[\w-]*|facebook-linkvorlage|noimage|no-image|placeholder|default[\w-]*|logo[\w-]*|wappen)(?:[._-]|$)/i;

/**
 * A scan of a form is a real upload and still not a picture of anything.
 *
 * `csm_meldeformular_20260731192142_1.jpg` was one of the sampled uploads. A Plakat is
 * deliberately NOT in this list: a poster for the Termin is exactly the picture the family
 * would want, and rejecting it would cost more than the odd form does.
 */
const NOT_A_PICTURE = /(?:melde)?formular|anmeldebogen|anmeldeformular|vordruck|qr[-_]?code/i;

export type EventDetailStats = {
  /** Events with a detail page to read. */
  events: number;
  /** Pages fetched (or served from cache). */
  fetched: number;
  /** Pages robots.txt, or our own list of excluded hosts, does not let us open. */
  refusedRobots: number;
  /** Pages that did not come back. Not a refusal. */
  failed: number;
  /** Distinct image URLs seen across all pages. */
  candidates: number;
  /** Images stored against an event. */
  stored: number;

  /** Declined: the CMS's own asset directory. */
  rejectedTemplatePath: number;
  /** Declined: a placeholder filename. */
  rejectedPlaceholderName: number;
  /** Declined: not a photograph's extension. */
  rejectedNotPhoto: number;
  /** Declined: a form, a QR code — a real upload of a non-picture. */
  rejectedNotAPicture: number;
  /** Declined: shared by more events than one picture honestly can be. */
  rejectedShared: number;
  /** Already stored by an earlier run. */
  alreadyHad: number;

  /** Events whose `summary` is NULL and whose page came back, so the gate could try. */
  descEvents: number;
  /** Blocks handed to the gate across all those pages. */
  descCandidates: number;
  /** Summaries written. Never an overwrite: the UPDATE carries `AND summary IS NULL`. */
  descFilled: number;
  /** Events left blank because no block was a description of them. The correct answer, often. */
  descBlank: number;
  /** Accepted blocks whose leading date/time/title echo was trimmed off before storing. */
  descTrimmed: number;
  /** Why each block was refused or accepted, by rule. A silent degradation cannot hide here. */
  gate: ProseGateStats;
};

/** Absolute, or null when the href cannot be made into a URL at all. */
function absolute(href: string, pageUrl: string): string | null {
  try {
    return new URL(href, pageUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Every image the page offers for this Termin, absolute, in the order we would prefer them.
 *
 * In-content images come FIRST and `og:image` last, because they are the ones an editor placed
 * in the article body; `og:image` is whatever the template decided to hand social media, which
 * on these sites is usually the site's own banner.
 */
export function imageCandidates(html: string, pageUrl: string): string[] {
  const out: string[] = [];
  for (const block of html.matchAll(
    /<(?:figure|div)[^>]*class="[^"]*(?:ce-gallery|ce-textpic|ce_image|image_container|hw_record__image)[^"]*"[^>]*>([\s\S]{0,1500}?)<\/(?:figure|div)>/gi,
  )) {
    for (const img of (block[1] ?? "").matchAll(/<img[^>]+src="([^"]+)"/gi)) {
      const abs = absolute(img[1] ?? "", pageUrl);
      if (abs) out.push(abs);
    }
  }
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1]
    ?? /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i.exec(html)?.[1];
  if (og) {
    const abs = absolute(og, pageUrl);
    if (abs) out.push(abs);
  }
  return [...new Set(out)];
}

/**
 * The named entities that actually occur in 133 sampled municipal detail pages.
 *
 * A numeric-entity pass plus this table decoded every one of them; a general entity library
 * would be a fifth dependency for the sake of characters no German town calendar emits.
 */
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  hellip: "…", middot: "·", euro: "€", deg: "°", laquo: "«", raquo: "»", bdquo: "„",
  ldquo: "“", rdquo: "”", sbquo: "‚", lsquo: "‘", rsquo: "’",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß",
  shy: "", eacute: "é", sect: "§", copy: "©", bull: "•",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&([a-zA-Z]+);/g, (m: string, n: string) => ENTITIES[n] ?? m);
}

/** Tags whose content is never prose, stripped before any text is read. */
const NON_PROSE = /<(script|style|nav|header|footer|form|select|noscript)\b[\s\S]*?<\/\1>/gi;

/**
 * Block text, with the CMS's line structure KEPT as newlines.
 *
 * The newlines are not cosmetic: `prose-gate.ts` counts contact lines against informative
 * lines and refuses a block whose lines are 60% telephone and postcode. Collapsing everything
 * to one line, which is what the first draft here did, hides `Telefonnummer: 07348 9867-0`
 * inside a paragraph and the ratio rule can no longer see it.
 */
export function textOf(html: string): string {
  return decodeEntities(
    html
      .replace(NON_PROSE, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t ]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/**
 * Every `<div class="… cls …">…</div>` on the page, with its nesting balanced.
 *
 * A non-greedy `[\s\S]*?</div>` cannot be used here and that is the whole reason this exists:
 * TYPO3 nests three divs inside `ce-bodytext` and the lazy match stops at the first inner
 * `</div>`, which truncated ten of the sampled descriptions mid-sentence. The class is matched
 * as a WHOLE token, so `ce-bodytext` never matches `hw_ce-bodytext-teaser`.
 */
export function divsWithClass(html: string, cls: string): string[] {
  const out: string[] = [];
  const opener = new RegExp('<div\\s[^>]*class="[^"]*' + cls + '[^"]*"[^>]*>', "gi");
  let m: RegExpExecArray | null;
  while ((m = opener.exec(html)) !== null) {
    const attr = /class="([^"]*)"/i.exec(m[0]);
    if (!attr || !(attr[1] ?? "").split(/\s+/).includes(cls)) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    const open = /<div[\s>]/gi;
    const close = /<\/div>/gi;
    while (depth > 0 && i < html.length) {
      open.lastIndex = i;
      close.lastIndex = i;
      const o = open.exec(html);
      const c = close.exec(html);
      if (!c) break;
      if (o && o.index < c.index) { depth += 1; i = o.index + o[0].length; }
      else { depth -= 1; i = c.index + c[0].length; }
    }
    out.push(html.slice(m.index, i));
  }
  return out;
}

/**
 * Every block on the page that MIGHT be a description of this Termin, in document order.
 *
 * Deciding is not this function's job — `prose-gate.ts` owns that — but SCOPE is, and scope is
 * worth a measurement of its own. Two scopes were labelled over the same 133 pages:
 *
 *   - WIDE, the page's whole content column (326 blocks, 248 distinct per town, 44 of them a
 *     real description). The gate reaches 97.6% precision / 93.2% recall on it. The single
 *     false accept is Ammerbuch's Bürgerbüro opening-hours notice, which is page furniture
 *     living OUTSIDE the event's wrapper.
 *   - NARROW, the event's own wrapper only (185 blocks, all 44 descriptions still inside it,
 *     checked in as `fixtures/prose-gate-labelled.json`). Same gate, 100% precision / 93.2%
 *     recall — the false accept is simply not in scope.
 *
 * **This function uses the narrow scope**, because it costs nothing measurable (no description
 * lives outside the wrapper on any sampled page) and it removes the only dud the gate produced.
 * Dud tolerance is low; a card that opens with the town hall's opening hours is exactly the
 * failure the brief names.
 *
 * A family whose markup was never sampled gets an EMPTY list rather than a guess. Extraction
 * that cannot tell a description from an address block must decline both (ADR 0002); the
 * `kommone_ics` and `jsonld` families have their own stages and no measured wrapper here.
 */
export function descriptionCandidates(html: string, sourceKind: string): string[] {
  const blocks: string[] = [];
  if (sourceKind === "hw_typo3") {
    // The wrapper is the event record's own container. When a town's template omits it there
    // is nothing to scope to, and taking the whole page back would reintroduce exactly the
    // furniture the narrow scope exists to drop — so that page yields nothing.
    const wrappers = divsWithClass(html, "hw_fe__show_wrapper");
    if (wrappers.length === 0) return [];
    const scope = wrappers.join("\n");
    blocks.push(...divsWithClass(scope, "ce-bodytext"));
    if (blocks.length === 0) blocks.push(...divsWithClass(scope, "hw_ce-bodytext"));
  } else if (sourceKind === "contao_epoch" || sourceKind === "contao_microdata") {
    // Contao's `div.event` holds the date, the title and the story in one block; the loose
    // `ce_text` blocks that FOLLOW it in the same column are the rest of the article. Anything
    // from `id="right"` on is the sidebar — the search form, the mayor's Grußwort — and a
    // stage that swept those in would be a different bug.
    const events = divsWithClass(html, "event").sort((a, b) => b.length - a.length);
    const ev = events[0];
    if (ev === undefined) return [];
    blocks.push(ev);
    const start = html.indexOf(ev) + ev.length;
    let end = html.length;
    for (const marker of ['id="right"', 'id="sidebar"', "mod_form", "<footer"]) {
      const p = html.indexOf(marker, start);
      if (p >= 0 && p < end) end = p;
    }
    blocks.push(...divsWithClass(html.slice(start, end), "ce_text"));
  } else {
    return [];
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of blocks) {
    const t = textOf(b);
    // No length floor here on purpose: `Dartturnier` is eleven characters and a real, if thin,
    // description, and the gate's own floor is the place that judgement belongs.
    if (t === "" || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * A Contao block with its leading date/time/title run removed, or the block unchanged.
 *
 * Contao renders `Freitag, 11.09.2026 / 15:00 Uhr / <title> / <the actual story>` as ONE block,
 * so an accepted block would put the date on a card that already prints the date, twice.
 * Measured over the labelled set: 8 blocks change, every one of them Contao, and in all 8 the
 * removed run is date/time/title only — no description lost. Every hw_typo3 block is untouched,
 * because their prose does not begin with its own date.
 *
 * Conservative by construction. It only strips LEADING lines, only while they are a date, a
 * time, a recurrence sentence or the title itself, and it gives up entirely if that would leave
 * fewer than 20 characters — a block that is nothing but its own echo must stay refusable
 * rather than be trimmed into a plausible-looking stub.
 */
const ECHO_DATE = new RegExp(
  [
    // `Freitag, 11.09.2026` and `11.09.2026`
    "^(?:(?:Mo|Di|Mi|Do|Fr|Sa|So)[a-zä]*,?\\s*)?\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}\\.?$",
    // `15:00 Uhr` and `13:00 - 17:00 Uhr` — the `Uhr` is stripped before the test as well
    "^\\d{1,2}:\\d{2}(?:\\s*[-–]\\s*\\d{1,2}:\\d{2})?$",
    // `05.09.2026–07.09.2026`, Eningen's multi-day form
    "^\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}\\s*[-–]\\s*\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}$",
    // `Sonntag, 13. September 2026`
    "^(?:Mo|Di|Mi|Do|Fr|Sa|So)[a-zä]*,?\\s*\\d{1,2}\\.\\s*\\w+\\s*\\d{4}$",
  ].join("|"),
);
const ECHO_RECURRENCE = /^Dieser Termin wiederholt sich/i;

export function stripEchoPreamble(text: string, title: string): string {
  const lines = text.split("\n");
  const wanted = title.trim().toLowerCase();
  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] ?? "").trim();
    const bare = line.replace(/\s*Uhr\s*$/i, "").trim();
    if (
      line === "" ||
      ECHO_DATE.test(line) ||
      ECHO_DATE.test(bare) ||
      ECHO_RECURRENCE.test(line) ||
      line.toLowerCase() === wanted
    ) { i += 1; continue; }
    break;
  }
  const rest = lines.slice(i).join("\n").trim();
  return rest.length >= 20 ? rest : text;
}

export type ImageRefusal =
  | "template path"
  | "placeholder name"
  | "not a photograph"
  | "not a picture";

/**
 * Why this URL is not a picture of this Termin, or null when nothing disqualifies it.
 *
 * Deliberately returns the REASON rather than a boolean: a stage that reports "312 declined"
 * cannot be told apart from a stage that is broken, and every counter in this repo exists so a
 * silent degradation cannot hide inside a success.
 */
export function imageRefusal(url: string): ImageRefusal | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return "not a photograph";
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (TEMPLATE_ASSET.test(path)) return "template path";
  if (PLACEHOLDER_NAME.test(`/${name}`)) return "placeholder name";
  if (NOT_A_PICTURE.test(name)) return "not a picture";
  // Checked last: `…/1637/ChangeMe` has no extension at all and is better reported as the
  // placeholder it is than as a file type we did not recognise.
  if (!PHOTO_EXT.test(name)) return "not a photograph";
  return null;
}

export async function fetchEventDetails(
  db: Db,
  opts: { limit?: number; force?: boolean } = {},
): Promise<EventDetailStats> {
  const runId = startRun(db, "events-detail");
  const stats: EventDetailStats = {
    events: 0, fetched: 0, refusedRobots: 0, failed: 0, candidates: 0, stored: 0,
    rejectedTemplatePath: 0, rejectedPlaceholderName: 0, rejectedNotPhoto: 0,
    rejectedNotAPicture: 0, rejectedShared: 0, alreadyHad: 0,
    descEvents: 0, descCandidates: 0, descFilled: 0, descBlank: 0, descTrimmed: 0,
    gate: emptyStats(),
  };

  try {
    // Only events the family could actually be shown — for children (1) or open to everyone
    // (2), the same two answers the read path shows — and only those whose link is their own
    // page rather than a calendar index — an index page's banner is nobody's picture.
    //
    // One page, two answers: a Termin with a picture but no summary is fetched again for the
    // text, and vice versa. `needs_image` keeps the picture half's counters meaning what they
    // meant before the description pass was added.
    eventFunctions(db);
    const rows = db
      .prepare(
        `SELECT e.id, e.url, e.source_kind, e.title, e.municipality, e.venue_text, e.organizer,
                e.starts_at, e.summary,
                NOT EXISTS (SELECT 1 FROM image i WHERE i.event_id = e.id) AS needs_image
           FROM event e
          WHERE e.family_ok IN (1, 2)
            AND e.url IS NOT NULL
            AND e.url NOT LIKE '%suche-none%'
            AND event_end(e.starts_at, e.ends_at) >= ?
            AND (? = 1
                 OR e.summary IS NULL
                 OR NOT EXISTS (SELECT 1 FROM image i WHERE i.event_id = e.id))
          ORDER BY e.starts_at
          LIMIT ?`,
      )
      .all(localNow(new Date()), opts.force ? 1 : 0, opts.limit ?? 1000) as Array<{
        id: number; url: string; source_kind: string; title: string; municipality: string;
        venue_text: string | null; organizer: string | null; starts_at: string;
        summary: string | null; needs_image: number;
      }>;
    stats.events = rows.length;

    // PASS ONE collects. The "shared by many events" gate cannot be applied one page at a
    // time — it is a fact about the whole set — so nothing is written until every page is in.
    const perEvent = new Map<number, string[]>();
    const useCount = new Map<string, Set<number>>();
    const summaries = new Map<number, string>();

    const lastHit = new Map<string, number>();
    for (const row of rows) {
      let html: string;
      try {
        const fetchOpts = {
          maxAgeMs: 7 * 24 * 60 * 60 * 1000,
          ...(opts.force ? { force: true } : {}),
        };
        // The address was parsed out of somebody else's calendar page, so it is asked of
        // robots.txt and paced per host like every other municipal page.
        if (!(await mayFetch(db, row.url, opts.force ?? false))) { stats.refusedRobots += 1; continue; }
        if (!isCached(db, row.url, fetchOpts)) {
          const host = new URL(row.url).hostname;
          const since = Date.now() - (lastHit.get(host) ?? 0);
          if (since < HOST_GAP_MS) await new Promise((r) => setTimeout(r, HOST_GAP_MS - since));
          lastHit.set(host, Date.now());
        }
        const res = await cachedFetch(db, row.url, fetchOpts);
        if (res.status >= 400) { stats.failed += 1; continue; }
        html = res.body;
        stats.fetched += 1;
      } catch {
        stats.failed += 1;
        continue;
      }

      // THE DESCRIPTION HALF. The same HTML, read as text rather than as markup. Measured over
      // 133 of these pages: 44 carry a description and 89 carry none at all, so a blank here is
      // the ordinary result and not a failure. `pickDescription` runs every code rule first and
      // only pays for a cloud call on the residue — 27 calls for 133 pages when this was
      // measured — and it returns a block VERBATIM: the model answers yes or no about text we
      // already hold and never writes a word of it.
      if (row.summary === null) {
        stats.descEvents += 1;
        const blocks = descriptionCandidates(html, row.source_kind);
        stats.descCandidates += blocks.length;
        const ctx: EventContext = {
          title: row.title,
          municipality: row.municipality,
          venueText: row.venue_text,
          organizer: row.organizer,
          startsAt: row.starts_at,
        };
        const picked = await pickDescription(blocks, ctx, { stats: stats.gate });
        if (picked === null) stats.descBlank += 1;
        else {
          const trimmed = stripEchoPreamble(picked, row.title);
          if (trimmed !== picked) stats.descTrimmed += 1;
          summaries.set(row.id, trimmed);
        }
      }

      // A Termin that already has a picture was fetched for its text alone; running the image
      // gates over it again would inflate `alreadyHad` and, worse, feed the shared-image count
      // with pages the picture half is not considering.
      if (row.needs_image !== 1 && !opts.force) continue;

      const keep: string[] = [];
      for (const url of imageCandidates(html, row.url)) {
        const refusal = imageRefusal(url);
        if (refusal === "template path") stats.rejectedTemplatePath += 1;
        else if (refusal === "placeholder name") stats.rejectedPlaceholderName += 1;
        else if (refusal === "not a photograph") stats.rejectedNotPhoto += 1;
        else if (refusal === "not a picture") stats.rejectedNotAPicture += 1;
        else {
          keep.push(url);
          const seen = useCount.get(url) ?? new Set<number>();
          seen.add(row.id);
          useCount.set(url, seen);
        }
      }
      if (keep.length) perEvent.set(row.id, keep);
    }
    stats.candidates = useCount.size;

    // PASS TWO writes. One picture per event: the first survivor, which `imageCandidates`
    // has already ordered body-image before `og:image`.
    const now = nowIso();
    tx(db, () => {
      const has = db.prepare("SELECT 1 FROM image WHERE event_id = ? LIMIT 1");
      const insert = db.prepare(
        `INSERT OR IGNORE INTO image
           (event_id, tier, url, source_url, is_primary, rights, licence, attribution, author,
            created_at)
         VALUES (?, 'web', ?, ?, 1, 'unverified', NULL, NULL, NULL, ?)`,
      );
      for (const [eventId, urls] of perEvent) {
        const usable = urls.filter((u) => {
          const shared = (useCount.get(u)?.size ?? 1) > MAX_EVENTS_PER_IMAGE;
          if (shared) stats.rejectedShared += 1;
          return !shared;
        });
        const pick = usable[0];
        if (pick === undefined) continue;
        if (has.get(eventId) !== undefined) { stats.alreadyHad += 1; continue; }
        const res = insert.run(eventId, pick, rows.find((r) => r.id === eventId)?.url ?? null, now);
        stats.stored += Number(res.changes);
      }

      // `AND summary IS NULL` is the rule, not a nicety: whatever is already there came from
      // the source's own feed or from a person, and both outrank a page we read afterwards.
      // The clause is in the SQL rather than in TypeScript so a concurrent run cannot slip
      // between the read and the write.
      const setSummary = db.prepare(
        "UPDATE event SET summary = ? WHERE id = ? AND summary IS NULL",
      );
      for (const [eventId, text] of summaries) {
        stats.descFilled += Number(setSummary.run(text, eventId).changes);
      }
    });

    finishRun(db, runId, "ok", stats);
    return stats;
  } catch (err) {
    finishRun(db, runId, "failed", stats, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
