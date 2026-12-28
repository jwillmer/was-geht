# Deployment

How to run was-geht yourself: one container, one data directory, and a reverse proxy in front if
it should be reachable over https. The public instance is <https://wohin.jwillmer.de>.

This guide uses two words throughout. **The server** is the machine that runs the container and
that phones open. **The workstation** is the machine where you run the place pipeline. They can be
the same machine; everything about `pnpm pipeline push` then does not concern you.

| | Workstation | Server |
|---|---|---|
| What it is for | building the place data, and looking at it | what people open on their phones |
| Reached as | `http://localhost:8735` | your https address, e.g. `https://wohin.example.org` |
| TLS | none | your reverse proxy |
| Sign-in | off | Google |
| The pipeline | runs on the host, against `./data` | only the nightly event refresh, when switched on |

## Quick start

```bash
cp .env.example .env              # everything in it is optional for a first look
docker compose up -d --build      # http://localhost:8735
docker compose logs was-geht
```

The database, the stored pictures and the map files live in `./data`, mounted at `/data`.
**A new deployment starts empty.** There are two ways to fill it:

- **Run the pipeline** on the host against the same `./data` (README, "Getting started"). The
  container sees the result without a rebuild.
- **Bring a database you already have**, with your own seed archive: see "Starting from your own
  seed archive" below.

With sign-in off (`WASGEHT_AUTH=off`, the default) everybody who can reach the port reads and
writes as one shared household. That is meant for localhost and a trusted home network only. Turn
Google sign-in on before the app is reachable from the internet.

On Windows, Docker Desktop's firewall rules usually block other devices on the network from the
published port until you allow it there. SQLite cannot use WAL journaling across a Windows-to-Linux bind
mount, so `openDb` falls back to the rollback journal there: slower under concurrent writes,
otherwise identical.

## Behind a reverse proxy

The app does not terminate TLS, obtain a certificate, or run a proxy. Any reverse proxy works. It
has to do four things:

1. Terminate TLS for your hostname and forward to port **8735** of the container.
2. Set `X-Forwarded-Proto: https`.
3. Pass the original `Host` header through unchanged.
4. Append the caller's address to `X-Forwarded-For`. The limits on pairing codes and invite codes
   count by its last entry.

**Behind Cloudflare or another CDN** that last entry is the CDN's address, shared by many visitors,
so one person's wrong codes would lock out others. Name the header in which the CDN passes the
visitor's address:

```
WASGEHT_CLIENT_IP_HEADER=cf-connecting-ip   # default unset
```

Set it only when every request comes through that CDN. Whoever reaches the proxy or port 8735 past
it can write any address into the header, so neither may be reachable from the internet directly.

Some proxies do all of this by default, others (nginx) need the headers set explicitly.

A proxy that runs in its own container has to share a Docker network with the app. The commented
`networks:` block in `docker-compose.yml` is for that. If the proxy answers 502 although the app is
running, a missing shared network is the usual reason.

Once the proxy works, publish port 8735 only where you need it. `127.0.0.1:8735:8735` in
`docker-compose.yml` keeps it on the machine itself, which is still enough to tell "the app is
down" from "the proxy is down".

## `APP_ORIGIN` — the one variable that matters

In the server's `.env`:

```
APP_ORIGIN=https://wohin.example.org
WASGEHT_AUTH=google
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
```

`APP_ORIGIN` is not decoration. Two things fail without a word when it is wrong:

1. **The OAuth redirect URI**, derived as `${APP_ORIGIN}/auth/google/callback` in
   `src/api/auth.ts` so that it cannot drift from the origin. Leave it at
   `http://localhost:8735` and Google is asked to redirect to a machine it cannot reach.
2. **Whether the session cookie is marked `Secure`** — `secureCookie: origin.startsWith("https://")`
   in `authFromEnv`. The two are wrong in different ways. An http `APP_ORIGIN` on an https
   deployment fails at Google first, on the redirect URI, so it never reaches the cookie. An
   https `APP_ORIGIN` reached over plain http is the quieter one: the browser discards a
   `Secure` cookie set on an insecure origin, so the round trip through Google succeeds, the
   app redirects home, and the phone is still signed out with nothing to say why.

Google matches a redirect URI byte for byte, so the hostname registered in the Google console and
the one in `APP_ORIGIN` have to be identical. A difference is `redirect_uri_mismatch` and no
sign-in at all.

It is also the address the app gives out: the page addresses and previews search engines and chats
read, the site map, invite and pairing links, and every link in the open API, the MCP server and the
daily dumps. A wrong one sends people to the wrong place.


## `WASGEHT_ALLOWED_EMAILS` — who may sign in

Two gates stand in front of this app, and they are edited in different places.

**Google's test-user list** decides who can finish the OAuth flow at all. It belongs to the
OAuth client, lives in the Google Cloud console, and nothing in this repository can read it —
which is why "who can get into the container" used to be a question the code could not answer.

**`WASGEHT_ALLOWED_EMAILS`** is the second gate and lives with the deployment:

```
WASGEHT_ALLOWED_EMAILS=you@example.com,second@example.com
```

Comma-separated, compared lowercased and trimmed, whole addresses only — `@example.com` as an
entry matches nobody rather than quietly meaning everyone at that domain.

**On an https `APP_ORIGIN` the app refuses to start without it,** unless public mode is on (next
section). Not a warning — a refusal,
with the variable named in the message. Left unset, the only thing deciding who gets in is
Google's test-user list, and the day that consent screen is published — or Google moves it out
of Testing on its own — every account on the internet completes the flow, is given an account,
and is handed the corpus and `/media/`. Nothing would look wrong in any log. A container that
will not start is a failure somebody notices; the alternative is one nobody does.

**On http it stays optional and means "anyone Google admits".** A workstation, `localhost`, a
plain-http box on the home wifi: requiring it there would break every dev run to protect a
sign-in that cannot complete on that origin anyway, because the session cookie is `Secure`.

There is no override flag. A flag is the thing somebody sets once to get past a deploy and
never removes. The startup log says which is in force:

```
sign-in: google, 2 address(es) allowed
sign-in: google, no allowlist — any account Google admits may sign in. …
```

The addresses themselves are never logged.

A refused sign-in writes nothing — no account, no session, no row — and the login page shows a
refusal screen naming the address that was turned away, because the usual cause is the wrong
one of two Google accounts on the same phone. That address travels in a two-minute cookie
scoped to `/login`, not in the URL, so it stays out of browser history and out of any access
log in front of the app.

**If the container is not started by `docker compose`,** `env_file: .env` does not apply. Set every
variable on this page in whatever starts the container instead.

Removing an address does not sign that person out — their session row survives until it
expires. To end it immediately, delete the account with the command in "Deleting an
account". Never delete the `app_user` row by hand: that also takes what the person recorded for
others in a shared household.

## `WASGEHT_PUBLIC` — guests, and sign-up for anyone

| Variable | Meaning |
|---|---|
| `WASGEHT_PUBLIC` | `on` turns public mode on. Unset, empty or `off` leaves it off. Any other value is logged as an error and read as off, so a typo never opens the app. Ignored (with an error line) when `WASGEHT_AUTH=off`. |

