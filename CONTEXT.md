# was-geht — domain glossary

Canonical vocabulary. One line per term, agreed meaning, no implementation detail.

## Core entities

- **POI** — a single raw harvested point from an upstream source (OSM node/way/relation, Wikidata item). Cheap, numerous (~thousands), idempotently re-syncable, and **never published to the site**. Exists to be clustered and to supply supporting facts.
- **Outing** — the published entity: one bounded thing worth driving to, from one parking spot, that fills a family afternoon. ~hundreds, curated by hand. This is what a row on the site is.
- **Anchor** — a POI type that alone justifies the drive (ruin, cave, waterfall, observation tower, wildlife enclosure, themed trail, summer toboggan, water playground). Anchors seed outing clusters in pass 1.
- **Cluster** — an anchor plus every POI within roughly 1 km walking distance of it; the raw material a candidate outing is proposed from.
- **Gem pass** — pass 2 of clustering: density analysis over the POIs left over after anchoring, surfacing dense forest clusters with no anchor for human review. The mechanism for finding unpromoted spots that no website lists and no anchor type covers.
- **Supporting feature** — a POI attached to an outing as context rather than as the reason to go (toilets, Einkehr, car park, bench, bbq spot), carrying its distance from the outing.
- **Visit** — a family field note recorded after actually going: date, rating, kids' ages, weather, free text. The highest-trust data in the system.
- **Favourite** — an outing on a person's one "Favoriten" list (a collection of kind `favourites`), set by the star in the app or by the voice assistant. Not a rating: ratings live on visits (1–5).

## Lifecycle

- **Candidate** — a proposed outing produced by clustering, not yet reviewed by a human. Never appears on the site.
- **Published** — a candidate a human has approved. Appears on the site.
- **Rejected** — reviewed and refused; kept so re-sync never re-proposes it.
- **Stale** — was published, but an upstream source changed underneath it; needs re-review.
- **Curation** — the human review step moving candidate → published/rejected, done by talking to Claude through the MCP server rather than through an admin UI.

## Geography

- **Isochrone** — the polygon reachable within 1 hour by car from Eningen unter Achalm, computed via OpenRouteService. Defines the harvest boundary. Deliberately not a circle: motorways skew it hard toward Stuttgart and Ulm.
- **drive_minutes** — car travel time from Eningen to an outing's car park, computed once at build time and cached in the DB. The site never routes at runtime.

## Scope

- **Goal** — discovery, not trip-planning: surface spots around home the family does not know about yet, and learn the surroundings over time. Recall beats precision — a missing spot is the failure mode, a dull spot that got visited is still a success. Novelty is a first-class ranking signal.
- **Proximity ring** — the drive-time band an outing falls in (~10 / 20 / 40 / 60 min). Near rings are weighted up, not down: an unknown spot ten minutes away is worth more than a known one an hour out.
- **Dud tolerance** — low, and it is the binding constraint. Kids aged 3-10 stop agreeing to go out if outings keep disappointing, so a wasted Saturday costs far more than a missed spot. Recall governs the DATABASE (harvest wide, publish thin); precision governs what the site SUGGESTS.
- **Payoff** — what a child actually gets to *do* at an outing, not what there is to look at: climb, splash, animals, dark/cave, height/view, slide, fire, dig, hide. Inferred only from source evidence (tags, geometry, geotope type), never invented. An outing with no payoff is ranked down hard and labelled look-at-only.
- **Fallback** — the nearest kid-proven spot within ~10 minutes' drive of an outing, stored on every row so an unknown spot can always be rescued into a decent afternoon.
- **Kühle Orte** — the heatwave filter: cave, water, or recorded shade. Not a comfort preference but the difference between going out and staying in, on the days the Alb sits at 35 degrees. The three arms are ORed because any one of them is enough; the shade arm is written `shade > 0` so it starts contributing the day that column is populated rather than needing a code change. The chip is there from May to September.
- **Bei Regen** — places recorded as indoors, by the household or the corpus: the same rule as typing "Regen" into the search. Unknown is not indoors. Termine are left out, because none says whether it is under a roof.
- **Audience** — families with small children around Eningen. Built for one household and open to everybody since December 2026 (ADR 0006). Not a tourism site: it promises no complete coverage, and it shows only pictures with a known free licence.
- **Write path** — the app runs as a self-hosted Docker container with a real API over a single SQLite file in a volume. Three writers share it: the pipeline scripts, Claude via the MCP server, and the family through the phone UI (ratings, snoozes, discards). Superseded the earlier static-export design once local Docker hosting became available.
- **Snooze** — hiding an outing for a while because it is not right *today*; fully reversible and the default meaning of a quick dismissal. Distinct from an exclusion, which is permanent and deliberately harder to trigger.

