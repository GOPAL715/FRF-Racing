# FRF Race — web launch runbook

Current release: **2.0.0** (see CHANGELOG.md). Tag releases as `v2.0.0` —
the deploy workflow triggers on `v*` tags.

The web build is the launch product: static game + Node API + authoritative
WebSocket race server in one process (`server/server.js`).
Persistence is pluggable: `server/data.json` + in-memory matchmaking by
default, or PostgreSQL (players/results) + Redis (matchmaking queue) when
`DATABASE_URL`/`REDIS_URL` are set — `docker-compose.yml` wires both in.
See `server/store.js` / `server/queue.js`; verify with `npm run test:store`.

## Option A — Docker (recommended, includes HTTPS)

```powershell
cp .env.example .env     # set DOMAIN, ACME_EMAIL, POSTGRES_PASSWORD
# point your domain's DNS A/AAAA record at this host (ports 80/443 open)
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Caddy (see `Caddyfile`) obtains/renews the TLS certificate automatically and
proxies HTTP + WebSocket (`wss://`) to the API. Verify:

```powershell
curl https://YOUR-DOMAIN/api/v1/health     # {"ok":true,...}
curl https://YOUR-DOMAIN/api/v1/metrics    # uptime, rooms, humans online
```

Then open `https://YOUR-DOMAIN` and play a race.

## Option C — Vercel (no domain needed, *.vercel.app URL)

The static game + serverless API (`api/`) deploy to Vercel with zero config
beyond importing the project (see `vercel.json`). Note: all API routes live
in ONE function (`api/index.js`, dispatched by `vercel.json` rewrites) —
per-route files exceed the Hobby plan's 12-function deployment cap, and
`[...path]` catch-alls only matched a single segment with this builder.

1. Push this folder to a GitHub repo, then in the Vercel dashboard choose
   **Add New → Project → Import** your repo (Framework Preset: *Other*).
   Or from this folder: `npx vercel deploy --prod` (browser login, no install).
2. Deploy. You get `https://<project>.vercel.app` with HTTPS included.
3. **Recommended:** Vercel dashboard → **Storage → Create Database → Redis**
   (Upstash free tier) and attach it to the project. It injects
   `KV_REST_API_URL` / `KV_REST_API_TOKEN`, which `api/_lib/store.js` uses
   automatically so accounts/results persist. Without it the API falls back
   to per-instance memory — fine for a quick test, but guests/history can
   vanish when instances recycle.

**Realtime races on Vercel:** Vercel serverless functions cannot hold the
persistent WebSocket connection the authoritative race server needs, so on
Vercel the client detects `*.vercel.app`, skips the race socket, and races
offline against bots (matchmaking, profiles and results still work via the
serverless API). To enable true online races later, run the Node deployment
(Option A/B) anywhere persistent (a small VPS / Fly.io / Render) and set
`localStorage.setItem('frf_ws_url', 'wss://YOUR-RACE-HOST/race')` in the
browser console — the client will connect there using the Vercel lobby's raceId.

## Option B — Node directly (plain HTTP, dev/simple hosts)

```powershell
npm test                 # API + verified-results + WebSocket suite
node server/server.js    # http://localhost:3000 (PORT env to change)
```

Put it behind your own TLS terminator (hosting platforms usually provide this).

## Before you announce launch

- [ ] Replace the placeholder contacts in `privacy.html` / `terms.html`
      (`privacy@YOUR-DOMAIN.example`, `support@YOUR-DOMAIN.example`)
- [ ] Set a real `POSTGRES_PASSWORD` in `.env` (never commit `.env`)
- [ ] Play ~10 races solo and paired; check `/api/v1/metrics` under load
- [ ] Confirm the domain serves `privacy.html` and `terms.html`

## Day-to-day operations

```powershell
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps      # status
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f api caddy
curl https://YOUR-DOMAIN/api/v1/metrics                                  # live counters
```