With public mode **off** nothing on this page changes. With it **on** (and `WASGEHT_AUTH=google`):

- **Anyone may read without signing in.** A request with no session, no device cookie and no
  `Authorization` header may load the pages and the app shell, `/tiles/`, and the corpus reads
  marked `anon: "allow"` in `src/api/routes.ts` (`/api/outings`, `/api/events`, `/api/meta`,
  `/api/weather`, `/api/hosts`, `/api/auswahl`). It reads as nobody (`ANON_USER_ID`): no visits,
  snoozes, favourites or roster of any household, and `/api/meta` has an empty `family`.
  Everything else answers `401 {"error": "Bitte anmelden.", "reason": "guest"}`. `/media/` is open
  too, and serves freely licensed pictures only, to guests and to everybody else.
- **A shared link says what it is.** `/ort/<slug>` and `/termine/<id>` carry their own title,
  preview and facts, and `/sitemap.xml` lists them ([open-data.md](open-data.md)). The addresses in
  them are built on `APP_ORIGIN`.
- **Any verified Google account may sign up.** `WASGEHT_ALLOWED_EMAILS` is no longer required on
  https, and is ignored when set; the boot line says `sign-in: google, PUBLIC …`. A new account
  gets its own empty household of one, as before.
- **Token callers and tablets are unchanged.** A bearer that is not accepted still gets a plain
  401 (no `reason`), the read and assist tokens read as the household as before, and a paired
  device keeps its allow-list. A removed device is still sent back to `/koppeln`.
- `/auth/me` answers with `"public": true`, so the front end knows it may offer guest mode.

**Discards with sign-in on:** the owner's discard retires a place for everybody only for a hard
reason (`not_an_outing`, `dull_for_kids`, `no_public_access`). A soft reason (`too_far`, `gone`,
…) is a private exclusion of the owner's household, like anybody else's, so strangers do not
lose a place because it is far from Eningen. With `WASGEHT_AUTH=off` every discard is still the
corpus's, as before. A household takes back whatever it hid itself, for any reason; what the pipeline
ruled out for a hard reason stays out (ADR 0004).

## Photo review: `WASGEHT_ADMIN_EMAILS`

Nobody sees a picture whose rights are unverified, the family included: every read and
`/media/` hands out freely licensed pictures only. Photos that families upload wait for review.
The people who review are the ones on `WASGEHT_ADMIN_EMAILS` (see "When a night needs attention" below), and
everybody in their household. A new upload sends them a push, "Neues Foto wartet auf Prüfung:
<Ort>", that opens `#/fotos-pruefen`; the page is in no menu. Without push keys the notice goes to
the log as `attention (push not configured): …`. The same people discard a place for everybody
(hard reasons only, see above).

With sign-in on and the variable unset nobody can review, and the boot log says
`WASGEHT_ADMIN_EMAILS is not set: no Google account can review uploaded photos`.

## Legal pages and the operator details

`/impressum`, `/datenschutz` and `/daten` answer everybody, signed in or not, public mode or not,
and the login page links them. The operator's details are never in the repository: the server
fills them into the pages from

| Variable | Fills |
|---|---|
| `WASGEHT_OPERATOR_NAME` | `#op-name` |
| `WASGEHT_OPERATOR_ADDRESS` | `#op-address`; a newline (or a literal `\n`, for `.env` files) becomes a line break |
| `WASGEHT_OPERATOR_EMAIL` | `#op-email` |

With guest mode on (`WASGEHT_PUBLIC=on`), `/api/meta` also gives the e-mail address as `contact`, in two parts (before and after the @), so
that the app can offer to report a mistake. There it stands in plain text, unlike on the pages, which
hide it from address harvesters.

Read once at start, HTML-escaped. Unset leaves the page's placeholder ("[… nicht eingetragen]"),
which shows plainly what is missing.

## What the app sees behind the proxy

`src/api/origin.ts` reads `x-forwarded-proto`, takes the **first** hop in the chain (the one that
faced the phone), and answers `requestIsSecure` from it. To check what arrives, open
`/api/push/config` on the https address, in a signed-in browser when sign-in is on:

```
{... "origin":"https://wohin.example.org", "secureOrigin":true}
```

Service workers, the Push API and the notification screen all key off `secureOrigin`, so they
switch themselves on for the https address and say why they are unavailable on a plain-http one.

`origin.ts` explains why trusting a header a client could forge is acceptable here: the answer
picks a sentence in the UI and authorises nothing. It is worth re-reading before anyone is
tempted to make an access decision from it.

## Opening the app on the plain port

The app answers on both addresses at once, the https one and the published port; `origin.ts` was
written for that.

On the plain-http port, once `APP_ORIGIN` is https, a browser **cannot complete a Google sign-in or
pair a device**: both end in a `Secure` cookie, which a browser on a plain-http origin discards. It
sees what somebody without a session sees: the sign-in page, or the guest view in public mode.

Bearer tokens (see "Read access" and "Household writes" below, and the push) do not depend on a
cookie. Send them over https only, so nobody on the way can read them.

If the gate is ever loosened, or a session cookie is ever set without `Secure`, a published plain
port becomes a way past the accounts, and it has to go.

## Geräte koppeln

A **device** ("Gerät") is a browser that cannot do a Google sign-in, typically a wall
tablet, that acts as one person's account. It sees that person's lists, visits and
favourites, and what it records lands in that account marked as coming from the device
(`via = 'device:<id>'`). The header on the device reads "Gerät · <name>", so the people in
front of it can tell it is not somebody's phone.

**Pairing**, once per device, by the person whose account it is:

1. On your own phone or laptop, signed in on the **https** address: Settings (gear) › Geräte ›
   "Gerät hinzufügen", give it a name ("Tablet").
2. The app shows a link `https://<origin>/koppeln#ABCDE-FGHJK` and the code. Open the link on
   the tablet and press **"Koppeln"**, or open `https://<origin>/koppeln` there and type the code.
   The link only fills in the code; it never pairs by itself. A browser somebody is signed in
   on is refused ("Bitte zuerst abmelden"): sign out there first.

A removed or expired device is sent back to `/koppeln` ("Dieses Gerät ist nicht mehr gekoppelt"),
not to the Google sign-in, and its dead cookie is cleared there.
3. The code is valid for **15 minutes** and works **once**. Expired or used: "Neu koppeln" in the
   same list issues a fresh one. Redeeming a fresh code replaces the device's old cookie.

https only: the device cookie is `Secure`, so pairing over the plain-http port (8735) cannot
work, and `/koppeln` says so there. Failed codes are rate-limited: 20 an hour per caller address (see "Behind a reverse proxy"), 1000 an hour in all, then 429.

**What a device may do:** browse everything a person can see (places, Termine, the map, lists,
the selection page below), record a visit ("Wir waren da"), favourite a place and put it into
or take it out of an **existing** list, snooze and unsnooze a single place ("Nicht heute"), and
mark or unmark a Termin.

