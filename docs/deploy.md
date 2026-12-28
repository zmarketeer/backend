# ZMarketeer — production deployment reference (Coolify / Docker Compose)

Written against the repos as they are on `main` today: `zmarketeer/backend`, `zmarketeer/client-portal`, `zmarketeer/admin`, `zmarketeer/influencer-app`.
Every image name, port, env var, command and endpoint below is taken from the code, not planned.

- Images are published by each repo's `Deploy` workflow to GHCR: `ghcr.io/zmarketeer/<repo>`.
- Tags: `latest` on `main`, and `sha-<short>` for every commit. Pin `sha-…` in production; `latest` only for a first test.
- Every container listens on **3000** internally. Nothing publishes host ports: Coolify's proxy owns routing.

---

## 0. A clean machine to a seeded database, in order

This is the path a person follows on a laptop that has never run the project: clone, database,
seed, API, then the three apps. Each step is one command and says what it prints when it worked.
Everything here is for **local development**; production is sections 1 to 5.

**Before the first command:** Node 22 (`node -v` prints v22.x - the backend's `engines` field
allows `>=22.0.0 <23`), Docker with Compose for the database, cache and socket layer, and the four
repos cloned side by side in one directory:

```
work/
  backend/  client-portal/  admin/  influencer-app/
```

```bash
# 1. pnpm, once per machine. Corepack is what pins the pnpm version the repos expect.
corepack enable

# 2. Dependencies. Run in each of the four directories.
cd backend && pnpm install
cd ../client-portal && pnpm install
cd ../admin && pnpm install
cd ../influencer-app && pnpm install

# 3. The backend's environment file. Every entrypoint reads this file from the repo root itself,
#    so there is no flag to pass and no export line to remember.
cd ../backend && cp .env.example .env

# 4. Postgres, Redis and Centrifugo. The compose file publishes 5432, 6379 and 8001 on 127.0.0.1.
docker compose --profile infra up -d

# 5. Schema, then demo data. Both validate the environment first and name the variable that is
#    missing rather than failing inside the driver.
pnpm db:migrate      # prints: migrations applied
pnpm db:seed         # needs SEED_DEMO_PASSWORD in .env; prints: seed complete {"countries":2,...,"influencers":210,...}

# 6. Build, then start. The start scripts run dist/, so the build is not optional.
pnpm build
pnpm start:api       # prints: Nest application successfully started

# 7. The worker, in a second terminal. It needs Redis from step 4.
cd backend && pnpm start:worker

# 8. The three apps, each in its own terminal. PORT is explicit because all three default to 3000,
#    which the API is holding.
cd client-portal && PORT=3001 pnpm dev    # http://localhost:3001
cd admin && PORT=3002 pnpm dev            # http://localhost:3002
cd influencer-app && pnpm build:web && PORT=3003 pnpm serve   # http://localhost:3003
```

What "working" looks like, in the order it is worth checking:

| Check | Expected |
| --- | --- |
| `curl localhost:3000/health` | `{"status":"ok"}` |
| `localhost:3000/docs` | the Swagger UI, every endpoint carrying its body and response schema |
| `localhost:3000/v1/public/countries` | Egypt and Saudi Arabia only |
| `localhost:3001/login` | brand portal; sign in as `owner1@zmarketeer.com` with your `SEED_DEMO_PASSWORD` |
| `localhost:3002/login` | admin console; sign in as `admin@zmarketeer.com` with your `SEED_DEMO_PASSWORD` |
| `localhost:3003` | influencer app; sign in as `influencer1@example.com` with your `SEED_DEMO_PASSWORD` |

There is no global prefix: the API answers at `/health` and `/v1/...`, never at `/api/...`, so a
404 from `localhost:3000/api/` is correct behaviour rather than a broken mount.

Three details that cost time if they are discovered the hard way:

- **The port flag.** `PORT=3001 pnpm dev` works. `pnpm dev -- -p 3001` does not: pnpm passes the
  literal `--` through and Next reads `-p` as a project directory.
- **The influencer app's port.** `pnpm serve` defaults to 3000, so the `PORT=3003` above is what
  puts it on the port the README's table lists.
- **The three apps read `NEXT_PUBLIC_API_URL`** (the influencer app reads `EXPO_PUBLIC_API_URL`),
  each with `http://localhost:3000` as its built-in fallback, so a laptop running the API on 3000
  needs no frontend env file at all.

**Verified here, by running it:** steps 1 to 3, 5, 6 and the API rows of the table -
`pnpm install` (lockfile up to date), `cp .env.example .env`, `pnpm db:migrate` printing
`migrations applied`, `pnpm db:seed` printing `seed complete` with 2 countries, 3 advertisers,
210 influencers and 6 campaigns, `pnpm build`, `pnpm start:api` reaching
`Nest application successfully started`, and `/health`, `/docs`, `/v1/public/countries` and
`/v1/public/taxonomy` answering. In step 8 all three apps were started and each answered its login
page with 200. The database in those runs was a Postgres-compatible server standing in for the
container, because the environment this was written in has no Docker daemon and no Postgres
binaries; the connection string and the SQL are the same either way.

