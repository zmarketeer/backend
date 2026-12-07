# ZMarketeer — production deployment reference (Coolify / Docker Compose)

Written against the repos as they are on `main` today: `zmarketeer/backend`, `zmarketeer/client-portal`, `zmarketeer/admin`, `zmarketeer/influencer-app`.
Every image name, port, env var, command and endpoint below is taken from the code, not planned.

- Images are published by each repo's `Deploy` workflow to GHCR: `ghcr.io/zmarketeer/<repo>`.
- Tags: `latest` on `main`, and `sha-<short>` for every commit. Pin `sha-…` in production; `latest` only for a first test.
- Every container listens on **3000** internally. Nothing publishes host ports: Coolify's proxy owns routing.

---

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


  # Optional for Phase 1: chat and tickets are switched off in the product, and the backend
  # does not sign Centrifugo tokens yet. Keep it only if you want the socket layer warm.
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
      S3_PUBLIC_BASE_URL: ${S3_PUBLIC_BASE_URL:-}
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
| `S3_PUBLIC_BASE_URL` | api, worker | public object host (R2 custom domain or `r2.dev`); **empty means every read is a signed URL** | chosen | `https://cdn.example.com` |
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
- Uploads go straight from the browser to the bucket: the API only mints a presigned PUT (`POST /v1/brand/uploads/presign`). No screen has a file input yet, so there is nothing to configure today. The day one lands, the R2 bucket needs a CORS policy allowing `PUT` and `GET` with the `Content-Type` header from the portal and admin origins.
- `S3_PUBLIC_BASE_URL` decides how objects are read. Empty: `GET /v1/brand/uploads/download?key=…` returns a signed URL valid for 300 seconds, which is all a private bucket can do. Set: the same endpoint returns the object's public URL from that host, which a screen or an email can hold on to.
- The API calls `app.enableCors()` with no allow-list, so it accepts any origin and no credentials. That is why the portals work with a token in a cookie on the Next server side and a bearer token in the browser.
- `CENTRIFUGO_TOKEN_SECRET` is parsed by the config but not used by the current backend build (chat is Phase 1-out). Set it to keep the service consistent, and expect no chat traffic yet.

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
     - **Demo data (what the current build expects):** run the seed once — `docker compose --profile seed run --rm seed`. It creates `admin@zmarketeer.com` / `Demo12345!` (role `PLATFORM_ADMIN`), 210 influencers, 3 brands, 6 campaigns and 6 branches, and prints a JSON summary. (The demo environment we tested with passes `influencerCount: 240`; the shipped default is 210. To seed 240, run `node -e "import('./dist/db/seed-data.js').then(async m => { const {Pool}=await import('pg'); const {drizzle}=await import('drizzle-orm/node-postgres'); const schema=await import('./dist/db/schema/index.js'); const p=new Pool({connectionString:process.env.DATABASE_URL}); await m.seedDemo(drizzle(p,{schema}),{reset:true,influencerCount:240}); await p.end(); })"` inside the same image.)
     - **Clean production:** run the seed once to get the admin, then change that password immediately through the admin UI/API, and delete the demo rows you do not want. Do not ship the demo password.
6. **`docker compose up -d client-portal admin influencer-app`**
   - Portal healthy when `/login` answers 200; admin the same; app when `/` answers 200.
   - Each app's own healthcheck does exactly that, so `docker compose ps` is the check.
7. **Smoke test through the proxy**: open `https://<portal-domain>/login`, sign in with the brand owner (`owner1@zmarketeer.com` / `Demo12345!` on seeded data), confirm the campaigns list loads — that proves portal → API. Then admin login and the influencers table.

Seed against an already-deployed database (from outside compose):

```bash
docker run --rm -e DATABASE_URL="postgres://USER:PASS@HOST:5432/DB" \
  ghcr.io/zmarketeer/backend:sha-xxxxxxx node dist/db/seed.js
```

---

## 4. Coolify specifics

**Pull from GHCR, do not build in Coolify.** Reasons: the workflow already builds and pushes multi-arch images with lint, typecheck, unit tests and the Next/Expo build passing first, so a green `Deploy` run is the gate; Coolify building the same Dockerfile again doubles the build time, needs the build args repeated in its UI, and gives two places for the image to differ. Pulling also makes rollback a tag change.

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
4. **Uploads fail with a 500 while everything else works.** Either the R2 bucket does not exist, or the keys are wrong, or `S3_ENDPOINT` still points at a retired storage container. Fix: confirm the four `S3_*` values on the api service, and that the endpoint is the R2 account endpoint with `S3_FORCE_PATH_STYLE=true`. A presign succeeds without touching the bucket, so a bad bucket name only shows up on the upload itself.
5. **Admin loads but every page redirects to `/login`.** The admin cookie is set by the Next server calling the API; if the API is unreachable from the admin container (wrong `API_URL`, or the DNS name does not resolve inside the compose network), `requireAdmin()` redirects instead of erroring. Fix: `docker compose exec admin node -e "fetch(process.env.API_URL+'/health').then(r=>console.log(r.status))"`.

Two smaller ones worth knowing: `HOSTNAME` left unset in the Next standalone image binds to a container-internal name and the healthcheck fails; and `influencer-app` needs `PORT=3000` explicitly if the platform injects its own `PORT`.