**What it may not do:** settings of any kind (the household roster, push and reminders, the
devices list, signing out), discarding a place for good or taking a discard back, answering
"Offene Fragen" (place facts), creating a list, "Alle zurückholen", and anything not listed
above. The server refuses these with 403 "Auf diesem Gerät nicht möglich."; the app does not
offer them on a device, and shows that same line if one is reached anyway. The one list of
what a device may call is `src/api/routes.ts` (deny by default).

**Revoke:** remove it under Settings › Geräte. It is refused from its very next request. A
device that has not been used for **180 days** stops working by itself, like a phone's
session, and has to be paired again.

Taking a person off `WASGEHT_ALLOWED_EMAILS` ends their sign-ins and their devices at once.
Putting the address back restores their own sign-ins, but a tablet that loaded a page in the
meantime has dropped its sign-in and must be paired again. Check the list for typing mistakes
before a redeploy.

### The selection address for the voice assistant

The assistant shows what it just suggested by steering the tablet's browser to

```
https://<origin>/#/auswahl/o<id>,e<id>,…
```

`o<id>` is a place (the `id` from `/api/outings`), `e<id>` a Termin (the `id` from
`/api/events`), in the order they should appear, **at most 20**. The page needs a session (a
person or a device); a place or Termin that is gone shows as one quiet "Nicht mehr verfügbar"
row, and a link with nothing readable in it shows an empty page with a way to the start page.

## Starting from your own seed archive

The repository and the image carry no data. To start a new server with a database you already
have, export it and let the first start unpack it:

1. On the machine that has the database: `pnpm db:export` writes
   `data/seed/was-geht.seed.db.gz`, the database without its fetch cache, sessions, accounts and
   keys.
2. Copy the archive to `data/seed/` on the new server.
3. Set `WASGEHT_SEED_DIR=/data/seed` for the container (there is a commented line in
   `docker-compose.yml`) and start it.

`src/db/seed.ts` unpacks the archive **only if there is no database yet**, deletes the archive
afterwards (so the directory must be writable), and leaves an existing database alone forever.

**The archive still holds the household's own entries:** visits with their notes, lists and the
roster, unsealed even if the database is sealed. Treat it like a backup, and never publish it. `data/` is git-ignored.

After that first start there are **two databases** if you keep running the pipeline elsewhere. The
workstation's grows as the pipeline runs; the server's collects what people do in the app: visits,
ratings, discards, bookmarks. `pnpm pipeline push` (below) carries places to the server and nothing
back.

**Back up the server's `data/` directory.** It holds the visit history, which is the one thing in
the system that cannot be re-derived. The stored pictures are in it too, under `/data/media`.

## The nightly event refresh

Termine go stale in days. So the container can run the event stages itself, once a night, in its own process:

```
WASGEHT_EVENTS_REFRESH=on          # default off: nothing changes until this is set
WASGEHT_EVENTS_REFRESH_AT=03:30    # local time (Europe/Berlin, or WASGEHT_TZ), default 03:30
```

It runs `harvest:events`, `harvest:venue-events`, `events:family`, `events:geocode`,
`events:hosts` and `events:detail` in that order, about five and a half minutes. It needs no
secret: Nominatim and OSRM are public and rate-limited inside their stages, and `events:detail`
uses the cloud model only if `OLLAMA_CLOUD_KEY` is set. The same run is
`pnpm pipeline events:refresh` by hand.

- **A failed stage does not stop the others.** Each later stage works over the rows already
  stored, so after a failed harvest it still judges, geocodes and illustrates yesterday's. Every
  stage writes its own `pipeline_run` row and the refresh adds one called `events-refresh` with
  the per-stage summary.
- **One run at a time.** A run still going when the next is due is skipped, with a log line.
- **A failure never takes the server down** and is tried again the next night, not in a loop.
  A container started after the slot waits for tomorrow: a restart is not a harvest.
- The log says `events refresh: started` and `events refresh: done in … — <stage> ok (counts);
  <stage> failed: <cause>`. An unreadable `WASGEHT_EVENTS_REFRESH_AT` is logged as an error at
  start and 03:30 is used.

## The nightly backup

The family's own entries — visits, bookmarks, the roster, phones — exist only in the server's
database, and the events can be harvested again but they cannot. So the server copies the
database once a night:

```
WASGEHT_BACKUP_DIR=/backup   # default unset: no backup. Mount a host directory here.
WASGEHT_BACKUP_KEEP=14       # how many nightly copies to keep, default 14
```

The privacy page promises that a deleted account is gone from all copies after 14 more nightly backups at most. With
more than 14 copies that is not true: change the page as well.

- **Same slot as the refresh** (`WASGEHT_EVENTS_REFRESH_AT`, default 03:30), after it when both
  are on, on its own when only the backup is set. A crashed refresh does not cancel it.
- **A consistent copy while the app keeps serving:** SQLite's online backup API, never a file
  copy. Written as `.was-geht-YYYYMMDD-HHMM.db.partial` and renamed to
  `was-geht-YYYYMMDD-HHMM.db` only when complete, so a file with the final name is always whole.
- **Rotation touches only its own files:** names matching `was-geht-YYYYMMDD-HHMM.db` beyond the
  newest `WASGEHT_BACKUP_KEEP` are deleted, and so is a `.was-geht-YYYYMMDD-HHMM.db.partial` a
  dead process left behind; nothing else in the directory is.
- **The directory is not created.** A missing one is a missing mount, and a copy written into
  the container's own layer would vanish with the container. A missing, read-only or full
  directory is logged as `backup: FAILED in <dir> — <cause>` (an error line), counts as a failed
  step for the nightly notice, and never stops the server or the refresh.
- About 80 MB per copy today, so 14 copies need about 1.2 GB.
- **Before an update changes the schema** the server makes one more copy, `was-geht-schema-NNNN.db`,
  where NNNN is the schema version inside it. The newest three are
  kept, apart from the nightly ones, and each goes once it is older than all of those. If it cannot be written, the log says
  `[db] no copy before migrating` and the update goes on.
- **To go back to the previous release, start the previous image on the same database** (from before
  the sealing: unseal first, see "Personal data in the database"). It runs on
  the newer schema, and nothing anybody entered is lost. Putting a copy (`was-geht-schema-NNNN.db`,
  or a nightly one) in place of `was-geht.db` is the last resort, for a database that is itself
  damaged: everything entered since that copy was made is gone. Keep the damaged file.
- By hand: `pnpm pipeline backup:run` (the same copy, with the same settings, into the same
  directory). To restore, stop the container and put a copy in place of `was-geht.db`; what was
  entered after the copy is not in it.

## The daily open-data download

```
WASGEHT_DUMPS=on                 # default off: no dumps written
WASGEHT_DUMP_DIR=/data/dumps     # default dumps/ next to the database; created if missing
```

Last in the same nightly slot (whether or not the refresh and the backup are on), and at start-up
when today's are missing: `places-YYYY-MM-DD.geojson.gz`, `events-YYYY-MM-DD.geojson.gz` and
`manifest.json` (sizes, sha256, feature counts), ODbL-1.0, the newest 7 per kind kept. Links use
`APP_ORIGIN`. By hand: `pnpm pipeline dumps:write [--dir D]`.

