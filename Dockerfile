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

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html scene3d.html ./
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

# One runtime dependency: the clip renderer (server/clip-render.ts) rasterises
# the drawing overlay with @resvg/resvg-js, a native module that ships as
# prebuilt per-platform packages (linux x64/arm64 glibc for node:24-slim) -
# no compiler or system library needed. `npm ci --omit=dev` installs it from
# the lockfile next to the other production dependencies (client-only ones
# like react ride along unused; the lock stays the single source of truth).
COPY --from=build /app/package.json /app/package-lock.json ./
# onnxruntime-node (tracking) ships its prebuilt binaries for every platform
# in the one package; this image only ever loads linux's, so the darwin and
# win32 ones (~220 MB) go. The lockfile and the Mac dev install are untouched.
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force \
  && rm -rf node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32
COPY --from=build /app/dist ./dist
COPY --from=build /app/server-dist ./server-dist
# The director agent reads its committed prompt and copies the two format
# docs into each workspace (server/clip-direct.ts, paths under <repo>/docs).
COPY docs/clip-3d-director.md docs/clip-scene3d-format.md docs/clip-tracking-format.md ./docs/

# The clip recorder (server/recorder.ts) remuxes buffered MPEG-TS segments
# into .mp4 with ffmpeg stream copy (no re-encode) and reads the result's
# quality with ffprobe; the clip renderer decodes, re-encodes (libx264, aac -
# both in Debian's ffmpeg) and writes <id>.edited.mp4 next to the clip -
# runtime stage only, the build never needs it. The director agent
# ("Ask the agent", server/clip-direct.ts) does all its work with curl
# against this server, so curl ships too. The
# Clip library is a bind-mounted host folder (docker-compose.yml) at /clips;
# the rolling buffers live in the container's own /tmp.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /clips /models \
  && chown node:node /clips /models
ENV SCORELINE_CLIP_LIBRARY=/clips

# Tracking (server/clip-track.ts) downloads its ONNX models on first use
# into SCORELINE_MODELS_DIR, pinned by SHA-256 (server/tracking/models.ts).
# /models is a bind-mounted host folder (docker-compose.yml) so the ~100 MB
# download happens once, not on every redeploy.
ENV SCORELINE_MODELS_DIR=/models

# The 3D frames of an edited video (server/scene3d-frames.ts) are drawn by
# headless Chromium through SwiftShader. playwright-core installs the
# headless shell build that matches its own version (from the lockfile), plus
# the system libraries it needs (--with-deps, apt - so as root, before USER),
# into a fixed folder findChromium() reads via PLAYWRIGHT_BROWSERS_PATH.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx --no-install playwright-core install --with-deps chromium-headless-shell \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a+rX /ms-playwright

# "Ask the agent" (server/clip-direct.ts) runs Claude Code headless. Pinned
# so a redeploy never changes the agent under the prompt; the auto-updater is
# off (the image is the update channel). It signs in with the long-lived
# CLAUDE_CODE_OAUTH_TOKEN from the service environment (`claude setup-token`)
# - never baked into the image. Its config and the director's workspaces go
# to the node user's home and /tmp, both writable by node.
ARG CLAUDE_CODE_VERSION=2.1.353
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
  && npm cache clean --force
ENV DISABLE_AUTOUPDATER=1

USER node
EXPOSE 5188

# The config endpoint is the cheapest full-stack probe (no upstream fetch).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5188) + '/api/config').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "server-dist/server/selfhost.js"]
