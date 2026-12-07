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

## Conventions
- English-only code, identifiers, comments, schemas and commits. Arabic is UI text only.
- Schema and migrations live in `src/db/schema` and `drizzle/` (`pnpm db:generate`).
- Currency is per branch, derived from the country (only campaign-enabled countries). Brand totals are per currency, no FX.
- Tests: `pnpm test` (PGlite, no external services).