The open API (`/api/public/v1`, which serves these files) and the public MCP server (`/mcp`)
answer anybody, above the sign-in gate and whether `WASGEHT_PUBLIC` is on or off: cookies and
bearer tokens are ignored, and the database is opened read-only for them. Their links use
`APP_ORIGIN`, never the request's Host. See `docs/open-data.md`.

## Photo uploads

```
WASGEHT_PHOTO_UPLOADS=on                # off by default: the feature is parked (2026-12-11)
WASGEHT_SUBMISSIONS=/data/submissions   # default submissions/ next to the database; never served
```

Off, every `/api/photos/…` route answers 404 (`reason: "uploads_off"`), `/auth/me` says
`photoUploads: false`, and the app shows no photo button, no "Meine Fotos" and no review page.
Photos approved earlier stay on their cards.

`POST /api/outings/:id/photos` takes a photo (JPEG, PNG or WebP, at most 15 MB) from a person
signed in with Google, or from the household with sign-in off; guests, tablets and tokens are
refused. It waits there, re-encoded without its metadata, until an admin approves it on the
review page (see "Photo review" above); only then does it go into `WASGEHT_MEDIA` as a `community` picture.

## When a night needs attention

After the refresh and the backup the server decides once whether anything needs a person, and
if so sends ONE web push (at most one a night, none when all is fine) to the admins' phones:

- a refresh stage failed, or the refresh crashed;
- the backup failed;
- a town calendar that delivered events now delivered none for the second night in a row
  (said once, on that second night; a town that never delivered does not count).

The text is short German, e.g. `Wohin: 2 Kalender liefern nichts mehr: Schelklingen, Mötzingen`.

```
WASGEHT_ADMIN_EMAILS=you@example.com   # comma-separated; the owner row always counts
```

The admins are the accounts named there; the family's other phones never get it. Without the
VAPID keys, without a subscribed admin phone, or when the push service refuses, the same text
is logged as a warning (`attention (…): Wohin: …`), and a failed push never fails the night.
To get the same notices in a chat, set a webhook. It receives each notice as a JSON POST
`{"message": "<text>"}`, besides the push, and with it a night without a subscribed phone is no
warning:

```
WASGEHT_ATTENTION_WEBHOOK=http://homeassistant.local:8123/api/webhook/<id>   # default unset
```

Home Assistant, for example, forwards it to Telegram with an automation whose trigger is
`webhook` (`local_only: true`) and whose action is `notify.send_message` with
`{{ trigger.json.message }}`. The URL is never logged; a failed POST is a warning with its HTTP
status. The photo-review notice goes there too.

The per-town results behind the "nichts mehr" rule are in the `events-refresh` row's stats
(`towns`: town, events, `ok` / `cached` / `failed` / `refused`) and in the `harvest-events`
row's `byTown`.

## Closing the gap: `pnpm pipeline push`

When the pipeline runs on another machine than the app, the places travel over their own channel:

```bash
pnpm pipeline push --to https://wohin.example.org
```

It reads the workstation's corpus, asks the deployment which rows and which pictures it does not
already have, and sends only those. **It carries content in one direction and nothing back.**
The tables it may touch are an explicit allowlist in `src/sync/tables.ts`; `visit`, `snooze`,
`collection`, `person`, `event_bookmark`, `push_subscription`, a viewer's own answered fields
and a human's own discards are not on it, and a test asserts they never will be.

### Who owns what

**Places come from the workstation, events from the deployment.** Since sync protocol 3 the push
carries the places (`outing` and the tables hanging off it, `poi`, `tag`, `source_ref`,
pipeline exclusions) and the pictures of places and hosts. It does **not** carry `event`,
`pipeline_run` or `municipality_geo` (the deployment's harvest recomputes it from the pushed
outings), and of `image` only the rows with `event_id IS NULL` — for
copying and for removal alike, so a push never deletes a Termin's picture. The deployment refuses
those table names, and refuses a client that does not state the current protocol (4 since tags are re-derived on the server): a workstation on older code is
stopped at the handshake with "Update this laptop's code (git pull) and push again", before
anything is read.

Two things that follow:

- **Do not run `harvest:events` and push to fix events.** The workstation's events stay on
  the workstation. To refresh the deployment's events by hand, run `events:refresh` there.
- **Picture ids come from two ranges.** An event's picture is numbered from 1 000 000 000 up
  (migration 0025), every other picture below that, so the deployment's event pictures never take
  the id a pushed place picture arrives under. An event picture stored before that, under a low
  id, is moved to a free high id when a place picture arrives under its id.
- **Files under `/data/media` are pruned against the workstation's disk, except an event picture's.**
  A file whose stem is the `local_path` of a picture with an `event_id` is never deleted by a push.
- **Event pictures live only on the server, so a clean-up of unverified pictures on the
  workstation does not reach them.** Run `pnpm pipeline photos:purge-unverified` inside the
  server's container as well. It only counts; `--apply` deletes rows and files, after a backup
  (`WASGEHT_BACKUP_DIR` must be set). The nightly refresh can store new unverified event pictures
  afterwards (`events:detail`). They are shown to nobody, but the rows are there until the next
  purge.

Three things about it are worth knowing before running it:

- **It is safe to repeat and safe to kill.** Every step is a set difference computed fresh from
  what both sides currently hold, so a run that dies at 60% is finished by running it again.
  Nothing is remembered between runs on either side. A push against an up-to-date deployment
  sends nothing and takes a few seconds.
- **A retired outing does not vanish, it becomes `status = 'rejected'`.** Visits and lists point
  at outing ids, so deleting one would take an afternoon at the Wasserfall with it. The same
  applies in reverse: a card the family discarded *in the app* stays discarded, and a push
  cannot resurrect it.
