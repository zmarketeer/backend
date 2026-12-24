# ZMarketeer backend

NestJS modular monolith (strict TypeScript, ESM), PostgreSQL + Drizzle, Redis + BullMQ (separate api and worker entrypoints), Centrifugo, and Cloudflare R2 for object storage over the S3 API.

## Getting started

Node 22 is what this repo is built and tested against: the `engines` field allows
`>=22.0.0 <23`, the Dockerfile uses `node:22-bookworm-slim` and CI runs Node 22. A
different major prints an install warning and is not verified. pnpm is pinned to
`pnpm@12.26.0`, so run `corepack enable` once before `pnpm install`.

From a fresh clone:

```bash
cp .env.example .env
corepack enable
pnpm install
docker compose --profile infra up -d          # Postgres, Redis, Centrifugo
# Object storage is Cloudflare R2: fill the S3_* values in .env first.
pnpm db:migrate
pnpm db:seed
pnpm build                                    # required: the start scripts run dist/
pnpm start:api                                # Swagger at /docs, spec at /openapi.json
pnpm start:worker                             # second terminal
```

`pnpm start:api` is `node dist/main.api.js`, so it fails with `MODULE_NOT_FOUND`
until `pnpm build` has run. That is the most common first-clone error.

### Environment
Every entrypoint (api, worker, `db:migrate`, `db:seed`) reads the `.env` at the repo root
itself: `src/env.ts` walks up from its own file to the directory holding `package.json`, so
the file is found whether you start from the repo root or from a subdirectory, and no
`--env-file` flag or `export` line is needed. A variable already present in the shell or in a
container's environment wins over the file. A missing `.env` is not an error: the process
runs on whatever is exported and `loadConfig` names each variable it still needs.

`CENTRIFUGO_API_URL` differs by where the API runs. A host-run API talks to the published
port, `http://localhost:8001/api` (the `.env.example` value and the config default). Inside
the compose network the API reaches the service directly at `http://centrifugo:8000/api`,
which every compose file sets explicitly.

### Watch mode

```bash
pnpm start:api:dev        # nest start --watch, restarts on save
pnpm start:worker:dev     # same for the worker
```

Watch mode runs through the Nest CLI because these services rely on decorator
metadata, which `tsx`/`esbuild` do not emit. Running the TypeScript entrypoint
directly with `tsx` starts the app and then fails on dependency injection, so
use the two dev scripts above instead.

### Everything in containers

```bash
docker compose --profile infra --profile api up -d --build
```

`pnpm openapi` writes `openapi.json` (consumed by the client-portal `sync:api`).

## What the API covers
- `POST /v1/auth/signup|login|refresh`, `GET /v1/auth/me`; invites accept at `POST /v1/auth/invites/:token/accept`
- Brand workspace (`X-Brand-Id`): branches and per-day working hours, per-currency budget totals, team members and invites
- Discovery: `POST /v1/brand/influencers/search` with a Zod filter AST over 8 groups (platform, demographics, location, category, performance, pricing, verification, campaign information); `GET /v1/brand/influencers/filters` returns the catalog
- Profile: accounts, 15-day snapshots, 7-day forecast, lookalikes
- Campaigns with a state machine, invitations with a state machine, QR check-in, coupons, tracking redirects
- Coverages with approval, revision request and rejection plus feedback
- Campaign reports: KPIs, daily series, funnel, leaderboard, before/after brand snapshots
- Admin: platform settings (tier thresholds, feature flags), country toggles, and Website CMS (`/v1/admin/cms/pages`, `/v1/admin/cms/navigation`, `/v1/admin/cms/contact`, `/v1/admin/cms/site`)
- Public: enabled countries, the currency list derived from them, and published Website CMS content (`GET /v1/public/content/site`, `GET /v1/public/content/pages/:pageKey`)

## Seed
`pnpm db:seed` builds demo data: Egypt and Saudi Arabia only, 3 advertisers with brands and branches,
210 influencers with 15-day histories, campaigns across every state, invitations, coverages and daily metrics.
The seed creates the demo logins (admin@zmarketeer.com, owner1..3, staff1..3, influencer1..8@example.com)
with the password in `SEED_DEMO_PASSWORD`. It refuses to run when that variable is unset or shorter than 8
characters, and no password is stored in this repository.

## Images and deployment
`ghcr.io/zmarketeer/backend` is published by `.github/workflows/deploy.yml` on every push to `main`
and on `v*.*.*` tags, for `linux/arm64` only: the deployed host is aarch64, so that is the one
architecture Coolify pulls. Tags: `latest`, `sha-<short>`, and semver.
Ready pull requests run lint, typecheck and the unit-test shards; draft pull requests run no CI jobs. After merge, the workflow runs the full quality gates, builds the release image, and publishes it.

The image runs either entrypoint, so the API and the worker share one build:
```
docker run ghcr.io/zmarketeer/backend:latest node dist/main.api.js
docker run ghcr.io/zmarketeer/backend:latest node dist/main.worker.js
docker run ghcr.io/zmarketeer/backend:latest node dist/db/migrate.js
```

`docker-compose.yml` is for local development (profiles `infra`, `api`, `frontend`).
`docker-compose.prod.yml` pulls the published images and builds nothing, for Coolify on OCI.