**Not verified here, so watch these on a real machine:** `corepack enable`; step 4,
`docker compose --profile infra up -d`, which is the only way to get Postgres, Redis and Centrifugo;
step 7, the worker, which needs Redis and here stops at `ECONNREFUSED 127.0.0.1:6379`; signing in
through the portal and admin in a browser (the headless browser in this environment would not render
the Next dev pages, so those two rows of the table were checked at the HTTP level only - the API
login itself returns a token pair); and anything that needs more than one database connection at
once, which the stand-in server cannot do.

## 1. Production compose

Save as `docker-compose.prod.yml` in the Coolify resource (or in `backend/` next to the existing file, which this replaces — it adds `admin`, `influencer-app`, the seed job and health checks).

```yaml
name: zmarketeer

services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB:-zmarketeer}
    volumes:
      - pgdata:/var/lib/postgresql/data
    restart: unless-stopped
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}']
      interval: 10s
      timeout: 5s
      retries: 10

  redis:
    image: redis:7-alpine
    command: ['redis-server', '--appendonly', 'yes']
    volumes:
      - redisdata:/data
    restart: unless-stopped
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 10s
      timeout: 5s
      retries: 10


  # Optional: chat itself is on and reads over HTTP without this container. What the socket adds is
  # live updates, and the backend signs the connection tokens for it from CENTRIFUGO_TOKEN_SECRET.
  # Without a public socket host the surfaces read the thread over HTTP; nothing in chat stops working.
  centrifugo:
    image: centrifugo/centrifugo:v5
    command: ['centrifugo', '--config=/centrifugo/config.json']
    environment:
      CENTRIFUGO_TOKEN_HMAC_SECRET_KEY: ${CENTRIFUGO_TOKEN_SECRET}
      CENTRIFUGO_API_KEY: ${CENTRIFUGO_API_KEY}
    volumes:
      - ./infra/centrifugo/config.json:/centrifugo/config.json:ro
    restart: unless-stopped
    healthcheck:
      test: ['CMD', 'wget', '-qO-', 'http://127.0.0.1:8000/health']
      interval: 15s
      timeout: 5s
      retries: 10

  migrate:
    image: ghcr.io/zmarketeer/backend:${IMAGE_TAG:-latest}
    command: ['node', 'dist/db/migrate.js']
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-zmarketeer}
    depends_on:
      postgres:
        condition: service_healthy
    restart: 'no'

  api:
    image: ghcr.io/zmarketeer/backend:${IMAGE_TAG:-latest}
    command: ['node', 'dist/main.api.js']
    environment: &backend-env
      NODE_ENV: production
      PORT: 3000
      DATABASE_URL: postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-zmarketeer}
      DATABASE_POOL_MAX: ${DATABASE_POOL_MAX:-10}
      REDIS_URL: redis://redis:6379
      JWT_SECRET: ${JWT_SECRET}
      JWT_ACCESS_TTL_SECONDS: ${JWT_ACCESS_TTL_SECONDS:-900}
      JWT_REFRESH_TTL_SECONDS: ${JWT_REFRESH_TTL_SECONDS:-2592000}
      # Object storage is external (Cloudflare R2 over the S3 API).
      S3_ENDPOINT: ${S3_ENDPOINT}
      S3_REGION: ${S3_REGION:-auto}
      S3_BUCKET: ${S3_BUCKET}
      S3_ACCESS_KEY: ${S3_ACCESS_KEY}
      S3_SECRET_KEY: ${S3_SECRET_KEY}
      S3_FORCE_PATH_STYLE: ${S3_FORCE_PATH_STYLE:-true}
      S3_PRIVATE_DATA_BUCKET: ${S3_PRIVATE_DATA_BUCKET:-}
      CENTRIFUGO_API_URL: http://centrifugo:8000/api
      CENTRIFUGO_API_KEY: ${CENTRIFUGO_API_KEY}
      CENTRIFUGO_TOKEN_SECRET: ${CENTRIFUGO_TOKEN_SECRET}
    depends_on:
      migrate:
        condition: service_completed_successfully
      redis:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      start_period: 20s
      retries: 10

  worker:
    image: ghcr.io/zmarketeer/backend:${IMAGE_TAG:-latest}
    command: ['node', 'dist/main.worker.js']
    environment: *backend-env
    depends_on:
      migrate:
        condition: service_completed_successfully
      redis:
        condition: service_healthy
    restart: unless-stopped

  # One-off. Creates the demo dataset and the first admin user. Run manually, then stop.
  seed:
    image: ghcr.io/zmarketeer/backend:${IMAGE_TAG:-latest}
    command: ['node', 'dist/db/seed.js']
    environment:
      NODE_ENV: production
      DATABASE_URL: postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-zmarketeer}
    depends_on:
      migrate:
        condition: service_completed_successfully
    profiles: ['seed']
    restart: 'no'

  client-portal:
    image: ghcr.io/zmarketeer/client-portal:${IMAGE_TAG:-latest}
    environment:
      NODE_ENV: production
      PORT: 3000
      HOSTNAME: 0.0.0.0
      API_URL: ${API_URL:?set the public API base URL, e.g. https://api.example.com}
    restart: unless-stopped
    depends_on:
      api:
        condition: service_healthy
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      start_period: 20s
      retries: 10

  admin:
    image: ghcr.io/zmarketeer/admin:${IMAGE_TAG:-latest}
    environment:
      NODE_ENV: production
      PORT: 3000
      HOSTNAME: 0.0.0.0
      API_URL: ${API_URL:?set the public API base URL, e.g. https://api.example.com}
    restart: unless-stopped
    depends_on:
      api:
        condition: service_healthy
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      start_period: 20s
      retries: 10

  influencer-app:
    image: ghcr.io/zmarketeer/influencer-app:${IMAGE_TAG:-latest}
    environment:
      NODE_ENV: production
      PORT: 3000
      API_URL: ${API_URL:?set the public API base URL, e.g. https://api.example.com}
    restart: unless-stopped
    depends_on:
      api:
        condition: service_healthy
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      start_period: 20s
      retries: 10

volumes:
  pgdata:
  redisdata:
```

