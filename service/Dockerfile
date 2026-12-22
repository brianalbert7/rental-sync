# The service's image: the API, the worker and the migration command, from one
# build. Built from the repository root, because the service uses the library
# from the folder above it:
#
#   docker build -f service/Dockerfile -t rental-sync-service .
#
# Stages: build (everything, with dev tools), runtime (what runs in
# production), lab (runtime plus the made-up booking site and demo tools).

# Pinned to a digest, as the CI's actions are pinned to commits: a tag can be
# moved to a different image, a digest cannot.
ARG NODE_IMAGE=node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# Lock files first, so a change to the code does not install again.
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
# --ignore-scripts: no dependency runs code while it installs.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

WORKDIR /app/service
COPY service/package.json service/package-lock.json service/tsconfig.json service/tsconfig.build.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY service/src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE} AS runtime
# npm and corepack are not needed to run, so they are not there to misuse.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read-only to the process: it cannot change its own code.
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/service/package.json ./service/
COPY --from=build /app/service/dist ./service/dist
COPY --from=build /app/service/node_modules ./service/node_modules
COPY service/migrations ./service/migrations
# The lab's tools stay out of the production image.
RUN rm -rf service/dist/lab
WORKDIR /app/service
USER node
EXPOSE 3000 9464
# Ready, not just alive: Compose waits for this before starting what needs the
# API. The worker and the lab override it.
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=6 \
  CMD wget -q -O /dev/null http://127.0.0.1:9464/readyz || exit 1
CMD ["node", "dist/main.js"]

FROM runtime AS lab
COPY --from=build /app/service/dist/lab ./dist/lab
# Where the setup step writes the lab's secrets. Owned by node, so a new
# volume mounted here starts out writable by it.
USER root
RUN mkdir /lab-state && chown node:node /lab-state
USER node
HEALTHCHECK NONE
CMD ["node", "dist/lab/demo.js"]
