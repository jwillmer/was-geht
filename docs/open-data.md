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
tags, endorsement, drive time from Eningen, cost and how to read it (`admission`), the corpus-level facts that have evidence,
`sources[]` (where each fact came from, with its own licence and attribution), the OSM
elements it is built on, free photos, `updated_at` and a link into the app (`app_url`,
`/ort/<slug>`).

**Events** — dated things to do: title, summary, start and end, all-day flag, municipality,
venue text, organiser, host, URL, coordinates with their precision, price, signup, a family
judgement (`accepted` or `open`), the place it belongs to, the drive time from Eningen, free
photos and a link into the app (`app_url`, `/termine/<id>`). Events cover the towns and museums
whose calendars we read, listed under `/hosts`, and no others: an empty answer does not mean that
nothing is on.

**Memorials of violence** (a former killing centre, a war memorial) are in the data and marked
`memorial: true`, so that what happened there is not forgotten. The lists of the API and the MCP server
are read out to families looking for a day out, so they do not put a memorial among the outings. They
say that there is one (`memorials_not_listed`), and list it when `q` names it or asks for places of
remembrance (`Gedenkstätte`, `Mahnmal`, `Nationalsozialismus`). A lookup by id, slug or name finds them,
with a `note` that says what the place is, and carries no tags. The dumps and the site map hold them
all, and `/ausfluege/orte-des-gedenkens` lists them.

**Hosts and tags** — the event sources and the payoff taxonomy, so filters can be built.

**What is never in it.** No household data of any kind (visits, ratings, notes, lists,
favourites, snoozes, private discards, rosters, accounts, devices, sessions, push
subscriptions); no unverified photos; no pipeline internals (field layers, discovery state,
model or fetch caches, embeddings). **Excluded and rejected places are not in it**: they answer
404 on the API and are absent from the dumps, so a place that was ruled out (no public access,
not an outing) is not republished by accident.

Missing values are `null`, and `null` is a correct answer: the corpus records only what it has
evidence for (ADR 0002). Do not fill gaps with defaults.

Fields that are easy to misread:

| Field | Meaning |
|-------|---------|
| `cost.adult_cents`, `cost.child_cents` | `0` is free. `null` is **unknown, not free**: most places have no record, places with an entrance fee among them. `cost.note` is what is known without an amount. |
| `admission` | How far `cost` can be read. `free` and `price` are recorded for this place. The other three mean that **nothing is recorded**, and say only what kind of place it is: `open_ground` has no till as a rule (playground, trail, ruin), `usually_charged` often has one (pool, museum, zoo, show cave), `unknown` is neither. Do not show any of these three as "free". |
| `facts.*` | `null` is unknown, never "no". Flags are `0` no and `1` yes; `shade` also has `2`, which is yes too. No place has an age (`age_min`, `age_max`) today. |
| `facts.indoor` | `1` recorded as indoors, `0` recorded as outdoors, `null` not looked at, which is most places. |
| `look_at_only` | `true`: nothing is recorded there for a child to do. |
| `memorial` | `true`: a site that remembers violence, not an outing with small children. Say so when you name it. |
| `seasonal` | `false`: no season is recorded. It does not mean open all year. |
| `endorsement` | 0 to 10: how strongly independent sources vouch for the place. Not a visitor rating. |
| `drive_minutes_from_eningen` | By car from Eningen unter Achalm. For an event it leads to the municipality's centre unless `coord_precision` is `venue`. |
| `starts_at`, `ends_at` | As the source wrote them: a date, a UTC or offset stamp, or a Berlin time without a zone. |
| `starts_local`, `ends_local` | The same on the clock in Europe/Berlin, `2026-12-27T15:00`; a bare date where no time is known. Show these. |
| `family` | `accepted`: the source names children or a fitting age. `open`: for everyone by its kind. |

## JSON API

Base path `/api/public/v1`. GET only. No authentication; cookies and bearer tokens are ignored.
CORS: `Access-Control-Allow-Origin: *`. Responses are cacheable for five minutes
(`Cache-Control: public, max-age=300`), compressed for a client that accepts gzip, and carry an
`ETag`: ask again with `If-None-Match`, and an unchanged answer is an empty 304. There are no rate
limits; please be reasonable, and use the dumps for bulk reads.

| Path | What it returns |
|------|-----------------|
| `/api/public/v1` | Index: links to everything below. |
| `/api/public/v1/openapi.json` | OpenAPI description of this API. |
| `/api/public/v1/licence` | Licence and attribution, machine-readable. |
| `/api/public/v1/places` | Places. Query: `bbox`, `town`, `tag`, `max_drive_minutes`, `indoor=true`, `q`, `limit` (≤ 500), `offset`, `format=geojson`. |
| `/api/public/v1/places/{id or slug}` | One place. |
| `/api/public/v1/events` | Events. Query: `from`, `to`, `town`, `host`, `q`, `limit` (≤ 500), `offset`, `format=geojson`. |
| `/api/public/v1/events/{id}` | One event. |
| `/api/public/v1/hosts` | Event hosts. |
| `/api/public/v1/tags` | Payoff tags. |
| `/api/public/v1/dumps` | Manifest of the available dumps. |
| `/api/public/v1/dumps/places-latest.geojson.gz` | Latest places dump. |
| `/api/public/v1/dumps/events-latest.geojson.gz` | Latest events dump. |