`infra/centrifugo/config.json` already exists in the backend repo and is mounted above.

---

## 2. Environment variables

### The trap to read first

The API base URL is **read at runtime**, not baked. Set `API_URL` on the service and the running container uses it:

- **client-portal and admin**: the Next server reads `process.env.API_URL` at start-up and uses it for every server-side API call. `NEXT_PUBLIC_API_URL` remains as the build-time fallback, so older images keep working, but you never rebuild to point an image at a different API host.
- **influencer-app**: `server.mjs` reads `API_URL` at start-up and injects `<script>window.__ZMK_CONFIG__={apiUrl:…}</script>` into every HTML response; the client reads that first and falls back to `EXPO_PUBLIC_API_URL`.
- One published image works against any API domain: change `API_URL` in Coolify, restart the service. No build argument, no rebuild.
- Images built **before** this change (before `sha-bdfde3a` for client-portal, `sha-4586201` for admin, `sha-f5f97d5` for influencer-app) still carry the old baked value. Pull one of those tags or newer and the runtime env is enough.

### Generated vs chosen

| Variable | Service | Meaning | How to set | Example |
| --- | --- | --- | --- | --- |
| `POSTGRES_USER` | postgres, api, worker, migrate, seed | DB role | chosen | `zmarketeer` |
| `POSTGRES_PASSWORD` | same | DB password | generated, 32+ chars | `Xk9…` |
| `POSTGRES_DB` | same | DB name | chosen | `zmarketeer` |
| `DATABASE_URL` | backend services | full DSN, must match the three above and the service name `postgres` | built from them | `postgres://zmarketeer:…@postgres:5432/zmarketeer` |
| `DATABASE_POOL_MAX` | api, worker | pool size per process | chosen, keep ≤ `max_connections` | `10` |
| `REDIS_URL` | api, worker | queue/cache | must point at the `redis` service | `redis://redis:6379` |
| `JWT_SECRET` | api, worker | signs access and refresh tokens; **min 16 chars or the API refuses to boot** | generated, 48+ chars | `openssl rand -hex 32` |
| `JWT_ACCESS_TTL_SECONDS` | api, worker | access token life | chosen | `900` |
| `JWT_REFRESH_TTL_SECONDS` | api, worker | refresh token life | chosen | `2592000` |
| `S3_ENDPOINT` | api, worker | object storage endpoint, plain S3 API | R2: `https://<account-id>.r2.cloudflarestorage.com` | same |
| `S3_REGION` | api, worker | signature region | R2 requires `auto` | `auto` |
| `S3_BUCKET` | api, worker | bucket name; **must exist in R2** | chosen | `zmarketeer` |
| `S3_ACCESS_KEY` | api, worker | R2 access key id | generated in R2 | — |
| `S3_SECRET_KEY` | api, worker | R2 secret access key | generated in R2 | — |
| `S3_FORCE_PATH_STYLE` | api, worker | bucket in the path, not the host; R2 needs `true` | keep `true` | `true` |
| `S3_PRIVATE_DATA_BUCKET` | api, worker | second bucket for private data: receipts, coverage media, chat attachments. **Empty keeps every object in `S3_BUCKET`**; set, those writes go here and reads are signed against it | optional | `zmarketeer-private` |
| `CENTRIFUGO_API_KEY` | api, worker, centrifugo | server-to-server API key, **same value on both sides** | generated | `openssl rand -hex 24` |
| `CENTRIFUGO_TOKEN_SECRET` | api, worker, centrifugo | HMAC secret for client tokens, same value on both sides | generated | `openssl rand -hex 32` |
| `CENTRIFUGO_API_URL` | api, worker | where the backend posts | must be `http://centrifugo:8000/api` | same |
| `CENTRIFUGO_PORT` | compose | host port Centrifugo is published on, for a locally run API | `8001` | any free port; 8000 belongs to the API |
| `IMAGE_TAG` | all app services | which GHCR tag to run | chosen | `sha-1a2b3c4` or `latest` |
| `API_URL` | client-portal, admin, influencer-app | public API base, read by the server at start-up | runtime env | `https://api.example.com` |
| `NEXT_PUBLIC_API_URL` | client-portal, admin | build-time fallback, used only when `API_URL` is unset | build arg, optional | `https://api.example.com` |
| `EXPO_PUBLIC_API_URL` | influencer-app | build-time fallback, used only when `API_URL` is unset | build arg, optional | `https://api.example.com` |
| `PORT` | every app | container port | fixed at `3000` | `3000` |
| `HOSTNAME` | portal, admin | Next standalone bind address; **must be `0.0.0.0` in a container** | fixed | `0.0.0.0` |

