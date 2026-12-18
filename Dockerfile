# syntax=docker/dockerfile:1
#
# Scoreline self-hosted production image: one Node process, one port, one
# origin - the static client build plus the same-origin API endpoints and
# the rung-3 media worker routes (server/selfhost.ts). The whole point of
# running it on the home server is EGRESS: every upstream fetch (player
# page, probe, playlist, segment) must leave through the home connection,
# the only egress the source's media CDN accepts. Never put an external
# proxy or CDN in front of those fetches.

FROM node:24-slim AS build
WORKDIR /app

# Build-time env: the Convex deployment URL is baked into the client bundle
# (src/auth/convex.ts throws at runtime when absent), so the build fails fast
# without it. It is a public URL (shipped to browsers either way), but each
# deployment's choice of Convex (prod vs dev) is a setting, not a constant.
ARG VITE_CONVEX_URL=""

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY src ./src
COPY server ./server
COPY shared ./shared
COPY public ./public
COPY api ./api
COPY convex ./convex

RUN test -n "$VITE_CONVEX_URL" || (echo "VITE_CONVEX_URL build arg is required (the Convex deployment for accounts/alerts, e.g. https://<deployment>.convex.cloud)" && exit 1)
ENV VITE_CONVEX_URL=$VITE_CONVEX_URL
# npm run build = repo typecheck gate + vite build; build:server emits the
# adapter and its endpoints to server-dist/ (server-dist/server/ plus the
# shared/ modules it imports in server-dist/shared/).
RUN npm run build && npm run build:server

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# No dependencies at runtime: the server uses only Node builtins and Web
# APIs. package.json is copied solely for "type": "module".
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/server-dist ./server-dist

# The clip recorder (server/recorder.ts) remuxes buffered MPEG-TS segments
# into .mp4 with ffmpeg stream copy (no re-encode) and reads the result's
# quality with ffprobe - runtime stage only, the build never needs it. The
# Clip library is a bind-mounted host folder (docker-compose.yml) at /clips;
# the rolling buffers live in the container's own /tmp.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /clips \
  && chown node:node /clips
ENV SCORELINE_CLIP_LIBRARY=/clips

USER node
EXPOSE 5188

# The config endpoint is the cheapest full-stack probe (no upstream fetch).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5188) + '/api/config').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "server-dist/server/selfhost.js"]