- **It needs `WASGEHT_SYNC_TOKEN` set on BOTH machines, to the same long random value.** Unset
  on the deployment, `/api/sync/*` answers 404 and does not exist — the same way
  `WASGEHT_AUTH=off` makes sign-in cease to exist. There is no default. Generate it:
  `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.

Both ends must be at the same schema version. The push checks that first and refuses before
sending anything, because a workstation one migration ahead would otherwise fail halfway through.

### Code first, corpus second

The push and the image are not independent, and the order is not a preference.

Several of the rules that decide what a pushed row is *allowed* to do live in the container:
`src/sync/tables.ts` is what refuses a `published -> candidate` demotion on a card somebody has
visited, snoozed, put on a list or answered a question about. Push a corpus that carries
demotions into a container running an older image and there is no such rule on the far end — the
rows apply as sent, and cards come off the family's deck out from under them. That is not
theoretical: the run that first held back the cards with no summary carried 501 of them.

So the sequence is: build the new image, update the container, pull the same code on the
workstation, and only then `pnpm pipeline push`. Nothing has to be remembered about this, because `SYNC_PROTOCOL` in
`src/sync/wire.ts` is bumped whenever the far end's rules change, and `hello` refuses a mismatch
before a single row is read — and since protocol 3 the deployment checks too, on every request.
A push run too early stops at the handshake and says which side is behind. **When a change alters what the container does with a row it receives, bump that number
in the same commit** — the wire shape staying identical is exactly when it is easy to forget, and
exactly when the refusal is the only thing standing between a demotion and somebody's list.

### The server re-derives place tags after every push

The payoff and theme tags clustering writes (`klettern`, `burg`, …, and with them
`look_at_only`) are recomputed **on the server** at the end of every push — right after the
`outing_tag` table has been pruned — with the same code as `pnpm pipeline tags:repair --apply`.
So the deployment always shows the tags its own rule derives, even when a workstation on older data
pushes older tags; nothing has to be remembered. It is local (no internet, no model), takes
under a second on the real corpus, logs one line (`sync: tags re-derived after push — …`), and a
failure there is logged with its cause and never fails the push. Hand-set tags and tags a named
source stated are never touched. Since this needs the server to act on what it receives, it
came with sync protocol 4: update the container and the workstation together.

The workstation does the same before it sends anything: `push` re-derives the tags there
first (one line, `tags re-derived …`; a failure stops the push before a row is sent), so both
ends hold the same tags and a repeat push sends nothing for `outing` or `outing_tag`. And the
server's nightly event refresh re-derives them once more at its end (logged only when it changed
something), which heals a push that died halfway or a `--only outing` / `--no-prune` push within
a day. Places that become look-at-only stay `published` and leave the family's deck at once,
because the deck hides `look_at_only` at query time; `publish` does not need to run.

**Go-live order for the version that introduced this (sync protocol 4):**

1. Server: update the container.
2. Server: `pnpm pipeline tags:repair` (dry run, read the counts), then
   `pnpm pipeline tags:repair --apply`, then the dry run once more — it must report 0 outings
   changed.
3. Workstation: `git pull`, then just `pnpm pipeline push` as usual. Nothing else is ever run by hand.

If a removal looks wholesale — more than 50 rows and more than a fifth of a table — the
deployment refuses it and names the number. That is the guard against a client pointed at the
wrong database, and `--force-prune` is how you say you meant it.

## Read access for other services

A home voice assistant can answer "Was ist am Wochenende los?"
and "Schlag uns einen Ausflug vor" from this app. It has no browser, so it cannot sign in with
Google. `WASGEHT_READ_TOKEN` is its credential instead.

| Setting | What it does |
|---|---|
| `WASGEHT_READ_TOKEN` | Lets a request carrying `Authorization: Bearer <token>` read `GET /api/events`, `GET /api/outings` and `GET /api/weather`, and nothing else. No default; unset means off. |

- **Only those three GET routes.** Every other method and path — bookmarks, visits, snoozes,
  lists, push subscriptions, `/media/`, the corpus push — answers 401 to it exactly as to a
  stranger. A wrong or missing token gets the same 401 as before, with no hint that a read
  token is configured.
- **It works from anywhere the app's hostname is reachable.** Treat it like a password and send it
  over https. Anyone who sees it can read the household's places and Termine.
- **Bounded:** `?force=1` on `/api/weather` is ignored for it (it gets the cached reading); on
  `/api/events` `limit` is held to 1–200 and `days` to 1–60; on `/api/outings` `limit` is held
  to 1–50, also when it is not given.
- **It reads as the household**, the same identity the app has with sign-in off, so places the
  household snoozed or discarded stay hidden from it.
- **Same rules as `WASGEHT_SYNC_TOKEN`:** at least 32 characters, compared in constant time,
  never logged. Too short, or equal to the sync token, and it stays off with a line in the
  startup log saying why; the container still starts. Generate it, never invent it:
  `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.

`/api/events` takes an exact range for "this weekend": `from` and `to`, both `YYYY-MM-DD` in
the household's time zone, both inclusive, at most 60 days apart. An event counts when any part
of it falls inside the range, so a run of days that began earlier is included. Without them the
old `days` window (default 14) applies. A missing half, a date that does not exist, or `to`
before `from` answers 400 with a sentence saying which. With a range the answer is ordered by
the day each event is on inside it (a run that began earlier counts as on `from`), single-day
Termine before runs on the same day, then by start time, and `limit` defaults to 20 instead of
6. A `limit`, `days` or `maxDrive` that is not a number answers 400 for every caller.

```bash
curl -H "Authorization: Bearer $WASGEHT_READ_TOKEN" \
  "https://wohin.example.org/api/events?from=2026-11-28&to=2026-11-29&limit=20"
```

Both `/api/events` and `/api/outings` take `town` for "in Tübingen": the municipality, matched
as whole words with umlauts folded the way place names are normalised everywhere else, so
`Tübingen` and `tuebingen` are the same town and `Eningen` finds `Eningen unter Achalm`. On
events, the venue text counts only for a row with no municipality. It combines with every other
parameter (`payoff`, `q`, `from`/`to`, `days`, `maxDrive`, `unvisited`, `limit`, `offset`). A
town nothing matches answers an empty list. An empty `town` is no filter; one longer than 60
characters, or with no letter or digit in it, answers 400 with a sentence saying which.

`q` on `/api/outings` is a semantic search when the local model is reachable. When it is not
(a server without Ollama) it is a text search in which every meaningful word has to match; filler
like `wo`, `die` or `Kinder` is dropped. A word matches in the name or municipality, in a tag or
the summary, or as an everyday word for something the data calls differently: `Schwimmbad` finds
the Freibad and the Hallenbad, and `Regen` finds what is recorded as indoors. A place ranks by its
weakest word, then by drive time. The list of everyday words is `src/core/search-words.ts`. The
answer's `search` says how the weakest place matched: `name`, `text` or `synonym`, or `semantic`
when the model ran. With `synonym`, `read_as` lists what the words were read as, for example
`[{"word": "regen", "as": "als drinnen erfasst"}]`.

```bash
curl -H "Authorization: Bearer $WASGEHT_READ_TOKEN" \
  "https://wohin.example.org/api/outings?town=Reutlingen&payoff=tiere"
```

## Household writes for the voice assistant

"Wir waren heute auf der Achalm", "das ist einer unserer Favoriten", "schlag das gerade nicht
vor": the assistant tells the app, and the app stores it in the household, where every member
sees it. The assistant keeps no copy.

### The household key (sign-in on)

With sign-in on, the assistant uses a **household key**, not an env variable:

1. A member of the household opens **Einstellungen › Haushalt › Sprachassistent**, gives the key
   a name (e.g. "Küche") and creates it. The key is shown **once**; copy it then. Only its hash
   is stored, so a lost key is revoked there and a new one created.
2. In the assistant's configuration, put the key where `WASGEHT_ASSIST_TOKEN` went before: the
   bearer token of every call to this app (`Authorization: Bearer <key>`), for reads and writes.
3. Check: "Wir waren heute auf der Achalm" now shows the visit in the app for every member.

What the key does:

- **Acts as the member who created it, in their household.** A visit, favourite or snooze is
  recorded with that member as its author and `via = 'assist'`; everybody in the household sees
  it, nobody outside it does. If that member leaves the household, their keys stop working.
- **Exactly the env token's routes:** the three read GETs and the five writes below. It gets 401
  on everything else, `/api/household…` and `/api/devices…` included. Revoked or unknown: 401.