Notes that matter:

- `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` are optional in the code: if bucket or keys are empty the storage service returns `null` and uploads are simply unavailable. In production set all three, plus the endpoint.
- Object storage is **external**: Cloudflare R2 over the S3 API. There is no storage container in the compose stack and no local default endpoint. Create the bucket in the R2 dashboard (or with `wrangler r2 bucket create <name>`) before the first upload.
- Uploads go through the API: the browser posts the file to `POST /v1/brand/uploads/object` and the API writes the bytes to the bucket with its own credential, so no bucket CORS rule is needed. The presigned route (`POST /v1/brand/uploads/presign`) was removed once the portal moved; a file posted there answers 404.
- Uploads are private data and are read one way: `GET /v1/brand/uploads/download?key=…` (and the admin receipt route) answer with a signed URL valid for 300 seconds, issued per request after the caller is checked against the key's own prefix. There is no public URL setting any more. **Both buckets must have no public access** - no public custom domain, no `r2.dev` public host - because a public bucket serves the object at its path no matter what the API returns.
- The API calls `app.enableCors()` with no allow-list, so it accepts any origin and no credentials. That is why the portals work with a token in a cookie on the Next server side and a bearer token in the browser.
- `CENTRIFUGO_TOKEN_SECRET` signs the Centrifugo connection token a client subscribes with, so chat live updates need it. Leave it empty and the API issues no socket token: the surfaces read the thread over HTTP and lose freshness, not messages. `CENTRIFUGO_WS_URL` is the public socket host, a separate value because the API reaches Centrifugo on the compose network and no client can. There is no support-ticket feature in this build; `ticket` in the code means an upload ticket, not a support ticket.

---

## 3. Bring-up order and what healthy looks like

Run from the compose file with `IMAGE_TAG` set.

1. **`docker compose up -d postgres redis centrifugo`**
   - Healthy when `docker compose ps` shows `healthy` on postgres and redis.
   - Logs: `docker compose logs postgres` ends with `database system is ready to accept connections`.
2. **Object storage** is R2, outside compose: the bucket must exist there before the first upload, and `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` must be set on the api and worker. Nothing to start locally.
3. **`docker compose up migrate`** (one-shot, exits 0)
   - Logs: `migrations applied`. A non-zero exit here means the DB URL or the postgres health gate is wrong; fix before continuing.
4. **`docker compose up -d api worker`**
   - Proof the API is up: `curl -fsS http://<host>:3000/health` returns `{"status":"ok"}`. Inside compose: `docker compose exec api node -e "fetch('http://127.0.0.1:3000/health').then(r=>r.text()).then(console.log)"`.
   - Swagger/OpenAPI is served from the same process; if `/health` answers, the DB pool is connected.
   - Logs: `docker compose logs api` shows the Nest bootstrap lines and no `ECONNREFUSED` for postgres or redis.
   - Worker: `docker compose logs worker` shows the BullMQ worker attaching; it fails loudly if `REDIS_URL` is wrong.