`openapi.json` is the authority on parameter formats; this table is an overview.

All filters apply together. Several tags (`tag=spielen,wasser`) mean the place has all of them.
There is no age filter, because no ages are recorded.

### Words in `q`

`q` takes German words, whole questions included: "Wo kann man bei Regen hin?" comes down to
"Regen". Every meaningful word has to match, and the best match comes first: the exact name, then
name and town, then tags and summary, then everyday words that stand for something else in the data
("Schwimmbad" for pools, "Rollator" for places recorded as fit for a pushchair). A word that names a
condition is answered from recorded facts only, so "Regen" finds the few places recorded as indoors
and not every place that would do. This API and the MCP server share the search and its word table
(`src/core/search-words.ts`), and so does the app, unless its server runs the local model: then the
app searches by meaning and may order or choose differently.

An answer can carry these remarks:

- `ignored`, beside `data`: query parameters this route does not have. The answer is **not**
  filtered by them.
- `hint`, beside `data`, only on an empty list: why nothing matched and what would, for example
  that a town is not among our event sources.
- `data.not_recorded`, with `indoor` or `max_drive_minutes`: how many places match everything else
  but have no record of that fact. They are not in the list, and they are not a "no".

- `data.memorials_not_listed`: how many memorials match as well and are not in the list; see above.
- `data.search`, with `q`: `matched` is how the weakest item matched (`name`, `text` or `synonym`),
  and with `synonym`, `read_as` lists each everyday word and its reading, in German:
  `{"word": "regen", "as": "als drinnen erfasst"}`. Show the reading with the results.

With `format=geojson` all of them are members of the collection.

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
(Streamable HTTP, stateless, JSON responses, no sign-in). Same data, same licence, same
exclusions as the API. It introduces itself to users as "Wohin heute?".

| Tool | Does |
|------|------|
| `search_places` | Search places by text, town, tags (all of them), drive time, indoor or area. |
| `get_place` | One place, the full record, by id, slug or name. |
| `search_events` | Search events by date range, town, host or text. |
| `get_event` | One event, the full record, by id or title. |
| `list_hosts` | The event hosts. |
| `list_tags` | The tags in use. |
| `dataset_info` | Counts, licence, attribution and download addresses. |

It differs from the API where a language model needs it to:

- A search returns 10 short records, 25 at most: known facts only, the summary cut at 200
  characters. A field that is not listed is unknown.
- An argument a tool does not have is refused, with the valid ones named. The API answers and
  lists it under `ignored`.
- A name that is not exact, or that several records share, returns the closest ones to choose
  from instead of a guess.
- An empty search carries the same `hint` as the API; `search_events` also gives today's date.
- Tags that no place carries are left out.

It has no write tools and cannot reach household data; a test enforces that it imports only
the public query module.

## Pages, site map and `/llms.txt`

With guest mode on (`WASGEHT_PUBLIC=on`) the same data can be read as ordinary web pages, without
running the app:

| Address | What it holds |
|---------|---------------|
| `/ort/<slug>` | One place: title, preview picture with credit, facts, what is not known, schema.org `TouristAttraction`. |
| `/termine/<id>` | One event: the same with schema.org `Event`. |
| `/termine/<id>.ics` | The event for a calendar, with a reminder at 18:00 the day before. |
| `/ausfluege`, `/ausfluege/<kind>` | Places by kind (caves, castles, playgrounds, …), for searches like "Höhlen bei Reutlingen". A place is listed for what it is, not for what is near it. |
| `/ausfluege/termine` | The family events of the next 60 days. |
| `/sitemap.xml` | Every place and every coming event; `robots.txt` names it. |

They are read through the same functions as the API. An address the API answers with 404 gets the
app's own page with status 404 and `noindex`. The structured data holds recorded facts only:
`isAccessibleForFree` appears only when the place is recorded as free, and `endDate` only when the
announcement has a usable end. With guest mode off, a stranger gets the sign-in page instead.

## How a program finds its way in

These answer in every mode, to anybody. `src/api/well-known.test.ts` follows every address in them.

| Address | What it is |
|---------|------------|
| `/llms.txt` | For an AI assistant: what the data covers, how to read it, whole addresses to open for one that cannot speak MCP. Every page links to it. |
| `/.well-known/api-catalog` | RFC 9727: where the API, its description and the MCP server are. |
| `/mcp/server-card`, `/.well-known/ai-catalog.json` | MCP Server Cards (SEP-2127): name, version and address of the MCP server. |
| `/openapi.json` | Leads to `/api/public/v1/openapi.json`. |

`server.json` in the repository is the entry for the [MCP registry](https://registry.modelcontextprotocol.io).
A published version cannot be changed: raise `SERVER_INFO.version` (`src/mcp/public.ts`) and
`server.json` together, then `mcp-publisher login github` and `mcp-publisher publish`.

## How to cite

In a map, app or page that shows the data:

> Daten: © OpenStreetMap-Mitwirkende, was-geht (ODbL-1.0)

In a paper or report:

> was-geht: Ausflugsorte und Termine für Familien rund um Eningen unter Achalm. Datenstand
> &lt;generated_at of the dump&gt;. Lizenz ODbL-1.0. Abgerufen über &lt;URL of the dump or API&gt;.

Give the date of the dump you used: the corpus changes daily. Credit each photo you show with
its own `attribution`.