- **At most 30 writes an hour per key**, each key counted on its own.
- **A spoken visit is the household's:** one per place and day whichever member's key says it.
  A rating said again, or "das war doch nicht", corrects or removes it with any key of the
  household; who recorded it stays.

### The env token

| Setting | What it does |
|---|---|
| `WASGEHT_ASSIST_TOKEN` | Everything `WASGEHT_READ_TOKEN` opens, plus the five `POST /api/assist/…` writes below, as the household account. No default; unset means off. |

- **With sign-in on it only reads.** Its writes answer 403 "Sprachassistent: bitte in den
  Einstellungen einen Haushalts-Schlüssel erstellen.", and the startup log says
  `assist token: read routes only — sign-in is on, …`. Reads keep working, so nothing breaks
  before the assistant is switched to a household key; after the switch, remove the variable.
- **With sign-in off** it writes as before, as the household account.
- **Same rules as the read token:** at least 32 characters, compared in constant time, never
  logged, and off (with a line in the startup log) when too short or equal to the read or sync
  token. Generate it the same way.
- **Only these writes.** Every other write in the app — discards, lists, the roster, push,
  facts, the corpus push — answers 401 to it, as do the session-only GETs. The read and sync
  tokens, a wrong token and no token get 401 on the assist routes; a signed-in browser gets 404.
  With sign-in off the assist routes still need this token (404 without it), and only this
  token writes there: any other bearer, a household key included, answers 401.
- **At most 30 writes an hour**, counted in memory apart from any household key; the 31st
  answers 429 with `Retry-After`.
- **Same version on both ends:** after an update the workstation must `git pull` before its next
  push. Migration 0026 changes the schema, and a workstation on the old one is refused with "schema mismatch"; nothing
  is lost, the push simply waits.
- **Marked:** everything the assistant writes, by key or token, carries `via = 'assist'`
  (migrations 0026, 0027); a visit also carries `client_ref = 'assist:<outing>:<day>'`.

Every write takes a JSON body with `outingId` (the `id` from `/api/outings`). Errors are
`{ "error": "<sentence>" }`: 400 for a bad body, 403 for the env token with sign-in on, 404 for
an unknown place, 429 over the limit.

