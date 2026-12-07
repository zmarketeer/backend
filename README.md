# ZMarketeer backend

NestJS modular monolith (strict TypeScript, ESM), PostgreSQL + Drizzle, Redis + BullMQ (separate api and worker entrypoints), Centrifugo, MinIO / Cloudflare R2.

## Run
```
cp .env.example .env
docker compose --profile infra up -d                    # Postgres, Redis, Centrifugo, MinIO
pnpm install && pnpm db:migrate && pnpm db:seed
pnpm build && pnpm start:api                            # Swagger at /docs, spec at /openapi.json
pnpm start:worker
docker compose --profile infra --profile api up -d --build   # everything in containers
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
- Admin: platform settings (tier thresholds, feature flags), country toggles
- Public: enabled countries and the currency list derived from them

## Seed
`pnpm db:seed` builds demo data: Egypt and Saudi Arabia only, 3 advertisers with brands and branches,
210 influencers with 15-day histories, campaigns across every state, invitations, coverages and daily metrics.
Demo logins use `Demo12345!`: admin@zmarketeer.com, owner1..3@zmarketeer.com, staff1..3@zmarketeer.com,
influencer1..8@example.com.

## Images and deployment
`ghcr.io/zmarketeer/backend` is published by `.github/workflows/deploy.yml` on every push to `main`
and on `v*.*.*` tags, for `linux/amd64` and `linux/arm64`. Tags: `latest`, `sha-<short>`, and semver.
Pull requests run lint, typecheck, tests and a single-architecture image build without pushing.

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

## Demo accounts and ports

Seed the demo data first (`pnpm db:seed` in the backend). It creates 240 influencers, 3 advertisers with 6 branches across Egypt and Saudi Arabia, 6 campaigns, invitations, coverages and tracking data.

| Account | Password | Role |
| --- | --- | --- |
| admin@zmarketeer.com | Demo12345! | platform admin |
| owner1@zmarketeer.com … owner3@zmarketeer.com | Demo12345! | brand owner (one per advertiser) |
| staff1@zmarketeer.com … staff3@zmarketeer.com | Demo12345! | branch staff |
| influencer1@example.com … influencer8@example.com | Demo12345! | influencer |

| Service | Port |
| --- | --- |
| backend API (Swagger at `/docs`) | 3000 |
| worker | no port (queue consumer) |

Only Egypt (EGP) and Saudi Arabia (SAR) are enabled. Currency is per branch and per campaign, derived from the branch country: no conversion, and totals are never summed across currencies.

## Images and deployment

`.github/workflows/deploy.yml` lints, typechecks and builds, then builds a multi-arch image (linux/amd64, linux/arm64) with Buildx and QEMU and pushes it to GHCR:

```
ghcr.io/zmarketeer/backend:latest
ghcr.io/zmarketeer/backend:sha-<short commit>
ghcr.io/zmarketeer/backend:<semver tag>   (only when a v* tag is pushed)
```

`docker-compose.yml` runs the service locally; `docker-compose.prod.yml` pulls `ghcr.io/zmarketeer/*:${IMAGE_TAG:-latest}`. If the `COOLIFY_WEBHOOK_URL` and `COOLIFY_TOKEN` secrets are set, the workflow calls the Coolify deploy webhook after a successful push to `main`; without them that step skips cleanly, so the pipeline is green on a fresh fork with no secrets configured.

**Caveat:** Docker and Docker Compose were never executed in the environment these repositories were built in. The multi-arch image build inside CI is the only validation of the container path, and the compose files have not been run end to end.

## Language

Interface text is Arabic. Codes stay in the wire format (statuses, categories, platforms) and the screens map them to Arabic labels; brand names, person names, platform names, email addresses and the `EGP`/`SAR` currency codes stay Latin, as they would in a real account.

## Deployment

Production compose, every environment variable, bring-up order and the Coolify specifics: [docs/deploy.md](docs/deploy.md).
