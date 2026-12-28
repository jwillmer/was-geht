# was-geht

Finds outdoor things to do with small children within an hour's drive of Eningen unter Achalm,
at the foot of the Schwäbische Alb.

**Use it: <https://wohin.jwillmer.de>** (in German, free, no account needed).

[![Three phone screens of the app: a suggested waterfall 16 minutes away, the list of today's events, and a map of all places around Reutlingen](docs/media/screenshots.png)](https://wohin.jwillmer.de)

<sub>A suggestion, the events of the day, the map. Photos: [Gönninger Wasserfall](https://commons.wikimedia.org/wiki/File:G%C3%B6nningen_Wasserfall_(1).jpg) © Windharp, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); Jagdschloss Pfullingen © Vux, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). Map © OpenStreetMap contributors, Protomaps.</sub>

Every family already knows the four places everyone goes. There are several hundred more within
range — forest playgrounds, unmarked ruins, caves, gorges, old quarries, themed trails — that
nothing promotes and no tourism site lists. This project finds those.

## What it does

- **Suggests places** on a phone, one card at a time: what children can do there, how long the
  drive is, and what nobody has checked yet. It never guesses a fact; unknown stays unknown.
- **Lists events ("Termine")** from the calendars of the towns around, also by organiser.
- **Shows a map** from self-hosted tiles, without contacting a map provider.
- **Understands a wish** like "Höhle wo die Kinder klettern können", with a local model when one is running.
- **Keeps a family's own record**: visits, ratings, lists and reminders, shared by a household
  after signing in with Google. A paired tablet can show the same household without its own
  account. A guest's lists stay in their own browser.
- **Publishes its data** as open data: JSON API, daily GeoJSON download, MCP server.
- **Can be asked through an AI assistant**, for whoever wants that: `/ki` explains how, and
  the app works the same without. Assistants start at <https://wohin.jwillmer.de/llms.txt>; the
  MCP server is `https://wohin.jwillmer.de/mcp` (read-only, no sign-in).

## Getting started

Requires **Node 24+** and **pnpm**. Node runs the TypeScript directly and `node:sqlite` is built
in, so there is no build step and no bundler.

A fresh checkout has no data: the pipeline below collects it from open sources. Harvests are
cached, and the first full run takes hours because it is deliberately slow with other people's
servers.

```bash
pnpm install
pnpm db:migrate

pnpm pipeline harvest:osm          # OSM anchors, playgrounds, and the German name sweep
pnpm pipeline harvest:wikidata     # articles and freely licensed photographs
pnpm pipeline cluster              # anchors -> outings, merging duplicates
pnpm pipeline drive-times          # real road routing from Eningen
pnpm pipeline facts                # opening hours, cost, pushchair access from OSM tags
pnpm pipeline geocode              # municipality and district, via Nominatim
pnpm pipeline endorse              # how strongly sources vouch for each place
pnpm pipeline summarise            # Wikipedia extracts, compressed locally
pnpm pipeline publish              # promote what the app may show
pnpm pipeline index                # local embeddings, so search understands German
pnpm pipeline coverage             # what the UI needs vs. what the data can answer
pnpm pipeline stats

pnpm api                           # http://localhost:8735
pnpm mcp                           # curation over stdio
pnpm test
pnpm typecheck
```

Every stage is idempotent and resumable: remote reads are cached for 30 days, writes upsert
on a natural key, and a stage that loses one source reports it and keeps the rest. Re-running
costs only what failed.

`pnpm pipeline` with no arguments lists every command and its flags.

No API keys are needed for any of the above. OSM, Wikidata, OSRM routing and Wikipedia are
all open and unauthenticated. An OpenRouteService key (see `.env.example`) is the intended
upgrade for drive times, since it adds a real isochrone polygon.

### With Docker

```bash
cp .env.example .env
docker compose up -d --build      # http://localhost:8735
```

One container holds the API and the front end. The SQLite database is bind-mounted from `./data`,
so what the pipeline writes on the host is visible without a rebuild. **Back up `./data`**: visit
history and hand-answered facts are the only data in the system that cannot be re-derived.

**Sign-in is off by default, and everybody who reaches the port then reads and writes as one
shared household.** Keep it on localhost or a trusted home network. Before you put it on the
internet, switch on Google sign-in (`WASGEHT_AUTH=google`) and decide whether guests may read
(`WASGEHT_PUBLIC=on`); [docs/deployment.md](docs/deployment.md) explains both, with the reverse
proxy, backups and the nightly event refresh.

## Documentation

| Document | What is in it |
|---|---|
| [CONTEXT.md](CONTEXT.md) | The vocabulary: POI and outing, anchor, payoff, endorsement, exclusion and snooze. Everything else assumes these words. |
| [docs/adr/](docs/adr/) | Why the design is the way it is. Start with [0002, evidence-only enrichment](docs/adr/0002-evidence-only-enrichment.md): it forbids something that looks like an obvious improvement. |
| [docs/pipeline.md](docs/pipeline.md) | How places get in and how they improve. Read it before a harvest: adding places is a chain that strands data if you stop partway. |
| [docs/deployment.md](docs/deployment.md) | Running your own instance: proxy, sign-in, guests, backups, map, tokens. |
| [docs/open-data.md](docs/open-data.md) | The open API, the daily downloads and the MCP server. |
| [docs/findings.md](docs/findings.md) | What was tried, measured and dropped. |
| [docs/notifications.md](docs/notifications.md) | How reminders reach a phone with the app closed. |
| [docs/design-brief.md](docs/design-brief.md) | The brief the first design was made from. |
| [docs/open-issues.md](docs/open-issues.md) · [docs/ideas.md](docs/ideas.md) | Known defects, and ideas nobody has decided to build. |
| [docs/plan-baden-wuerttemberg.md](docs/plan-baden-wuerttemberg.md) | The plan for growing to all of Baden-Württemberg. Not started. |

## Shape

```
registers ──▶  poi  ──cluster──▶  outing  ──curate──▶  published
(osm, wikidata,   raw, ~thousands,   candidate,          what the
 geotop, lubw)    never shown        ~hundreds           app shows
                                          ▲
enrichment ───────────────────────────────┘
(wikipedia,    endorsement: the defence against dull outings
 photos,
 geocode)

web mining ──▶ mention ──resolve── (designed, never built; the `mention`
(seed sites,                        table is empty and nothing reads it)
 fan-out)
```

Two layers, because the unit a family cares about is not a point. "Uracher Wasserfall" is
one outing; OpenStreetMap holds it as a waterfall node, a car park, a playground, a
Gasthof and a hiking way. See [ADR 0001](docs/adr/0001-two-layer-poi-outing-model.md).

## Cost

The pipeline makes **no paid model calls at all.** Work is pushed to the cheapest tier that
can do it honestly:

| Tier | What | Used for |
|---|---|---|
| 0 · code | no model | harvest, clustering, routing, scoring — most of the pipeline |
| 1 · local embeddings | Ollama | German name matching, dedupe, mention resolution |
| 2 · local LLM | Ollama | compressing a sourced paragraph, extracting names from a page |
| 3 · Claude | paid | the final pass only: ambiguous merges, curation decisions |

Tier 2 has an optional second host. Set `OLLAMA_CLOUD_KEY` and a call may name one of the
five models that are free on a keyed `ollama.com` account, which is the same tier doing the
same job about thirty times faster — enough to make a per-page judgement affordable that the
local server would spend hours on. Leave it unset and nothing changes; a model the key may
not use fails over to the local server and says so.

Summaries are the clearest case. Wikipedia's REST API returns a ready-written extract, so
for every outing with an article a summary is a plain HTTP fetch — no tokens, local or paid.
A local model is used only to shorten an over-long extract, which is grounded rewriting
rather than generation. Outings with no source text get no summary, because inventing one
is exactly what [ADR 0002](docs/adr/0002-evidence-only-enrichment.md) forbids.

Every model-assisted step degrades gracefully: with Ollama stopped, the pipeline still runs
and leaves the affected fields null.

## Search

In the app, free-text search is answered by a local embedding model when Ollama runs. People type
what they want to do — "Höhle wo die Kinder klettern können", "Wasser zum Planschen im
Sommer" — and the row it has to match often says only "Bazlenhöhle" and a payoff tag. Those
share no words at all, so a keyword index finds nothing.

`pnpm pipeline index` embeds every outing once (about two minutes for 2400 rows, locally, at
no cost) and re-embeds only what changed since.

Without Ollama, and always in the open API and the MCP server, a text search answers instead: names
and towns, then tags and summaries, then a table of everyday words that stand for something else in
the data ("Schwimmbad" for pools, `src/core/search-words.ts`). The app's own API reports which one
it was: `search` is `semantic`, or `name`, `text` or `synonym` for how the text search matched.

## Layout

```
src/
  db/            schema (migrations/*.sql), migration runner, connection
  lib/           geo.ts (haversine, geohash, German name normalisation), http.ts (cached fetch)
  pipeline/
    taxonomy.ts  WHAT WE HARVEST — the extension point. Adding a kind of place is a row here.
    exclusions.ts  discard once, never investigate again (ADR 0004)
    sources/     one module per upstream register
    stages/      harvest, cluster, resolve, enrich
    cli.ts
```

## Who made this

Initially created by [IT Consulting Willmer](https://itc-willmer.de), software and AI consulting in
Eningen unter Achalm, Germany, as a demonstration project. The story behind it, in German:
[645 Ausflugsziele und eine Regel für die KI](https://itc-willmer.de/blog/Wohin-heute-645-Ausflugsziele-und-eine-Regel).

You are welcome to run your own version for your region. It is then yours: whoever runs a copy is
responsible for its content, its operation and its legal pages. The code comes without warranty or
support (see [LICENSE](LICENSE)).

## Licensing

**Code:** see [LICENSE](LICENSE).

**Data** published by the app (API, downloads, MCP server): Open Database License 1.0 (ODbL-1.0),
attribution "© OpenStreetMap-Mitwirkende, was-geht". Details in
[docs/open-data.md](docs/open-data.md).

The sources: OpenStreetMap is ODbL, © OpenStreetMap contributors. Wikidata is CC0. The LGRB
Geotop-Kataster and LUBW registers are Datenlizenz Deutschland – Namensnennung 2.0. Licence and
attribution are stored per row, not assumed globally. Text from tourism sites and blogs is not
copied: those sources contribute a link and a mention. Event titles, times and short descriptions
come from the towns' public calendars, and each event links to its source.

**Photos** keep their own author and licence, shown with each picture, and are not covered by the
ODbL. The app shows only pictures with a known free licence (`rights = 'free'`), to everybody. A
picture without one is marked `rights = 'unverified'` and served to nobody; the place gets a
generated card instead. Some pipeline stages can still store such pictures. Count them with
`pnpm pipeline photos:purge-unverified`, and delete them, rows and files, with `--apply`.
