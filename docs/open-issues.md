# Open issues

Findings from a four-agent review on **2026-09-02** (picture retrieval, app runtime, pipeline
orchestration, content quality), minus everything that was fixed the same day. Every claim here
was verified against the code or measured against the real corpus by the agent that raised it;
where something was asserted but not confirmed, it says so.

This is a triage list, not a plan. `docs/findings.md` remains the record of what was *measured*,
including ideas that were killed — several of these will end up there instead of in a commit.

## Fixed on 2026-09-02, for the record

`photos:hosts` failure accounting (a dead coordinate lookup silently disabled the homonym veto;
an unanswered licence batch was booked as "Commons declined"), nearest-of-all-coordinates,
median host position, `--force` constraint crash · `photos:store` pacing, the Commons
original-vs-rendition policy, `--force`, O(n²) grouping, `WASGEHT_TRACE` · `reapStaleRuns` in
`runLanes` · gzip on API JSON (151 KB → 21 KB on the deck) · the map thumbnail asking for the
1080 rendition · an unrated visit stored as rating 0 · `findFallback` offering a discarded place
· search covering only `published` · `nearbyFeatures` capped (119 rows → 9) · `summaries:article`
(8 wrong-subject summaries cleared, 1 false condemn).

## Rule 1 — wrong information on a card

- **`denkmal` picks a monument-register record by polygon containment with no subject check.**
  This is the largest remaining wrong-place class and the one the summary gate could not reach,
  because the failure is a KIND mismatch rather than a name one: a modern amenity standing inside
  an archaeological monument inherits its record. Confirmed cards: **#3182 Minigolf Maichingen**
  ("Römerzeitliche Siedlung"), **#3745 Waldspielplatz Saulach** (four Hallstatt burial mounds),
  **#1165 Gönninger Wasserfall** (a Papiermühle demolished after 1990), #4810, #4811, #4429,
  #4306, #4464, #2084. Unmeasured — nobody has yet counted how many containment picks are right.

- **`photos:web`'s name gate accepts a DISTRICT name as the municipality.** Measured 2026-09-02:
  #4825 `Barfußpfad (Tübingen)` was given a Barfußpfad in **Talheim, 19 km away**, because the
  source URL path read `kreis-tuebingen`. Same run, #2010 `Kirnbachfall` got a photograph of the
  *Olgahain* from a page describing a tour past both.
- **`rejectedBoilerplate` did not fire once in 921 pages.** #5229 was given
  `fotos.verwaltungsportal.de/mandate/logo/gross/…` — the town's masthead. The filter does not
  know the `/mandate/logo/` shape.
  Both defects sit in the shipped accuracy gate, so fixing them needs its own measured pass. The
  channel is fine where findings.md measured it and **is not safe at the bottom of the
  endorsement ladder**, which is where the remaining picture-less cards are.

- ~~**32 published rows are 14 places.**~~ **Fixed 2026-09-04** by `outings:dedupe`, which
  merged 27 groups and retired 35 surplus rows (20 published), moving 11 photographs, 2 sources,
  3 payoff tags, 1 summary and 1 fact onto the rows that stayed. It reached further than the
  exact-name query above — a leading article (`Der Pfullinger Sagenweg`) and a qualifier
  (`Weilerburg (Tailfingen)`/`(Albstadt)`) are stripped before grouping. **Heidengraben
  (Grabenstetten) is the part deliberately left**: one pair 479 m apart merged, three cards
  remain, because the name is shared with Hülben and Erkenbrechtsweiler so the group is judged
  on coordinates alone and its sections are 1.6 km apart. See `docs/findings.md`, "Duplicates,
  and the blank slide", for why one distance ceiling could not do this.

- **Every illustrated card advertised a blank second picture.** **Fixed 2026-09-04**:
  `pictures()` in `public/js/format.js` appended the generated "Kein Foto" field
  unconditionally, so the hero counted two entries and drew two dots on all 744 published cards
  that hold a photograph. It is the last resort now, not a trailing slide.

- **The semantic ranker and the deck have to agree on `status`.** Found by review on
  2026-09-04 while `buildWhere` was being narrowed to `published`: `semanticSearch` computes the
  relative cutoff (`best − 0.05`) and the 120-id cap over the rows IT scores, so a wider window
  there lets a top hit `listOutings` then drops raise the floor over everything the family can
  actually be shown — a near-empty result still reporting `search: "semantic"`. Fixed, and
  `src/core/outings.test.ts` now reads both files and fails if they drift apart. `buildIndex` in
  the same file stays deliberately wider: embedding a candidate before it is promoted is the
  point.