### GHCR and Coolify setup
1. The workflow uses the repository `GITHUB_TOKEN` with `packages: write`; if the organization blocks package
   creation by the default token, allow it under Organization settings -> Actions -> Workflow permissions, or add a
   PAT with `write:packages` as `GHCR_TOKEN`.
2. Packages inherit the repository's visibility. For a private repo the package is private, so Coolify needs a
   registry credential: a GitHub PAT with `read:packages` (classic) or a fine-grained token with package read access.
3. In Coolify, add the registry as `ghcr.io` with that token, create the resource from `docker-compose.prod.yml`,
   and set `IMAGE_TAG`, `JWT_SECRET`, `POSTGRES_*`, `S3_*`, `CENTRIFUGO_*` and `NEXT_PUBLIC_API_URL` as secrets.
4. Optional: set `COOLIFY_WEBHOOK_URL` and `COOLIFY_TOKEN` repository secrets and the workflow calls the deploy
   webhook after a successful push. Without them the step is skipped and the run stays green.

## Conventions
- English-only code, identifiers, comments, schemas and commits. Arabic is UI text only.
- Schema and migrations live in `src/db/schema` and `drizzle/` (`pnpm db:generate`).
- Currency is per branch, derived from the country (only campaign-enabled countries). Brand totals are per currency, no FX.
- Tests: `pnpm test` (PGlite, no external services).
- Typecheck needs a bigger heap than node's default: `NODE_OPTIONS=--max-old-space-size=6144 pnpm typecheck`. At the default `tsc` dies with exit 134 ("Ineffective mark-compacts near heap limit") rather than a type error, so set it rather than reading the crash as a broken tree. CI runs the same number.

## Demo accounts and ports

Seed the demo data first (`pnpm db:seed` in the backend). It creates 240 influencers, 3 advertisers with 6 branches across Egypt and Saudi Arabia, 6 campaigns, invitations, coverages and tracking data.

| Account | Password | Role |
| --- | --- | --- |
| admin@zmarketeer.com | `SEED_DEMO_PASSWORD` | platform admin |
| owner1@zmarketeer.com … owner3@zmarketeer.com | `SEED_DEMO_PASSWORD` | brand owner (one per advertiser) |
| staff1@zmarketeer.com … staff3@zmarketeer.com | `SEED_DEMO_PASSWORD` | branch staff |
| influencer1@example.com … influencer8@example.com | `SEED_DEMO_PASSWORD` | influencer |

| Service | Port |
| --- | --- |
| backend API (Swagger at `/docs`) | 3000 |
| worker | no port (queue consumer) |

Only Egypt (EGP) and Saudi Arabia (SAR) are enabled. Currency is per branch and per campaign, derived from the branch country: no conversion, and totals are never summed across currencies.

## Images and deployment

`.github/workflows/deploy.yml` lints, typechecks and builds, then builds the image for `linux/arm64`
with Buildx and pushes it to GHCR:

```
ghcr.io/zmarketeer/backend:latest
ghcr.io/zmarketeer/backend:sha-<short commit>
ghcr.io/zmarketeer/backend:<semver tag>   (only when a v* tag is pushed)
```

`docker-compose.yml` runs the service locally; `docker-compose.prod.yml` pulls `ghcr.io/zmarketeer/*:${IMAGE_TAG:-latest}`. If the `COOLIFY_WEBHOOK_URL` and `COOLIFY_TOKEN` secrets are set, the workflow calls the Coolify deploy webhook after a successful push to `main`; without them that step skips cleanly, so the pipeline is green on a fresh fork with no secrets configured.

**Caveat:** Docker and Docker Compose were never executed in the environment these repositories were built in. The image build inside CI is the only validation of the container path, and the compose files have not been run end to end.

## Language

Interface text is Arabic. Codes stay in the wire format (statuses, categories, platforms) and the screens map them to Arabic labels; brand names, person names, platform names, email addresses and the `EGP`/`SAR` currency codes stay Latin, as they would in a real account.

## Deployment

Production compose, every environment variable, bring-up order and the Coolify specifics: [docs/deploy.md](docs/deploy.md).

## WhatsApp credential key

The WhatsApp link's credentials and pairing code are sealed with `WHATSAPP_CREDENTIAL_KEY`,
its own secret and not `JWT_SECRET`. The two have nothing to do with each other and must not
share a lifecycle: rotating the session secret would otherwise kill the WhatsApp link, and the
first symptom would be OTPs not arriving while everyone looks at the WhatsApp code.

It is required. A deployment without it fails at boot rather than sealing under a guessed key.

Rotating it on purpose invalidates the stored link: the number has to be paired again, and the
console reports `NOT_LINKED` rather than `LINKED`. That is the honest outcome of losing the key.

## Who WhatsApp may reach

`WHATSAPP_ALLOWLIST` is the only thing standing between this platform and somebody's phone. It is a
comma-separated list of numbers, digits only, and it starts empty: an empty list reaches nobody, and
every message that would have gone over WhatsApp falls back to email exactly as it did before the
channel existed.

The gate sits in the outbox, because the outbox is the only road from the api process to a phone: a
console send, a notification and a login code all leave as a row, and a row is what the worker dials.
A number not on the list is refused with a sentence naming it, and no row is written.

Shipping the channel and dialling a number are two different decisions, which is why the list starts
empty. Adding a number is a deploy, not a code change.