5. **First admin user**
   - There is no separate create-admin CLI. Two honest options:
     - **Demo data (what the current build expects):** set `SEED_DEMO_PASSWORD` in the deployment's environment to a password you choose and keep out of the repository, then run the seed once as a one-off on the api service: `docker compose run --rm --entrypoint node api dist/db/seed.js`. There is no `seed` service in either compose file, so `docker compose --profile seed run --rm seed` fails with "no such service: seed"; the one-off runs the same built image with the same environment and the same `DATABASE_URL`. It creates `admin@zmarketeer.com` (role `PLATFORM_ADMIN`) on that password, 210 influencers, 3 brands, 6 campaigns and 6 branches, and prints a JSON summary. Without the variable the seed exits with an error and writes nothing. (The demo environment we tested with passes `influencerCount: 240`; the shipped default is 210. To seed 240, run `node -e "import('./dist/db/seed-data.js').then(async m => { const {Pool}=await import('pg'); const {drizzle}=await import('drizzle-orm/node-postgres'); const schema=await import('./dist/db/schema/index.js'); const p=new Pool({connectionString:process.env.DATABASE_URL}); await m.seedDemo(drizzle(p,{schema}),{reset:true,influencerCount:240}); await p.end(); })"` inside the same image.)
     - **Clean production:** the seed is the only way to get a first admin, and the product has no password-change endpoint yet, so treat the seeded password as that account's real password: choose a long one, keep it in the deployment's secrets rather than in this repository, and delete the demo rows you do not want.
6. **`docker compose up -d client-portal admin influencer-app`**
   - Portal healthy when `/login` answers 200; admin the same; app when `/` answers 200.
   - Each app's own healthcheck does exactly that, so `docker compose ps` is the check.
7. **Smoke test through the proxy**: open `https://<portal-domain>/login`, sign in with the brand owner (`owner1@zmarketeer.com` and the `SEED_DEMO_PASSWORD` you set on seeded data), confirm the campaigns list loads — that proves portal → API. Then admin login and the influencers table.

Seed against an already-deployed database (from outside compose):

```bash
docker run --rm -e DATABASE_URL="postgres://USER:PASS@HOST:5432/DB" \
  ghcr.io/zmarketeer/backend:sha-xxxxxxx node dist/db/seed.js
```

---

## 4. Coolify specifics

**Pull from GHCR, do not build in Coolify.** Reasons: the workflow already builds and pushes the image with lint, typecheck, unit tests and the Next/Expo build passing first, so a green `Deploy` run is the gate; Coolify building the same Dockerfile again doubles the build time, needs the build args repeated in its UI, and gives two places for the image to differ. Pulling also makes rollback a tag change.

Setup:

1. GHCR registry in Coolify: `ghcr.io`, username = a GitHub user with `read:packages`, password = a PAT with `read:packages`. Packages are private while the repos are private.
2. Resource type: **Docker Compose**, source = the compose file in §1 (paste it, or point at `backend/docker-compose.prod.yml` after adding the two new services).
3. Set the environment variables from §2 in Coolify's env panel; mark `POSTGRES_PASSWORD`, `JWT_SECRET`, `S3_SECRET_KEY`, `CENTRIFUGO_API_KEY`, `CENTRIFUGO_TOKEN_SECRET` as secrets.
4. Tags: `IMAGE_TAG=sha-<short>` for anything real; `latest` only to try it. Rollback = set `IMAGE_TAG` to the previous sha and redeploy.
5. Ports: every service exposes **3000** internally. In Coolify give each app service a domain mapped to port `3000`, and the API a domain mapped to `3000`. Do not publish host ports.
6. Domains and proxy:
   - `api.<domain>` → `api:3000`
   - `app.<domain>` or `portal.<domain>` → `client-portal:3000`
   - `admin.<domain>` → `admin:3000`
   - `m.<domain>` → `influencer-app:3000`
   - Enable Coolify's automatic HTTPS (Let's Encrypt) per domain; nothing inside the containers terminates TLS.
   - Set `API_URL=https://api.<domain>` in the environment of `client-portal`, `admin` and `influencer-app`, then restart those three services. Pulling the image is enough; nothing needs rebuilding.
7. Health checks: Coolify reads the compose healthchecks above; keep them, they are what makes `depends_on` ordering real.

---

## 5. The five things most likely to break first