- **12 Neckar-Enz-Stellung bunker cards** with code-like names, ten carrying the same paragraph
  about an 86 km fortification line. One card or none, not twelve.

- **14 outings sit on whole-arc-minute gazetteer placeholders, 7 published** (#518, #541, #750,
  #1257, #1260, #1261, #1262). The placeholder IS the anchor's own coordinate, so no
  member-geometry test can ever expose it — only the arc-minute test works. **#1261 Gutenberger
  Höhlen is repairable from our own data**: its member `Gutenberger Höhle - Torfgrube` sits 138 m
  away and is the subject. The other six need a Nominatim re-geocode by name.

## Politeness and robots

Three gaps found here were closed on 2026-12-13: the Stuttgart hosts are on both lists of excluded
hosts, `photos:web` asks robots.txt before it fetches a picture, and `events:detail` asks it and
paces itself per host. Still open:

- **A robots.txt that cannot be read counts as permission.** `mayFetch` (`harvest-events.ts`) and
  `robotsPermit` (`photos-web.ts`) treat any answer other than 200 as "no rules", also a 503. For a
  host that is on no list of ours, an outage is enough to let us in.
- **`photos:store` fetches picture files without asking robots.txt.** It paces itself per host and,
  since the same day, copies freely licensed pictures only.
- **`photos:maps` and the Bing search in `photos:web` do not ask robots.txt** of the search service
  they read. Neither stage is part of a run any more (see `pipeline.md`).

## Reporting a failure as a result

The pattern this project explicitly forbids, still present in one place:

- `wikipedia-geo.ts:488` turns an absent lookup (the request never came back) into
  `{ok:false, reason:"missing"}` and tallies it under `photoNotCommons`. Nothing wrong gets
  written, but the number is a claim about Commons that Commons never made.

## Runtime bugs

- **Toggling any notification switch permanently kills the "neue Termine" card.** `notifs.js:62`
  calls `newEventsAmong()` inside `build()`, and that function CONSUMES its baseline; `:163`
  rebuilds on every preference tap. The file's own comment at `:38` names the hazard.
- ~~The map is never destroyed when you leave Umkreis~~ — **fixed**: `app.js` calls `destroyMap()`
  on leaving, and the map is MapLibre now.
- **`notifs.js` is a second implementation of `src/push/schedule.ts` and disagrees with it** — the
  tray and the lock screen will name different events as new (localStorage diff vs the
  `event_announced` table). `GET /api/notifications` already returns the real answer and has no
  reader.
- A cold Ollama hangs interactive search for **120 s** (`ollama.ts:468` hardcodes the pipeline's
  timeout); Ollama availability is cached for the whole process lifetime, so down-at-boot means
  substring search until the container restarts.
- `discard`/`undiscard` are two writes with no transaction (the two routes in `src/api/app.ts`).
- Un-marking a Termin from Listen passes a partial object (`listen.js:184`), so a failed rollback
  renders "Termin 412" with no date — and a null date reads as "still ahead", so it never expires.
- A push tap on any browser without `WindowClient.navigate()` dispatches `wg:navigate` and
  **nothing listens for it**.
- A Termin's Beleg line renders `ev.licence`/`ev.attribution`, which `SELECT_LIST` never selects.
- One geocoded row flips "Nach Gegend" to a near-empty view (`flecken.js:82` uses `.some()`).
- **What can still go wrong between guest, account and a lost connection** (random test,
  2026-12-26; none seen in use). What is deleted while an import is on its way, or after its answer
  was lost, comes back with it, as does an answer taken back: neither leaves a trace to compare.
  A visit undone in one tab while another tab is sending it stays. With the browser's storage full:
  a visit whose answer was cut off is reported as not saved though it was, one undone after such a
  cut can stay, and an entry a tab holds only in memory overwrites what another tab saved since.

## Phone performance

- **Seven correlated image subqueries per event row** (`events.ts:320`) duplicating what
  `imagesFor()` already fetches in one statement: 3.8 ms → 0.7 ms and 44 KB of a 138 KB payload.
  The same shape sits in `outings.ts:160` — five ladders per row, 600 executions at `limit: 120`.
  findings.md records this exact anti-pattern as the cause of the 358 ms `/api/outings`.
- The client fans a multi-tag payoff filter into **4 requests / 639 rows / 829 KB** where one
  request at `limit:120` is 120 rows / 153 KB — working around a server behaviour that was fixed
  before `api.js` was last touched.
- `corpus()` downloads **1.86 MB** and writes it to localStorage (5 MB quota, counted in UTF-16),
  with no in-flight dedup, from two callers.
- Listen refetches ~926 outings + 400 events after every action, to filter client-side for
  snoozed rows that `corpus()` already has.
- What a browser may not keep for good (the page itself, fonts, icons, the service worker) is read,
  hashed and gzipped again for every request, also for a 304. Scripts and styles no longer are.

## Content gaps

- **Facts are almost empty where the brief says they decide a Saturday.** Of 1073 published:
  `stroller_ok` 61, `shade` 36, `walk_km` 5, and **`age_min`/`age_max`/`duration_minutes`/
  `season_mask`/`weather`/`changing_table` are 0 corpus-wide across all 5229 outings**.
  `gem_candidate`, `seasonal` and `weather_dependent` are never set by any stage. 264 published
  cards show zero facts. `stroller_ok` and `shade` are derivable from tags already harvested
  (`wheelchair`, `smoothness`, `surface`, `natural=wood`) at no network cost.
- **2506 of 2512 upcoming events have `price IS NULL`**, so every budget filter but *Egal* empties
  the Termine front. A NULL price is unknown, not free, and must never satisfy "Nur kostenlos".
- **The Termine deck is one distant city.** 302 of 398 accepted upcoming Termine are Ludwigsburg,
  54-67 minutes away; 105 come from one organiser, including **77 whose entire summary is the
  string "Offener Treff"**. Meanwhile 136 undecided events sit within 20 minutes and 203 more
  within 40, 74 of them in Eningen itself.
- 45 published cards still have ≥11 restaurants attached by `cluster` — the display is capped
  now, the attachment is not.
- 232 published outings' only pictures were `rights='unverified'` when this was written. The app
  now shows unverified pictures to nobody, so such cards show the generated card.
  `photos:purge-unverified --apply` removes the rows and the files.
- **Stages still store unverified pictures.** `photos:web`, `photos:maps`, the press-photo stage
  and, every night on a server with `WASGEHT_EVENTS_REFRESH=on`, `events:detail` write
  `rights='unverified'` rows. Nothing serves them, but a purge does not last while these run.
- 6 image rows hold a Commons *page* URL rather than a file URL and silently show nothing.

## Duplicated logic that has drifted

- `IS_A_PHOTO_FILE` is exported from two files with **opposite answers on PNG**
  (`photos-hosts.ts` excludes it after measurement; `photos-commons-search.ts` does not).
- Four regexes answer "is this a photograph": `NOT_A_PHOTOGRAPH` (the audited one), `NOT_A_VIEW`,
  `CREST`, and a placeholder regex. `NOT_A_VIEW` has lost `locator`, `position`, `icon`, `symbol`
  and `piktogramm` relative to its ancestor.
- ~~`NOT_A_VIEW` matches `karte` inside "Ne-ckarte-nzlingen"~~ — **fixed 2026-09-02**: the subject
  gate now reads the title with the place name removed. See findings.md for the lesson.
- The image ladder is written twice (`outings.ts` `IMAGE_ORDER`, `events.ts` `IMAGE_PREFERENCE`),
  byte-identical apart from the subject rank — and findings.md records it being got wrong once.
- Haversine twice (`photos-hosts.ts` vs `lib/geo.ts`), `normalizeName` twice, `onTap` twice,
  discard reasons twice (the server's copy has no reader), event day labels computed on both
  sides with the server's — the correct one, in the household's timezone — thrown away.

## Smaller, cheap, visible

- **9 published outings are named and summarised in English** (#5190, #5195, #5197, #5198, #5200,
  #1140 and three Adventure Golf rows) from the Burladingen/destination.one intake. The app has a
  rule that it must never speak English; here the data does.
- Titles that are codes: #3156 "F3", #3196 "Adventure Golf 817".
- 19 published summaries are fragments or the wrong register — #4783 is a prohibition notice
  ("Bei Zuwiderhaldung droht Anzeige"), #4647 is waymark codes.
- Dead code: `eventTags()` reads `ev.payoff`, a column the `event` table does not have; 8 of 10
  `push-client.js` methods are unreferenced, including the only code that can tell "permission
  blocked" from "no VAPID keys"; `notifs.js:306` re-exports two symbols nobody imports.
- A migration file numbered at or below `user_version` is **silently skipped** (`db/index.ts:88`).
  findings.md already records this costing hours once; `0007` is missing from the sequence, so
  the invitation is sitting there.
- `geocode.ts` and `approach.ts` would overwrite a `human` field layer the day one exists on the
  columns they write.
