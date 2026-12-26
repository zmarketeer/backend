# syntax=docker/dockerfile:1
# Multi-arch (linux/amd64, linux/arm64). bookworm-slim keeps glibc so native modules behave.
# TypeScript compiles once on the build platform: Node under QEMU-emulated arm64 can die with SIGILL.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable

FROM --platform=$BUILDPLATFORM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile

FROM --platform=$BUILDPLATFORM deps AS build
COPY tsconfig.json tsconfig.build.json drizzle.config.ts ./
COPY src ./src
RUN pnpm build

# Production deps stay on the target architecture so node_modules match the runtime image.
FROM node:22-bookworm-slim AS prod-deps
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod

# One image runs either entrypoint: `node dist/main.api.js` or `node dist/main.worker.js`.
FROM node:22-bookworm-slim AS runtime
# pg_dump for the nightly backup: the image is the only place that holds the database URL and the object
# store credentials at the same time, so the dump is taken here rather than inside the database container.
# The client's major version has to match the server's. Bookworm ships postgresql-client 15, the database is
# 16.16, and a 15 client refuses a 16 server outright ("aborting because of server version mismatch") - which
# is exactly what happened on 2026-12-13: the job ran, wrote nothing and reported success. PGDG carries the 16
# client for bookworm, so the dump works against the server that exists.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
      https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-16 \
 && rm -rf /var/lib/apt/lists/*
# The commit the image was built from, so the running process can say which code it is. The build
# passes it; an image built without it answers "unknown" rather than inventing a sha.
ARG BUILD_COMMIT=unknown
ENV NODE_ENV=production \
    BUILD_COMMIT=$BUILD_COMMIT \
    PORT=3000
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY drizzle ./drizzle
USER node
EXPOSE 3000
# Three failed probes at 30s apart is a container marked unhealthy after ~90 seconds, and an unhealthy
# container is one the proxy stops routing to - a public 503 while the process itself is perfectly alive.
# That is what happened on 2026-12-26 at 03:39Z: no restart, no crash, no OOM, and two and a half minutes of
# Cloudflare 503. Ten retries at 60s turns a stall of that length into nothing, and a container that is truly
# gone still leaves the rotation within ten minutes.
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=10 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.api.js"]