1. **The portals load but every request fails / login does nothing.** `API_URL` is unset or still `http://localhost:3000`, so the server calls its own container. Fix: set `API_URL=https://api.<domain>` on the service and restart it, then confirm from inside the container: `docker compose exec admin node -e "fetch(process.env.API_URL+'/health').then(r=>console.log(r.status))"`.
2. **`api` restarts in a loop with a Zod error.** `JWT_SECRET` shorter than 16 characters, or `DATABASE_URL` missing. The config parser throws at boot. Fix: set a 32+ char secret and the exact DSN; check `docker compose logs api`.
3. **`migrate` exits non-zero, then `api` never starts** (`depends_on: service_completed_successfully`). Usually the DB password contains characters that were not URL-encoded in `DATABASE_URL` (`@`, `:`, `/`, `#`). Fix: URL-encode it, or use a generated alphanumeric password.
4. **Uploads fail with a 500 while everything else works.** Either the R2 bucket does not exist, or the keys are wrong, or `S3_ENDPOINT` still points at a retired storage container. Fix: confirm the four `S3_*` values on the api service, and that the endpoint is the R2 account endpoint with `S3_FORCE_PATH_STYLE=true`. The API writes the bytes itself, so a bad bucket name or a missing bucket shows up on the upload itself, as the store's own status in the error.
5. **Admin loads but every page redirects to `/login`.** The admin cookie is set by the Next server calling the API; if the API is unreachable from the admin container (wrong `API_URL`, or the DNS name does not resolve inside the compose network), `requireAdmin()` redirects instead of erroring. Fix: `docker compose exec admin node -e "fetch(process.env.API_URL+'/health').then(r=>console.log(r.status))"`.

Two smaller ones worth knowing: `HOSTNAME` left unset in the Next standalone image binds to a container-internal name and the healthcheck fails; and `influencer-app` needs `PORT=3000` explicitly if the platform injects its own `PORT`.

---

## 6. Scheduled tasks on a Coolify application: a cron, not a runner

The only way to run a command inside a running container when you have no shell on the server is a Coolify
scheduled task (`POST /api/v1/applications/{uuid}/scheduled-tasks`). It works, and it has one property that has
cost two clean-ups in a single night, so it belongs in this file rather than in a session log.

**A scheduled task has no one-shot mode.** The frequency field is a cron expression and nothing else, at
one-minute granularity. `* * * * *` therefore does not mean "run this now", it means "run this every minute for
as long as the task exists". Nothing is carried between fires except the container's own filesystem, and
nothing tells a fire that the previous one already did the work.

**So the command must produce the same state on its second run as on its first, and the task must be deleted in
the same pass that reads its output.**

Both halves of that came from the same night. A task ran a SQL script whose body was an `INSERT` into `branches`
plus its three working-hour rows. The first fire did exactly what was wanted (6 branches became 7); five more
fires landed before the next read, so the count was 12 by the time anyone looked, and the clean-up deleted six
throwaway branches and their hour rows to get back to 6 branches, 36 windows, 84 hours. The same night, the same
mechanism with the script written as `DELETE ... WHERE id = <fixed uuid>` followed by an `INSERT` of that same
uuid left exactly one row after six fires. That difference is the whole rule.

Checklist for the next person:

- Make the second run a no-op. Delete-then-insert on a fixed id, `ON CONFLICT DO NOTHING`, `WHERE NOT EXISTS`,
  or a `/tmp/<name>.done` guard the command tests first. Any task that writes rows has to be one of those.
- Delete the task as part of the job: read the executions, delete, then re-read the list and confirm it is empty.
  An execution can sit at `running` for 30 to 60 seconds, so read before deleting or its output leaves with the
  task.
- `container` is the **compose service name** (`api`, `infra-postgres`), never the container's generated name,
  which answers `No valid container was found`.
- The command is short. Measured on Coolify 4.7.10 against this stack: about 246 characters works, 279 returns an
  HTML error page, 478 returns a 500. Longer scripts go in as base64 parts written by short `printf` tasks and a
  short runner that decodes them; decode per part (`for f in /tmp/b64.*; do base64 -d "$f"; done`) because the
  writer and the runner race each other, and check `md5sum` and `wc -c` on the reassembled file before running it.
  A silently truncated script is worse than no script.
- The api image has no `curl` and no `wget`. `node -e "fetch('http://127.0.0.1:3000/health')..."` is how you call
  the API from inside it.
- Output is read at `GET /applications/{uuid}/scheduled-tasks/{task}/executions`, field `message`. Allow at least
  120 seconds after creating the task: a read at 70 seconds usually returns nothing and looks like a failure.

---

## 7. What a deploy does, and why "finished" is not "live"

Two different things went wrong on the night of 9-10 December, and they have different fixes.

### 7.1 A finished deployment can be serving the previous image

Coolify's deployment status says the deployment ran. It does not say that the commit's image is what is now
answering. The compose file pulls `ghcr.io/zmarketeer/backend:latest`, and `latest` is whatever the registry holds
at the instant of the pull.

| Time (EET) | What happened | What the database said |
| --- | --- | --- |
| 02:31 | deploy triggered for `ae0a462` while that commit's image was still building | `finished`, and 22 migrations with no `influencer_accounts.avatar_url`: the previous image |
| 02:37 | redeploy after that commit's build job reported success | 23 migrations, `0022_nervous_argent` applied, `avatar_url` present, 292 rows |

So a green deploy is not a green build, and a deploy triggered by hand can pull an image older than the commit it
was meant to ship. Two things prevent it: pin `IMAGE_TAG=sha-<short>` instead of `latest` (the workflow tags every
commit), and deploy only after that exact commit's build job reports success. A `sha-` tag also makes rollback a
one-field change, where with `latest` there is nothing to roll back to.