## Sourcing

- **Register** — an authoritative structured dataset harvested in bulk (OSM via Overpass, Wikidata, LGRB Geotop-Kataster, LUBW Naturdenkmale, LGL). Answers *does it exist*; says nothing about whether it is any fun.
- **Terrain sweep** — deriving candidate spots from LGL's open 1 m bare-earth LiDAR model (DGM1) and its hillshade, where unrecorded quarries, earthworks, hollow-ways and cave mouths are visually obvious under forest. The only source that finds things no dataset lists at all. Deferred to a later phase.
- **Mention** — one occurrence of a place name on a web page, carrying the name, surrounding context, the URL, and whether the source is family-focused. The unit the web-mining layer emits; it is not itself a POI.
- **Seed list** — the hand-picked set of ~25 sites parsed for mentions (family blogs, outing portals, Albverein, Biosphärengebiet, Gemeinde and tourism pages).
- **Fan-out** — templated web searches run across every municipality inside the isochrone to surface mentions the seed list misses.
- **Endorsement** — how strongly independent sources vouch for a spot, 0-10. Registers give recall; endorsement gives precision, and it is the main defence against dud visits. It was designed to come from weighted mention count and does not: web mining was never built, so `stages/score.ts` computes it from evidence we hold — a Wikipedia article (+4), a freely licensed photograph (+2), OSM and Wikidata agreeing (+2), extra distinct sources, a multi-anchor cluster, less a penalty for a name that says the thing is gone. Mentions would slot in on the same footing.

## Exclusions

- **Exclusion** — a recorded decision never to investigate something again. Keyed by (kind, key) across osm_id, wikidata_id, url, search_query, anchor_poi and geohash+normalized-name, so the same discard catches the thing however it comes back.
- **Key auto-derivation** — a single discard call writes every derived key for that thing, so robustness against id churn never depends on the caller reasoning about keying.
- **Hard vs soft exclusion** — hard reasons (not_an_outing, dull_for_kids, no_public_access) never reopen; soft reasons (gone, too_far, unverifiable) may reopen when genuinely new evidence arrives. This binds the pipeline: a household takes back what it hid itself, whatever the reason.

## Working principles

- **Context economy** — a first-class design constraint, not an optimisation. Every MCP tool returns decision-ready, pre-digested, batched results; nothing enters context that does not require judgement. Where a lookup would cost context, add a helper instead.
- **Claude decides, scripts fetch** — anything deterministic (fetching, geocoding, distance, routing, clustering, thresholding, dedupe above threshold) is a script writing to SQLite. Claude never crawls, never scans lists, and only ever sees the residue that genuinely needs a judgement call. Read tools filter exclusions server-side AND an explicit check is available for pruning a list before investigating.

## Re-sync

- **Field layer** — which authority set a given field: `harvested` (from a register), `computed` (derived from geometry or routing), or `human` (set by you during curation). Re-sync overwrites harvested and computed fields freely and never touches a human one.
- **Drift** — an upstream source now contradicting a human-set field. Recorded as a note in a review queue rather than applied; the queue is safe to ignore indefinitely.
- **Visit immutability** — visit rows are never written by any automated process. They are the highest-trust data in the system and only ever grow.

## Images

- **Image ladder** — the ordered attempt to find a picture for an outing: Wikidata/Wikimedia Commons, then a geo-radius search of open imagery (Mapillary, CC-licensed geotagged Flickr), then a generated card rendered from terrain, hillshade, walk shape and payoff icons. A family photo from a visit overrides every automated source.
- **Generated card** — the always-available fallback visual built from data already held. Not a placeholder: for a spot nobody has photographed it is a more honest depiction than a stock image, and it is never unlicensed.

## Collections

