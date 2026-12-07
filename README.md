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

## Conventions
- English-only code, identifiers, comments, schemas and commits. Arabic is UI text only.
- Schema and migrations live in `src/db/schema` and `drizzle/` (`pnpm db:generate`).
- Currency is per branch, derived from the country (only campaign-enabled countries). Brand totals are per currency, no FX.
- Tests: `pnpm test` (PGlite, no external services).
