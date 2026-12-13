# Open data

was-geht publishes its corpus of family outings and events around Eningen unter Achalm as open
data: a JSON API, a daily GeoJSON dump and a read-only MCP server. This page is for developers.
The German page for visitors is `public/daten.html`, served at `/daten`. The decision behind it
is ADR 0006.

All paths below are relative to the app's own address.

## Licence and attribution

Everything served by the API, the dumps and the MCP server is licensed under the
**Open Database License 1.0 (ODbL-1.0)**: <https://opendatacommons.org/licenses/odbl/1-0/>.
The corpus is built on OpenStreetMap data, which is itself ODbL, so this is the licence it can be
offered under.

Attribution, wherever you show or redistribute the data:

> © OpenStreetMap-Mitwirkende, was-geht

ODbL in short (the licence text is what binds, not this summary): you may copy, adapt and
redistribute the data, including commercially, as long as you **attribute** as above, keep a
**derived database** under ODbL (share-alike) and do not wrap it in technical restrictions that
stop others using it. A map or app that merely *shows* the data (a "produced work") may carry
any licence, but must still attribute.

**Photos are not covered by ODbL.** A photo is a work with its own author and licence. Each
photo in a response carries `author`, `licence`, `attribution` and `source_url`; reuse it under
that licence and show that credit. Only photos whose rights have been checked (`rights='free'`)
are ever included; a photo nobody has verified is left out entirely, URL and credit alike.

Each response carries the licence twice, so it survives being copied:

- headers `X-License: ODbL-1.0`, `X-Attribution: © OpenStreetMap-Mitwirkende, was-geht` and
  `Link: <…/daten>; rel="license"`;
- a body of the shape `{ "licence": { … }, "data": … }`.

## What is in it

**Places** — the published outings: name, slug, short summary, coordinates, municipality and
district, parking, walking distance and ascent, whether it is look-only or seasonal, payoff
tags, endorsement, drive time from Eningen, cost, the corpus-level facts that have evidence,
`sources[]` (where each fact came from, with its own licence and attribution), the OSM
elements it is built on, free photos, `updated_at` and a link into the app.

**Events** — dated things to do: title, summary, start and end, all-day flag, municipality,
venue text, organiser, host, URL, coordinates with their precision, price, signup, a family
judgement (`accepted` or `open`), the place it belongs to, and free photos.

**Hosts and tags** — the event sources and the payoff taxonomy, so filters can be built.

**What is never in it.** No household data of any kind (visits, ratings, notes, lists,
favourites, snoozes, private discards, rosters, accounts, devices, sessions, push
subscriptions); no unverified photos; no pipeline internals (field layers, discovery state,
model or fetch caches, embeddings). **Excluded and rejected places are not in it**: they answer
404 on the API and are absent from the dumps, so a place that was ruled out (no public access,
not an outing) is not republished by accident.

Missing values are `null`, and `null` is a correct answer: the corpus records only what it has
evidence for (ADR 0002). Do not fill gaps with defaults.

## JSON API

Base path `/api/public/v1`. GET only. No authentication; cookies and bearer tokens are ignored.
CORS: `Access-Control-Allow-Origin: *`. Responses are cacheable for five minutes
(`Cache-Control: public, max-age=300`). There are no rate limits; please be reasonable, and use
the dumps for bulk reads.

| Path | What it returns |
|------|-----------------|
| `/api/public/v1` | Index: links to everything below. |
| `/api/public/v1/openapi.json` | OpenAPI description of this API. |
| `/api/public/v1/licence` | Licence and attribution, machine-readable. |
| `/api/public/v1/places` | Places. Query: `bbox`, `town`, `tag`, `q`, `limit` (≤ 500), `offset`, `format=geojson`. |
| `/api/public/v1/places/{id or slug}` | One place. |
| `/api/public/v1/events` | Events. Query: `from`, `to`, `town`, `host`, `q`, `limit` (≤ 500). |
| `/api/public/v1/events/{id}` | One event. |
| `/api/public/v1/hosts` | Event hosts. |
| `/api/public/v1/tags` | Payoff tags. |
| `/api/public/v1/dumps` | Manifest of the available dumps. |
| `/api/public/v1/dumps/places-latest.geojson.gz` | Latest places dump. |
| `/api/public/v1/dumps/events-latest.geojson.gz` | Latest events dump. |

`openapi.json` is the authority on parameter formats; this table is an overview.

## Dumps

A GeoJSON `FeatureCollection` of all places and one of all events, gzipped. Each collection
carries `license`, `attribution` and `generated_at`.

- **Frequency:** produced once a day in the nightly slot, and at start-up if none exists yet.
  The operator switches this on with `WASGEHT_DUMPS=on`.
- **Retention:** the last seven of each are kept. `/dumps` lists them with their SHA-256 and
  feature counts, so a download can be checked.
- **Writing:** to `WASGEHT_DUMP_DIR` (default `data/dumps`) via a `.partial` file and a rename,
  so a reader never sees a half-written dump. By hand: the `dumps:write` CLI command.

## MCP server

A public, read-only [Model Context Protocol](https://modelcontextprotocol.io) server at `/mcp`
(Streamable HTTP, stateless, JSON responses). Same data, same licence, same exclusions as the
API.

| Tool | Does |
|------|------|
| `search_places` | Search places by area, town, tag or text. |
| `get_place` | One place by id or slug. |
| `search_events` | Search events by date range, town, host or text. |
| `get_event` | One event by id. |
| `list_hosts` | The event hosts. |
| `list_tags` | The payoff tags. |
| `dataset_info` | Licence, attribution and dump status. |

It has no write tools and cannot reach household data; a test enforces that it imports only
the public query module.

## How to cite

In a map, app or page that shows the data:

> Daten: © OpenStreetMap-Mitwirkende, was-geht (ODbL-1.0)

In a paper or report:

> was-geht: Ausflugsorte und Termine für Familien rund um Eningen unter Achalm. Datenstand
> &lt;generated_at of the dump&gt;. Lizenz ODbL-1.0. Abgerufen über &lt;URL of the dump or API&gt;.

Give the date of the dump you used: the corpus changes daily. Credit each photo you show with
its own `attribution`.
