# Records demo/guide.tape. The build folder is the whole project, so the video always shows the current code.
FROM oven/bun:1.5.0 AS bun
FROM ghcr.io/charmbracelet/vhs:v2.0.1
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update -qq && apt-get install -qq --no-install-recommends git > /dev/null
WORKDIR /tracks
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --silent
COPY src src
RUN printf '#!/bin/sh\nexec bun --no-env-file /tracks/src/cli.ts "$@"\n' > /usr/local/bin/tracks && chmod +x /usr/local/bin/tracks
COPY demo/app /shop
COPY demo/guide.tape /
WORKDIR /shop