### 7.2 The 503 during a deploy is the edge, not the app

Every deploy replaces the api container. The hostname changed on each of three consecutive no-op deploys
(`b2f6f62f8482` to `aeb858886897` to `d13dce881d11`), while the data containers were not recreated. During the
swap the public host answers 503 while the new container is already healthy: at 02:31
`fetch('http://127.0.0.1:3000/health')` inside the api container returned `{"status":"ok"}` and, in the same
minutes, `https://163.192.207.41` with `Host: api.oktomart.com` returned 503 three times in a row. That is Traefik
holding no routable backend for the route, not an application error: the old container is gone and the new one is
not in the router's table yet.

The limits of that evidence matter if it is going to be fixed:

- The probes went to the origin IP with a `Host` header, which is not the path a browser takes. At 02:18 the
  outside reading was 200 while a probe in the same minute read 503, so the window's edges are bounded by two
  probes, not measured.
- The earlier "no downtime" measurement (34 of 34 samples ok at 3 second intervals) was against the container's
  own health endpoint during three no-op deploys. It measured the container, not the edge, which is why it and
  the 503 do not contradict each other.
- Sizing the window honestly needs a probe from outside the server against the public hostname at about 2 second
  intervals across a deploy. `scripts/deploy-window-probe.mjs` is that probe: it polls `/health` every two seconds,
  keeps every sample, and prints the last moment the old commit answered, the first moment the new one did, and the
  statuses in between. It has to be started before the merge and left running, because the window starts before
  anyone can react to it.

What is worth doing, in order:

1. Pin `IMAGE_TAG=sha-<short>` and deploy only on a green build check for that commit. This removes the
   wrong-image failure, which is the one with lasting consequences.
2. Accept the 503 window and control when it lands: batch merges and deploy once per batch, not while somebody is
   showing the product. Compose cannot replace a single api service gradually, and Coolify's zero-downtime option
   does not apply to a compose resource. The migration is no longer part of that window (see Migrations below), so
   what is left is the container swap itself.
3. If the window has to disappear, the options are a maintenance page at the edge, or a second api container
   behind the router with a drain step. Both are changes to the compose stack and the proxy, not settings.

## Migrations

The schema is applied by Coolify's **pre-deployment command**, before the containers are replaced. On the
application (`jee36xmjcp5hh7f6woreovzc`) `pre_deployment_command` is `node dist/db/migrate.js` and
`pre_deployment_command_container` is `api`, so the migration runs from the image being deployed while the
previous api is still answering. Whatever the migration costs is therefore not part of the stretch where the
proxy has no backend. Decided on 2026-12-28 rather than left as an open question; the record is on the deploy
window card and in the commit that added this section.

That ordering is only safe because of the rule below - a migration only adds - so the code that is still serving
reads a schema that is a superset of the one it was written for. A migration that drops or renames something
would break the api that is still up, which is why those are refused by `test/migration-safety.spec.ts`.

The containers also migrate before they serve: `docker-compose.prod.yml` gives both `api` and `worker` the
command `node dist/db/migrate.js && exec node dist/main.<role>.js`. That is now the backstop rather than the
mechanism. If a deploy ever runs without the pre-deployment step, the container applies the schema itself instead
of serving against one it does not match, and with nothing left to apply it costs what an empty migration costs:
0.07s, measured on the 2026-12-28 18:24Z deploy from the container's own log. `src/db/migrate.ts` takes a
Postgres advisory lock (`MIGRATION_LOCK_KEY`) before it applies anything. Whichever container starts first applies the schema; the
other waits for the lock and then finds nothing to do. There is no separate `migrate` service and no `depends_on`
between the containers, so nothing has to be ordered by hand.

A migration that fails exits non-zero, the container restarts, and the deploy is red. It never serves against a
schema it does not match.

### A migration must only add

**This rule is enforced, not only written:** `test/migration-safety.spec.ts` scans every file in `drizzle/` for
`DROP COLUMN`, `DROP TABLE`, `RENAME` and `ALTER COLUMN ... TYPE` / `SET NOT NULL`, and fails unless the migration is
declared there with a reason and the deploy it ships in. `drizzle/README.md` points at both, so the next person
writing a migration meets the rule before the column rather than after.

Write migrations that only add: new tables, new nullable columns, new indexes, new enum values. Do not drop or
rename a column, narrow a type, or add a `NOT NULL` without a default in the same change that starts writing it.

The reason is not that old code runs against the new schema. Under the arrangement above the container that
migrates is the container that serves, so old code is already gone. The reason is that the database is shared and
longer-lived than any image: a rollback is a redeploy of a previous image, and that image's code has to still work
against a schema a newer deploy already changed. A destructive migration makes the rollback path impossible exactly
when it is needed most. Destructive changes go in two deploys: one that stops reading the column, and a later one
that drops it once no image in use refers to it.

