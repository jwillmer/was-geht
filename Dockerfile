# Node 24 runs TypeScript directly and ships node:sqlite, so there is no build stage and no
# bundler. There is one native module now - sharp, which photos:store uses to render the
# picture copies - and it is a prebuilt binary per platform, not a compile: pnpm resolves
# @img/sharp-linuxmusl-x64 here and @img/sharp-win32-x64 on the laptop, from the same lockfile.
# The server itself never imports it; only the pipeline does.
FROM node:24-alpine

ENV NODE_ENV=production \
    WASGEHT_DB=/data/was-geht.db \
    WASGEHT_SEED_DIR=/app/seed \
    WASGEHT_MAP_DOWNLOAD=on \
    PORT=8735 \
    HOST=0.0.0.0

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml* ./
# pnpm refuses packages published within its minimum release age. That check protects a
# developer choosing new dependencies; here the lockfile is already pinned and reviewed, and
# the only effect is that the image cannot be built at all.
RUN pnpm config set minimumReleaseAge 0  && pnpm install --prod --frozen-lockfile

# The map files are fetched at run time into the volume (src/api/map-files.ts), by the same two
# scripts an operator would run by hand. They need bash, curl, GNU tar (--wildcards) and GNU
# date and realpath (-d, -m); busybox has neither. pmtiles is a static Go binary, pinned with the
# checksum from its release page so a changed download fails the build.
ARG PMTILES_VERSION=1.31.2
ARG TARGETARCH=amd64
RUN apk add --no-cache bash curl tar coreutils \
 && case "$TARGETARCH" in \
      amd64) arch=x86_64; sum=3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f ;; \
      arm64) arch=arm64;  sum=f8bd47e7ea866863489cad588fbaf2f31f42e5821f7a03f009b3769f05801cb1 ;; \
      *) echo "no pmtiles for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/pmtiles.tgz "https://github.com/protomaps/go-pmtiles/releases/download/v${PMTILES_VERSION}/go-pmtiles_${PMTILES_VERSION}_Linux_${arch}.tar.gz" \
 && echo "$sum  /tmp/pmtiles.tgz" | sha256sum -c - \
 && tar -xzf /tmp/pmtiles.tgz -C /usr/local/bin pmtiles \
 && rm /tmp/pmtiles.tgz \
 && pmtiles version

COPY src ./src
COPY public ./public
COPY scripts/tiles.sh scripts/map-assets.sh ./scripts/

# The pictures are NOT in the image. They used to be, and `server.ts` has always said they must
# not be — "a media directory anywhere else would be inside the image and would vanish on the
# next --build" — so the Dockerfile and the code contradicted each other about the same
# directory. Three things settled it the same way:
#
#   - 498 MB across 5 494 files, growing. Watchtower re-pulls the whole image on every update,
#     and almost none of that half-gigabyte ever changes.
#   - The renditions are 498 MB against a 100 MB ceiling for the repository, so they are not in
#     git. A CI runner clones and has no `data/media`, and `COPY data/media` fails the build
#     outright — which is what made a GitHub Actions image impossible.
#   - `photos:store` runs on the HOST and writes into `data/media`. While the image carried its
#     own copy, everything the pipeline rendered stayed invisible to the container until the
#     next rebuild.
#
# There is no WASGEHT_MEDIA here on purpose. `server.ts` derives the media directory from the
# database path — `dirname(/data/was-geht.db) + /media` — so it lands at `/data/media`, inside
# the volume that is already mounted, and the two can no longer drift apart.

# No database in the image. A fresh container starts empty, unless an archive made with
# `db:export` is mounted at /app/seed: src/db/seed.ts then unpacks it into an empty volume.

# The database lives in a volume, not the image: it holds years of visit history and must
# survive every redeploy.
VOLUME ["/data"]

EXPOSE 8735

# /healthz, NOT /api/meta. Once WASGEHT_AUTH=google is on, every /api/ route answers 401 to a
# request carrying no session — and Docker's healthcheck has no cookie. A correctly gated,
# perfectly healthy container therefore reported itself unhealthy on every single probe, which
# is what Unraid and watchtower both act on. /healthz is public by design and says nothing
# about the corpus.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8735/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Seed first, then serve — one process each, in order, so a failed restore stops the boot
# instead of quietly serving an empty app.
CMD ["sh", "-c", "node --disable-warning=ExperimentalWarning src/db/seed.ts && exec node --disable-warning=ExperimentalWarning src/api/server.ts"]
