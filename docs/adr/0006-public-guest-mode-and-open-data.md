# 0006 — The app opens to guests, and the corpus is published as open data

**Status:** accepted
**Date:** 2026-12-11

## Context

Until now was-geht was one family's tool behind a Google sign-in and an allow-list of
addresses. Everything else in the design assumed that: an anonymous request was refused at the
gate, and the few that were let through (the read token, assist keys, paired devices) all
acted as the owner household.

The corpus has turned out to be useful beyond the house. The places it holds are mostly
unpromoted, which is the point, and the work that went into them — the evidence rules of
ADR 0002, the exclusions of ADR 0004, the photo rights gate — is the part nobody else has done.
Opening it up has two halves that pull in different directions:

- **Visitors** should be able to browse without an account, and keep a list or mark a visit
  without telling us who they are.
- **The household's own data** must not leak. Today an anonymous caller that reached a personal
  route would read the owner household (`userId = viewer?.userId ?? … ?? HOUSEHOLD_USER_ID`),
  public JavaScript still carries the household's own names as the default roster, and photos whose
  rights nobody has checked are shown to everyone who can see the card.

The decisions below were taken by the owner before implementation and are not re-opened here.

## Decision

**Guests browse without sign-in.** With `WASGEHT_PUBLIC=on` (default off: nothing changes) the
gate lets an anonymous request through only on an explicit allow-list of routes — the corpus
reads, weather, hosts, a shared selection, static files, free photos, map tiles and the legal
pages. Every other route answers 401 `{reason:"guest"}`. An anonymous caller is
`ANON_USER_ID = 0`, never the owner household; a request carrying any bearer header is judged as
that bearer and never falls back to guest.

**A guest's personal state stays in the browser.** Favourites, lists, visits, snoozes, discards,
the roster, answered facts and bookmarks live in one localStorage key (`wg.guest.v1`). The
client answers its own personal calls from it in the server's response shapes, so guest writes
cannot fail and need no outbox. Nothing of it reaches the server until the guest signs in.

**Signing in with Google keeps the state server-side, and the first sign-in merges.** On the
first sign-in with a non-empty browser store the app offers to take it over; on yes it is
posted once to `POST /api/guest/import` and folded into the account's household with the
existing `mergeInto` rules, inside one transaction, idempotent per import id. After a 200 the
browser copy is deleted.

**Any Google account may sign up.** Public mode relaxes `WASGEHT_ALLOWED_EMAILS`. Every new
account starts with a household of one and an empty roster.

**Unverified photos are shown to nobody.** Every viewer — guests, other accounts, the owner's
own family, tablets, tokens, the open data — sees `rights='free'` only, `/media/` included, in
every mode. The owner decided (2026-12-11) that the app is the same for the family as for
everybody else; the launch purge (`photos:purge-unverified`) then deletes the unverified rows and
files. (First decided as "owner household and tokens only"; replaced the same day.)

**Uploaded photos are reviewed by the admins, out of sight.** Whoever is on
`WASGEHT_ADMIN_EMAILS` (and the people in their household) reviews; a new upload sends them a
push that opens `#/fotos-pruefen`. The page is in no menu, so the admins' app looks like
everybody's.

**The corpus is published as open data under ODbL-1.0.** Three read-only surfaces, mounted
above the gate, ignoring cookies and bearers, CORS-open, no rate limits:

- a JSON API at `/api/public/v1` (places, events, hosts, tags, dumps, an OpenAPI document),
- a daily GeoJSON dump of places and of events, gzipped, the last seven kept,
- a public MCP server at `/mcp` with read-only tools.

Every response carries the licence and the attribution "© OpenStreetMap-Mitwirkende,
was-geht"; every place carries its `sources[]`, every photo its own author and licence. Records
are built field by field from an allow-list in `src/core/public.ts`, never by spreading a row.

**Discards: a hard reason is corpus-wide, everything else is private.** An owner discard whose
reason is one of `not_an_outing`, `dull_for_kids`, `no_public_access` removes the place for
everyone. Every other discard, and every discard a guest brings in through the import, is a
private exclusion of that household.

## What stays private

None of the following appears in the public API, the dumps, the MCP server or a guest's view:

- any household table: visits, ratings and notes, favourites, lists, snoozes, private discards,
  the roster, answered facts, bookmarks, interactions, push subscriptions, devices, sessions,
  accounts;
- unverified photos, by URL or by credit line, and every `local_path`;
- `field_layers`, discovery and pipeline state, the raw family verdict, model and fetch caches,
  embeddings, `pipeline_run`;
- excluded and rejected places, which answer 404 rather than an empty record.

The stable contract with the voice assistant (`WASGEHT_READ_TOKEN`) is unchanged: its reads, its assist
writes, the tablet deep links, and a refused bearer answering 401/403.

## Alternatives considered

**Keep the app private and publish only the data.** Cheaper, and it would leave visitors with
a dump and no way to use it on a phone, which is what the corpus is for.

**Guest state on the server under an anonymous id.** It would make a guest's list follow a
cookie rather than a browser, at the price of storing personal state for people who chose not to
identify themselves, and of a table nobody could ever clean up honestly. The browser already is
the place the guest chose.

**A licence per field or per source.** The data is mixed with OpenStreetMap throughout, so
ODbL is the licence it can be offered under anyway; per-photo licences are kept because photos
are works, not database contents.

**Rate limits on the open data.** Declined: the surfaces are read-only, cached for five
minutes, and served from a read-only database connection.

## Consequences

- Every new route needs an anonymous decision in `routes.ts`, as it already needs a device
  decision. The default is deny, and the route test fails on an unlisted route.
- `curates` becomes `auth.mode === "off" || viewer?.isOwner`: an anonymous viewer no longer
  counts as the owner.
- Public JavaScript may not carry household facts. The default roster is empty.
- `src/core/public.ts` is the one place that decides what the outside world sees. A field added
  to a table is invisible to the open data until somebody adds it there on purpose.
- Logging out wipes the household mirrors and the outbox from the browser, since the browser
  may now be shared.
- The legal pages (`/impressum`, `/datenschutz`, `/daten`) become part of the app and must be
  kept true as processing changes; `docs/open-data.md` is the developer-facing counterpart of
  `/daten`.