### The deploy window, measured

> **2026-12-22, the same window again, and now measured from outside.** Deploying `3c5563e` (a background queue,
> no schema change) put the public host on 503 from before 16:02:21Z until 16:04:32Z - at least 2m11s, and the
> trigger ran at 16:01:05Z. The new api process was **already logging at 16:02:39Z**, so most of that window was
> after the application was up: it is the swap and the route, which is what section 7.2 concluded in December from
> the origin-IP probes. Coolify 4.7.13 documents rolling updates for Nixpacks, Railpack, Static, Dockerfile and
> Docker Image applications, and says plainly that they are **not supported for Docker Compose applications** -
> this resource is `build_pack: dockercompose`, so the gap is structural rather than a slow boot. The plan for
> removing it is in "Moving the api to a Docker Image application" below; it is not applied.

Three backend deploys of the same application on the same runner, 2026-12-10, in the order they happened:

| commit | what the compose file said | window |
| --- | --- | --- |
| `a4d5660` | `migrate` service, `api` waits on it | the proxy had no backend from 04:45:46Z until the new api came online at 04:48:14Z: **2m28s** |
| `c8cb7a1` | same, still the old compose | about **86s** from the webhook to the api answering again, with the image already cached |
| `29cc5b4` | migrate in each container's entrypoint | Coolify's record for deployment `2fjwi1cefy4gpq0mdd0gio8z`: `deploy_started_at` 05:20:13Z, `finished_at` 05:20:49Z, **36s**, and the run's own gate confirmed the container was replaced |

End to end from the webhook, `29cc5b4` still took 84s, because Coolify spends the first ~48s queueing and pulling the image before it touches a container. That part is not the compose file's, and no entrypoint change can shorten it. What the change removed is the stretch where the old api was already gone and nothing was listening: that stretch used to be the length of the migration, and it is now the length of one container replacement.

**How to measure the next one.** Start the probe before the merge, not after:

```bash
node scripts/deploy-window-probe.mjs --expect <full 40-char merge sha> --timeout 1200
```

It reads only the public endpoint, so it measures what a browser sees rather than what the container sees. The
number it prints is the one to put in the table above, and the one to quote when the window is being weighed
against the work of removing it.

### Moving the api to a Docker Image application (prepared, not applied)

The only supported way to get Coolify's health-gated swap on this host. Everything here is prepared so that the
person with dashboard access is clicking and copying rather than deciding.

**What changes.** `api` becomes a Docker Image application instead of a service in the compose resource; `worker`
becomes its own resource beside it. The compose resource stays as it is, stopped but **not deleted**, as the
rollback.

**Values, exactly as they go in.**

| Field | Value |
| --- | --- |
| Resource type | Docker Image (not Docker Compose) |
| Image | `ghcr.io/zmarketeer/backend` |
| Tag | `sha-<short>` of the commit being deployed - never `latest` (section 7.1) |
| Port | `3000` |
| Health check | HTTP, path `/health`, port `3000`, expect 200 |
| Domain | `api.oktomart.com`, moved from the compose resource to this one |
| Env | every variable currently on the compose resource, copied verbatim |
| Worker | its own resource, same image and tag, **health check disabled** (it serves no HTTP) |

**Order.** (1) Create the api resource and paste the envs. (2) Create the worker resource. (3) Deploy the api
resource once by hand with the current tag and confirm `/health` answers with that commit - the compose resource is
still serving the domain, so this proves the new resource without moving traffic. (4) Move the domain. (5) Stop the
compose resource's `api` service. (6) Watch one real deploy end to end.

**Rollback.** Move the domain back to the compose resource and start it. Nothing is deleted until the new resource
has served at least one real deploy.

**What a person must do, and what can be done with the API.** Creating the resources, pasting the environment and
moving the domain need the dashboard: the API token in use is scoped to the existing resources and cannot create new
ones or read the server. Reading the envs to copy them, and setting the image tag on each deploy, can be done through
the API.

**What has to change outside Coolify.** The deploy workflow POSTs one fixed webhook for the compose application. With
a Docker Image resource the tag has to move per deploy, so the pipeline has to PATCH the tag before triggering. That
is `.github/workflows/deploy.yml`, which is a workflow file and therefore not a change a lane makes on its own.

### Invitations end at the campaign start

An invitation now expires at the earlier of its window (hours, 48 at most) and 00:00 on the campaign's
`starts_on` in the branch's own zone, so from this deploy a brand cannot invite to a campaign whose start
day has already begun: the API refuses it with `CAMPAIGN_ALREADY_STARTED`, and the portal says so on the
invite panel instead of offering the form.