| Route | Body | Success |
|---|---|---|
| `POST /api/assist/visit` | `outingId`; optional `visitedOn` (`YYYY-MM-DD`, household time, default today, not in the future, at most 60 days back); optional `rating` (1–5 or `null`) | 201 new, 200 when that place and day already has the assistant's visit (one visit per place and day; a `rating` given again replaces it). `{ outingId, visitedOn, rating, duplicate }` |
| `POST /api/assist/visit/undo` | `outingId`; optional `visitedOn` (default today) | 200 `{ outingId, visitedOn, removed: true }`; 404 when the assistant recorded no visit there that day. A visit logged on a phone is never removed. |
| `POST /api/assist/favourite` | `outingId`, `favourite: true \| false` | 200 `{ outingId, favourite }`. The star in the app: the household's "Favoriten" list, created on the first star. |
| `POST /api/assist/snooze` | `outingId`; optional `days` (a whole number 1–365; the tablet's "Nicht heute" sends 1) | 200 `{ outingId, snoozed: true, until }`, for `days` from now, else the app's 60 days; 400 when `days` is not a whole number from 1 to 365 |
| `POST /api/assist/unsnooze` | `outingId` | 200 `{ outingId, snoozed: false }` |

Reading with a household key or this token, `/api/outings` items carry four more fields: `visited` (true/false),
`favourite` (true/false), `snoozed` (true/false) and the existing `last_visit` (a date or null).
The read token does not get the three new ones. For this token and a signed-in session (not
the read token, which ignores them) `/api/outings` also takes `favourites=1` (only favourites), `visited=1` (only places visited) and `order=longest_ago`
(visited places, the one last visited longest ago first), combinable with `town`, `payoff`, `q`,
`maxDrive` and `unvisited`. Snoozed places stay hidden unless `snoozed=1`.

### `order=worth_it` — "Lohnt sich heute"

For a ranked list on a paired tablet. The same callers as `order=longest_ago` (a household key, the
env assist token, a session; the read token ignores it and gets the drive-time order), and it
combines with the same filters, which still decide which places qualify. It ranks them for
today from what the app already holds, in `src/core/worth-it.ts`:

- **Endorsement** (0–10), the main defence against a dud.
- **Novelty:** never visited counts most; a visited place gains back up to a ceiling as its last
  visit recedes, full after a year.
- **Favourite:** on the household's Favoriten list.
- **Drive time:** every minute costs a little; the nearer of two equal places wins.
- **Weather fit**, from the weather cache and `outing_facts.indoor`: a place recorded as open
  air (`indoor = 0`, or `weather_dependent = 1` should anything ever set it) drops when it is
  wet now, rain starts within three hours, or sunset is within two; a place recorded as under a
  roof rises then. On a day the cache positively calls dry with daylight left, open air rises a
  little. `indoor` NULL is most of the corpus and moves nothing either way (ADR 0002): an
  unknown roof is neither the rainy-day answer nor the thing to avoid.

Snoozed places stay out, also with `snoozed=1`: a snooze means "not today", which is exactly
what this list answers. Ties go to the shorter drive, then the lower id, so the order is stable.

Each item carries one more field, `reason`: the German tag the tablet shows as-is, naming the
factor that lifted the place most — `"drinnen warm"` (under a roof on a wet or dark day),
`"Favorit"`, `"Neu für euch"` (never visited), `"draußen"` (open air on a dry, light day) — or
`null` when none of the four lifted it today (a visited, unstarred place on a day whose weather
moved nothing for it, e.g. a known roof on a dry day or any place with no recorded roof). With
`q` the search decides which places qualify, as with `longest_ago`; its relevance order is not
kept. A stale weather reading counts for its daylight only, and when the weather cannot be read
within 1.5 s the list is ranked without it rather than waiting.
The weights are named constants with a comment each at the top of `worth-it.ts`; changing one is
a code change, not a setting. The read token's answers stay byte-identical; nothing is stored.

```bash
curl -X POST -H "Authorization: Bearer $HOUSEHOLD_KEY" -H "content-type: application/json" \
  -d '{"outingId": 123, "rating": 5}' https://wohin.example.org/api/assist/visit
```

## Personal data in the database

With `WASGEHT_DATA_KEY` set, what people wrote about themselves is stored encrypted ("sealed").
Without it everything works the same and is stored as plain text.

| Sealed | Open |
|---|---|
| account name, e-mail address, Google id, picture address | which place, which day, how many stars |
| household name, family members (name, birth year, likes, note) | bookmarks, places put off or discarded, answers to questions about a place |
| notes on visits, on places put off and on discarded places, children's ages | what was looked at recently, weather, all times |
| list names, device names, assistant key names, browser names | the name given with an uploaded photo (it is published with the photo) |
| push addresses and their keys | everything about the places themselves, with the pipeline's own notes |

The open part hangs on internal numbers (household 3, person 7), not on a name.

**It protects** against somebody who gets hold of the database file or of a backup. **It does not
protect** against somebody who is on the running server: the app has the key there, so they do too.

### Switching it on

1. Make a key: `openssl rand -base64 32`.
2. **Put a copy into a password manager. If the key is lost, the sealed values are lost for good**,
   in the database and in every backup. Nobody can bring them back.
3. Set `WASGEHT_DATA_KEY` in the server's settings and restart. The first start seals what is there
   and rebuilds the file so that no old text stays in it; the log says
   `[db] sealed … personal values`, with counts per table.
4. Make a fresh backup (`docker compose exec was-geht node src/pipeline/cli.ts backup:run`), check that
   the app works, and then delete the older copies in the backup directory by hand. They hold
   everything unsealed, and once they are gone there is no way back to before the sealing except
   `unseal` below.

- **Do not keep the key beside the backups.** A backup of the whole project directory has `.env`
  and `data/` in it: then the thief has both.
- **Backups made before that still hold everything unsealed**, also the copy made before the update
  (`was-geht-schema-NNNN.db`), until they rotate out after `WASGEHT_BACKUP_KEEP` nights. Copies you
  took elsewhere are yours to delete.
- **Every program that opens the database needs the same key**, the pipeline on the host too.
  `pnpm` commands read it from `.env`. A missing or wrong key is an error at the start and changes
  nothing. A restored backup needs the key it was made with.
- The database, its backups and the seed archive are readable only by the account that runs the app
  (mode 0600). In the container that is root, so a database the container made cannot be read by your own
  account on the host.
- A seed archive (`pnpm db:export`) is **not** sealed: the new server has a key of its own.

### The key by hand: `data-key`

`status` can run at any time. The other two change nothing without `--apply`, and **with `--apply`
the server must be stopped**, because it would go on writing with the old key. They refuse when
they see the database open in another process, but they cannot see into another container. A server
that was left running notices within seconds and stops, but what it wrote in between is lost:

```bash
docker compose exec was-geht node src/db/data-key.ts status
docker compose stop was-geht
docker compose run --rm was-geht node src/db/data-key.ts unseal --apply
```

- **`unseal`** writes everything back as plain text. Do this **before going back to an older image**
  (one that does not know the sealing would show the sealed text and give everybody a new account)
  or to give up the key. Then take `WASGEHT_DATA_KEY` out, or the next start seals it all again.
- **`rotate`** changes the key: set the new one as `WASGEHT_DATA_KEY_NEW` beside the old one, run it,
  then move the new one to `WASGEHT_DATA_KEY`. Older backups keep the old key, so keep that too
  until they are gone.

On a workstation: `pnpm db:data-key status`.

**A page fails and the log says a personal value cannot be read?** One damaged value stops the whole
answer it belongs to. `data-key unseal` without `--apply` goes through all of them and names the table
and row. Correct or empty that value, or restore the last good backup.

## Deleting an account

When somebody writes and asks for it. Make sure the request comes from the account's own address,
then run it inside the container (`docker compose exec was-geht sh`, working directory `/app`):

1. **Dry run** (changes nothing; prints what would go and what would stay, as counts):
   ```
   node src/db/account-delete.ts person@example.com
   ```
2. **Do it** with the same address plus `--apply`. There is no undo except restoring a backup.

What happens:

- **Alone in the household:** everything goes, also photos nobody has reviewed yet, and what
  somebody recorded there before they left. The dry run counts that on a line of its own; ask that
  person first if they still use the app.
- **In a shared household:** visits, lists, the roster, snoozes, bookmarks, answers and discards
  stay with the others, and are shown as recorded by the household's owner from then on. If the
  deleted person was the owner, whoever has been in the household longest takes over. The same
  holds for a household the person has left. If they are in the roster themselves, the others
  remove that entry in the settings.
- **Always gone:** the account with name and address, its sign-ins, paired devices, phones for
  notifications, "Zuletzt angesehen", and the assistant keys it made (the others make a new one).
- **Photos already approved stay,** under the name they were published with.
- **Backups still hold the account** until the nightly rotation has replaced them, after
  `WASGEHT_BACKUP_KEEP` nights. After restoring an older one, run the command again.

It refuses (exit 2) an unknown address, the built-in household account, and an address that two
accounts share; then it names their ids, and `--id <n>` in place of the address picks one. On a
workstation: `pnpm db:account-delete <email>`.

## Haushalt erstmals zusammenlegen

For a deployment that already had accounts before households existed: two existing accounts become
one household, and what the sentinel account recorded by voice moves to the owner. Run it inside
the container (`docker compose exec was-geht sh`, working directory `/app`). Users are given by id,
never by e-mail, and the output shows ids, roles and counts only.

1. **Backup first:** `pnpm pipeline backup:run` (see "The nightly backup"), and check the new
   `was-geht-YYYYMMDD-HHMM.db` is in the backup directory.
2. **Dry run** (changes nothing; prints, per shared table, the owner's and the member's counts
   and what the owner's household would hold afterwards, plus what would be adopted):
   ```
   node src/db/household-activate.ts --owner-id <owner> --member-id <member> --adopt-from-id 1
   ```
3. **Apply** with the same arguments plus `--apply`. One transaction, the same merge as joining
   with an invite code; the owner stays owner. Refused (exit 2, nothing changed) when an id is
   unknown or either account already shares a household. Running it again prints
   "already in one household" and changes nothing.
4. **Assistant key** for the member the assistant should act as. Only the key goes to stdout, so
   it lands in the file without being shown:
   ```
   node src/db/household-activate.ts --assist-key-for-id <member> --name "Sprachassistent" --apply > /tmp/assist-key
   ```
   Put it into the assistant's configuration (see "The household key"), then delete the file.
   A second key with the same name is refused; `--replace` revokes the old one and makes a new
   one. Without `--apply` it only says what it would do.

Exit codes: 0 done or nothing to do, 2 refused, 1 error.

## Map tiles

The map's background comes from our own disk, not from `tile.openstreetmap.org`: that server's
usage policy forbids an app like this one, and `docs/design-brief.md` had already chosen MapLibre
with self-hosted tiles. The tiles are one file, `data/tiles/region.pmtiles`, cut out of a
[Protomaps](https://docs.protomaps.com/) planet build and served by the app at
`/tiles/region.pmtiles` with HTTP range requests (`src/api/tiles.ts`). With sign-in on it needs a session or a paired device;
in public mode guests get it too.

The map contacts nobody but this server. It is drawn with [MapLibre GL](https://maplibre.org/)
in the Protomaps "light" style with German labels, and the three libraries (`maplibre-gl`,
`pmtiles`, `@protomaps/basemaps`, all BSD-3-Clause) are served from `node_modules` at
`/vendor/…` (`src/api/vendor.ts`), so `pnpm install` is the only step and the image carries
them. The label fonts and the icon sheet come from the volume too (see "Labels" below).

Without the file the map still opens: the places sit on a plain background with a
"Karte nicht verfügbar" note, and the mini card works as usual.

`@protomaps/basemaps` 5.x draws the Protomaps **v4** tile schema, which is what the daily builds
at `build.protomaps.com` carry. When Protomaps moves its builds to a new schema, the package and
the tiles have to move together.

### In the container: automatic

The image sets `WASGEHT_MAP_DOWNLOAD=on` and carries `pmtiles` (pinned, checksum-checked) and both
scripts. At start the server looks in `/data/tiles/`: missing fonts or icons are fetched with
`scripts/map-assets.sh`, and the tiles are cut with `scripts/tiles.sh` when the file is missing or
older than 30 days. It checks again daily, so the monthly refresh needs nobody. The app keeps
serving while a run is under way (about a minute and ~290 MB on a fresh volume, measured
2026-12-11), and a failed run leaves the old files in place and is tried the next day. Lines from
it start with `map:` in the container log. Set `WASGEHT_MAP_DOWNLOAD=off` to manage the files by
hand as below. The area covers every published place plus 10 km, read from the database at each
cut, so new places outside it are covered from the next monthly refresh.

### Making the file by hand

1. Install the `pmtiles` command once: download the archive for the machine from the official
   release page, <https://github.com/protomaps/go-pmtiles/releases>, unpack it and put
   `pmtiles` on `PATH` (for example `~/.local/bin`). The script does not download it for you.
2. Run, from the repository:

   ```bash
   scripts/tiles.sh
   ```

   By default the box is every published place in `data/was-geht.db` (or `WASGEHT_DB`) plus about
   10 km on each side, the source is the newest daily build at `build.protomaps.com` (it tries
   today and steps back up to a week, which is how long Protomaps keeps them), and the tiles go to
   zoom 15. `pmtiles extract` fetches only the parts of the planet inside the box, so expect a
   few hundred MB, not the planet. Overrides:

   ```bash
   scripts/tiles.sh --bbox=8.44,47.98,10.01,49.13   # min_lon,min_lat,max_lon,max_lat
   scripts/tiles.sh --source=https://build.protomaps.com/20261201.pmtiles
   scripts/tiles.sh --maxzoom=14
   ```

   The file is written under a temporary name and moved into place at the end, so the running app
   never serves half a file and a failed run leaves last month's standing. `data/tiles/` is
   git-ignored.

### Labels: fonts and icons

MapLibre draws text from pre-rendered glyph files, not from a web font, and Protomaps publishes
the ones its style needs (three Noto Sans faces, SIL Open Font License; one icon sheet, derived
from the MIT-licensed tangrams/icons) only as a download. Fetch them once, from the repository:

```bash
scripts/map-assets.sh
```

They go to `data/tiles/fonts/` and `data/tiles/sprites/` (or under `WASGEHT_TILES_DIR`), a few
MB, and the app serves them at `/tiles/fonts/…` and `/tiles/sprites/…`. `--ref=<commit>` pins a
commit of `protomaps/basemaps-assets`. Until they are there, the map draws without place names
and road labels; nothing else changes. Copy them to the server the same way as the tiles file.

### Getting it to the server by hand

The app looks for the file in `tiles/` next to its database: `data/tiles/region.pmtiles` on the
host, `/data/tiles/region.pmtiles` inside the container. `WASGEHT_TILES_DIR` overrides the
directory, for the script and the server alike. No rebuild and no restart: the next request reads
the new file.

`pnpm pipeline push` does **not** carry it. Either run `scripts/tiles.sh` on the server with an
explicit `--bbox` (the default box is read from the database with `node`, which the host may not
have; it also needs `curl`) and `WASGEHT_TILES_DIR` set to that `data/tiles`, or make it on the
workstation and copy `data/tiles/region.pmtiles` across.

### Refreshing

Monthly is plenty: paths and car parks change slowly. Run the script again, and copy the file
across if it was made on the workstation. Run it again sooner when the corpus gains places outside
the current box.

### Attribution

The data is OpenStreetMap under the ODbL, and the map must say so wherever it is shown. It does,
always expanded in the corner of the map:

> © OpenStreetMap-Mitwirkende (ODbL) · Protomaps

## Checklist for a public https deployment

1. **Point a hostname at the server**, and let your proxy get a certificate for it.
2. **Create a Google OAuth client** (type "Web application") in the Google Cloud console, with the
   redirect URI `https://<your hostname>/auth/google/callback`.
3. **Write the server's `.env`**: `APP_ORIGIN`, `WASGEHT_AUTH=google`, the Google client id and
   secret, and either `WASGEHT_ALLOWED_EMAILS` (only these people) or `WASGEHT_PUBLIC=on` (guests
   may read, anybody may sign up). Add the VAPID pair for notifications, `WASGEHT_ADMIN_EMAILS` for
   the admins, and `WASGEHT_SYNC_TOKEN` if a workstation pushes places there (the same value goes
   into the workstation's `.env`). `.env` is git-ignored. `.env.example` lists the settings.
4. **Set the consent screen.** While it is in "Testing", Google admits only the test users listed
   there. For open sign-up it has to be published.
5. **Fill in the operator details** (`WASGEHT_OPERATOR_*`) and check that `/impressum` and
   `/datenschutz` are true for your deployment. You are the one responsible for your copy; the pages
   name IT Consulting Willmer only as the original developer.
6. **Set `WASGEHT_DATA_KEY`**, so personal data is stored encrypted, and keep a copy of the key in a
   password manager ("Personal data in the database").
7. **Switch on the backup** (`WASGEHT_BACKUP_DIR`), and the event refresh if you want Termine.
8. **Check the picture rights:** `pnpm pipeline photos:purge-unverified` counts pictures without a
   known licence. The app shows them to nobody, and `--apply` deletes them.

## Verifying it

```bash
docker compose up -d --build
docker compose logs was-geht | head -20
```

Then, from a phone:

- `https://<your hostname>` loads and the padlock is closed.
- `/api/push/config`, opened in the signed-in browser, reports `"secureOrigin":true` and your https
  address as `origin`. If it reports `false`, the proxy is not sending `X-Forwarded-Proto` and
  nothing about notifications will work.
- Signing in returns to the app rather than to `/login?fehler=…`. `fehler=fehler` after a round
  trip through Google is almost always `APP_ORIGIN` disagreeing with the registered redirect
  URI; the real reason is in `docker compose logs was-geht` as `[auth] sign-in failed: …`,
  deliberately not in the URL.
- If sign-in loops with nothing in the log, the proxy is serving the page without TLS: the browser
  throws the `Secure` cookie away.
- `docker compose stop was-geht` takes a second or two, and the log ends with `SIGTERM: stopping` and
  `stopped`. The server finishes the requests and messages under way, takes no new ones and closes the database;
  after five seconds it ends anyway. A stage of the nightly refresh that was running is cut short.
- `curl -sI https://<your hostname>/ | grep -i cache-control` says `no-cache`. The page is the one
  file a browser must ask for every time: it names every other file by the hash of its content
  (`/js/app.js?v=…`), so a fresh page is the whole new version and an old one is never mixed with
  it. A proxy that rewrites the header (Cloudflare's "Browser Cache TTL") should be set to respect
  the origin's: the hashed files are safe either way, `/sw.js` and the fonts are asked for by their
  bare names.