- **Collection** — a named hand-made grouping of outings ("für Regentage", "wenn Oma dabei ist"), used to find things again quickly. Household-scoped and shared by everyone; not owned by a person.
- **Favourite** — a one-tap collection, the lightweight case of the same mechanism.
- **Household scope** — visits, lists, favourites, snoozes and the roster belong to a household and are shared by its members. With sign-in off there is exactly one household, and everybody who reaches the app is in it. With Google sign-in each account belongs to a household, and others join by invite. A guest's state stays in their own browser.

## Runtime

- **Node-native TypeScript** — Node 24 executes `.ts` directly by stripping types, and `node:sqlite` is built in, so the project has no build step and no bundler. Runtime dependencies are few and listed in `package.json`; the one native module, `sharp`, ships prebuilt and only the pipeline uses it.
- **Stage** — one resumable step of the pipeline (harvest, cluster, resolve, enrich), invoked from the CLI, recorded in `pipeline_run`, and safe to re-run: every remote read goes through a persistent fetch cache and every write upserts on a natural key.
- **Selector** — a declarative row in `taxonomy.ts` binding an upstream tag filter to our `kind`, whether it is an anchor, and the payoff it implies. Adding a new kind of place is a row here rather than code.

## Search

- **Semantic index** — one locally computed embedding per outing, stored in `outing_embedding` with a hash of the text it came from, so a re-run only re-embeds what changed. Built by `pipeline index`. See [ADR 0005](docs/adr/0005-local-embeddings-for-search.md).
- **Embedded text** — name, municipality, German payoff **labels**, member kinds and summary, in that order. The labels matter: for the three quarters of outings with no summary, the payoff tags are almost the entire document.
- **Relative cutoff** — search keeps hits within a fixed margin of the *best* hit rather than above a fixed score, because cosine scores are not comparable between queries. A fixed threshold is always simultaneously too strict for one query and too loose for another.
- **Search mode** — which mechanism answered: `semantic` when the local model was reachable; without it `text` when tags or summaries matched, `name` when only names did. Reported by the API so the interface can say so instead of quietly getting worse.

## The family

- **Roster** — the people the app plans for, in the `person` table: name, kid or adult, **birth year**, and whether they are household or a guest. Editable from the phone under Einstellungen → Haushalt, and shared by all of the household's phones, because a roster that lives in one browser's storage is not the household's roster.
- **Birth year, not age** — a stored age is wrong within a year of being written, so the roster stores the year someone was born and derives the age on the spot. This replaced `src/family.ts`, which held ages-at-a-date and aged them forward — the same idea, one edit away from going stale. `family.ts` survives as the seed of record for the example household (Emma 2024, Ben 2022, Paul 2019).
- **Guest** — someone along for one trip who is not part of the household. Counts for "wer ist dabei" and for what a place has to suit; never counts as the resident adult the roster refuses to be left without.
- **Toddlers count** — a family may bring a child below the 3-10 band the corpus was gathered for. This makes `stroller_ok` and `carrier_needed` the most load-bearing facts in the system: they decide whether the whole family goes or half of it does.
- **Coverage** — the measured gap between what a screen wants to show and what the database can answer, per field, from `pipeline coverage`. Used to decide which gap is worth a stage; a low number is usually honest NULL rather than a bug.

## Cost tiers

- **Tier 0 — deterministic code** — fetching, parsing, geocoding, routing, clustering, thresholding, scoring. No model of any kind, and it is the overwhelming majority of the pipeline. Harvest, clustering, drive times and endorsement all sit here and cost nothing per row.
- **Tier 1 — local embeddings** — German place-name matching, dedupe and the whole search index via Ollama (`bge-m3`). Thousands of comparisons, no tokens, no network.
- **Tier 2 — local LLM** — bulk German text work through Ollama: compressing a sourced paragraph, pulling place names out of a page. Hundreds of calls at no marginal cost.
- **Tier 3 — Claude** — the final pass only: ambiguous merges, curation decisions, and anything where being wrong is expensive. Never bulk work.
- **Grounded compression** — rewriting text that a source actually asserts, as opposed to generating prose about a place. The only text task a model is permitted to do here, and the reason Wikipedia extracts are fetched deterministically before any model is involved.
- **Graceful degradation** — every model-assisted step must work with the model absent. If Ollama is not running the pipeline continues and leaves the affected field null, which is a valid state by design.