**Update:** `git pull` then `docker compose ... up -d --build`.
**Rollback:** `git checkout <previous-tag>` then rebuild as above.
**Backups:** `scripts/backup.ps1` writes a timestamped copy (JSON file copy in
JSON mode, `pg_dump` when `DATABASE_URL` is set) to `backups/` with restore
instructions in its header. Manually: JSON mode is `server/data.json`
(inside the `api` container —
mount/copy it out on a schedule, or run Option B where it's a plain file).
PostgreSQL mode (compose default): `pg_dump` the `frf_race` database (or back
up the `pgdata` volume). Either way also back up `caddy_data` and the whole
`docker-compose` project directory.
**Restart safety:** restarting the API loses in-flight races and ticket queues
(players auto-reconnect to offline fallback for that race; with Redis the
queue survives via ticket TTLs) but guest profiles and results persist
(`data.json` or PostgreSQL).
**CI/CD:** `.github/workflows/deploy.yml` runs the full suite on every
`v*` tag push (or manual dispatch) and deploys to Vercel production when
the `VERCEL_TOKEN`/`VERCEL_ORG_ID`/`VERCEL_PROJECT_ID` secrets are set —
inert until then.
**Status probe:** `GET /api/v1/status` (public, no auth) returns
`{status, service, version, uptimeSec, tickRate, ts}` for status pages.
**Log level:** `LOG_LEVEL=error|warn|info|debug` gates the structured
access log (default `info`; 5xx responses still log at `error`).

## Scaling hooks (when traffic grows)

- `/api/v1/metrics` (JSON) and `/api/v1/metrics/prometheus` (or
  `?format=prometheus`) expose rooms/humans/tickets/utilization for alerting
  and autoscaling; `/api/v1/ready` is the load-balancer readiness probe
  (503 unless the store and matchmaking backend both answer)
- Grafana: import `grafana/frf-race-dashboard.json` (Dashboards → New →
  Import) against a Prometheus datasource scraping each instance's
  `/api/v1/metrics/prometheus` — panels for humans/rooms/tickets/utilization,
  tick duration, rooms-by-instance and race throughput, with instance+region
  template variables. All dashboard queries are cross-checked against the
  live exposition (every `frf_*` series it references is emitted)
- Local observability stack (optional profile):
  `docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile observability up -d`
  adds Prometheus (:9090, config in `prometheus/prometheus.yml`, alerts in
  `prometheus/alerts.yml` — queue backlog / high utilization / tick
  saturation) and Grafana (:3001, `admin`/`admin` dev default — change it)
  with the dashboard + Prometheus datasource auto-provisioned. Verified
  end-to-end: target `up`, `frf_*` series flowing, rules group loaded,
  dashboard served at uid `frf-race`
- With `DATABASE_URL` + `REDIS_URL` set, multiple API instances already share
  players/results (PostgreSQL) and the matchmaking queue/lobbies (Redis,
  leader-elected matcher) — plain API traffic (auth, tickets, profiles,
  results) can load-balance freely
- Race *rooms* simulate on one owner instance (`server/race-server.js`):
  the first instance to claim the `raceId` in Redis owns it; WebSocket
  clients landing on any other instance are proxied over Redis pub/sub
  (inputs → owner, snapshots/broadcasts → client), so with Redis there are
  **no sticky sessions** — verified results also live in the shared store,
  so results POSTs verify anywhere (`server/test-store.js` races clients
  from two instances in one room, and proves A-race → B-verify). Caddy
  active-health-checks `/api/v1/ready` (10 s interval; 3 fails → dropped),
  so draining/scaled instances rotate cleanly — scale with
  `docker compose up -d --scale api=N` (see `docker-compose.scale.yml`;
  Docker DNS round-robins `api`, Caddy re-resolves periodically so short
  windows may skew to one instance — verified with a live 2-instance boot
  behind Caddy: both healthy, TLS and `/api/v1/health` serving).
  Owner leases are short-TTL and refreshed while alive (90 s); if the owner dies
  mid-race, proxies detect relay silence within ~6 s and disconnect (the
  client's normal reconnect/offline fallback takes over), and the next join
  after lease expiry becomes a new owner with a fresh room. A single
  instance comfortably serves the
  launch audience

## Regional + autoscaling

Set per instance: `RACE_REGION=eu|us|asia` and optionally
`REGION_HOSTS={"eu":"wss://race-eu.example.com/race",...}` (plus
`MAX_HUMANS_PER_INSTANCE`, default 64).

- Players pick a region in the menu (`auto` adopts the matching instance's
  region, so auto players join that region's pool instead of a separate one).
  An instance with `RACE_REGION` set only matches tickets for its own (or
  advertised) regions — other regions' queues are left for their instances;
  a regionless instance matches everything (single-instance/dev mode).
- If the ticket's region has an advertised host in `REGION_HOSTS`, the
  ticket's `server.host` points there and the client races on that region's
  instance; otherwise it races on the matching instance. Rooms register in
  Redis (`roomsByInstance` in `/api/v1/metrics`), so any instance can see
  where races live.
- **Scale out** when `ticketsQueued > 0` persists (~10 s) or any instance's
  `utilization` (humans/capacity) stays > ~0.7. **Scale in** by SIGTERM:
  the process drains — new rooms/joins are refused, HTTP stops accepting,
  but live rooms keep simulating for up to 10 s before stores close and the
  process exits 0 (verified in Docker mid-race); races still running after
  the window end and their clients fall back to offline — prefer draining
  instances whose `registeredRooms`/`raceRooms` are 0 (or accept the cut).
  With Redis the matchmaking queue survives instance churn (ticket TTLs).
  Built-in pressure relief: when tick batches exceed ~20 ms EWMA the server
  sheds snapshot broadcasts to 15 Hz (`frf_snapshot_every=2`, sim stays
  30 Hz, clients interpolate) and recovers automatically when load drops.

### Provisioning real regional hosts (template — account still required)

`fly.toml` at the repo root is a ready-to-deploy Fly.io template (Dockerfile
build, `/api/v1/health` checks, SIGTERM drain, machines that never
scale-to-zero). To go live:

```powershell
fly apps create frf-race
fly regions add fra maa                 # home region is `primary_region` in fly.toml
fly secrets set DATABASE_URL=... REDIS_URL=... AUTH_SECRET=...
fly secrets set REGION_HOSTS='{"us":"wss://frf-race.fly.dev/race","eu":"wss://frf-race.fly.dev/race","asia":"wss://frf-race.fly.dev/race"}'
fly deploy
```

- One machine per region with its own `RACE_REGION` (`fly scale count` per
  region, or `fly machine run --region <code> -e RACE_REGION=<name>`), all
  sharing the same PostgreSQL/Redis (managed Postgres/Upstash URLs work as
  the secrets above) and the same `AUTH_SECRET`.
- Verify: `curl https://frf-race.fly.dev/api/v1/metrics` per region —
  `roomsByInstance`/`region` must attribute rooms to the right instances;
  then race from two regions and confirm the ticket pins each client to its
  home region's host.
- VPS alternative: the existing Docker route (Option A + `Caddyfile` +
  `docker-compose.prod.yml`) per region with DNS A records per region and
  the same `REGION_HOSTS` JSON pointing at `wss://race-<region>.…/race`.
