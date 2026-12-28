# syntax=docker/dockerfile:1
# Built for linux/arm64 only, because the deployed host is aarch64 - see platforms: in
# .github/workflows/deploy.yml. bookworm-slim keeps glibc so native modules behave.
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

# pg_dump for the nightly backup: the image is the only place that holds the database URL and the object
# store credentials at the same time, so the dump is taken here rather than inside the database container.
#
# Copied out of the postgres 16 image rather than installed with apt. The client's major version has to match
# the server's, and a 16 image satisfies that by construction - there is no version to chase, so nobody needs
# to reinstate a package repository to get one. Two apt-get updates, a key fetch, gnupg and curl all go with
# it, and with them the transient space apt needs in /var/lib/dpkg: on 2026-12-28 that is exactly what died,
# "unable to fill /var/lib/dpkg/updates/tmp.i with padding: No space left on device", on a build host with
# 14 MB free. A build that installs a client it could copy in for nothing is a build that fails on the disk
# it is trying to save.
#
# The libraries come across with it, resolved by ldd in the image that owns them rather than listed here by
# hand, so this stays correct on any architecture the copy runs on. `pg_dump --version` runs at build time:
# a copy that is missing something fails the build loudly instead of failing the backup at 01:00.
FROM postgres:16-bookworm AS pgclient
# Flattened into two directories rather than mirrored at their absolute paths. Debian's /lib is a symlink to
# /usr/lib, so a tree that carries /lib/... cannot be copied onto a runtime image that already has that symlink:
# the first attempt did exactly that and failed with "cannot copy to non-directory: .../lib". One directory for
# the binary and one for its libraries sidesteps every such collision, and LD_LIBRARY_PATH points at them.
RUN mkdir -p /pgclient/bin /pgclient/lib \
 && cp /usr/lib/postgresql/16/bin/pg_dump /pgclient/bin/ \
 && for lib in $(ldd /usr/lib/postgresql/16/bin/pg_dump | awk '{print $3}' | grep '^/'); do cp "$lib" /pgclient/lib/; done

# One image runs either entrypoint: `node dist/main.api.js` or `node dist/main.worker.js`.
FROM node:22-bookworm-slim AS runtime
COPY --from=pgclient /pgclient/bin/pg_dump /usr/local/bin/pg_dump
COPY --from=pgclient /pgclient/lib/ /usr/local/lib/pgclient/
ENV LD_LIBRARY_PATH=/usr/local/lib/pgclient
# Runs at build time: a copy that is missing a library fails here, loudly, rather than at 01:00 when the
# backup spawns pg_dump and gets nothing.
RUN pg_dump --version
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
