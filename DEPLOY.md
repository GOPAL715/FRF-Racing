# FRF Race — web launch runbook

The web build is the launch product: static game + Node API + authoritative
WebSocket race server in one zero-dependency process (`server/server.js`).
Persistence is `server/data.json` (players/results) — fine for a first launch;
PostgreSQL/Redis in `docker-compose.yml` are provisioned for the next step.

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
beyond importing the project (see `vercel.json`):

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
**Backups:** the data that matters is `server/data.json` (inside the `api`
container — mount/copy it out on a schedule, or run Option B where it's a
plain file) and the `pgdata`/`caddy_data` volumes. Back up the whole
`docker-compose` project directory + volumes.
**Restart safety:** restarting the API loses in-flight races and ticket queues
(players auto-reconnect to offline fallback for that race) but guest profiles
and results persist in `data.json`.

## Scaling hooks (when traffic grows)

- `/api/v1/metrics` exposes rooms/humans/tickets for alerting and autoscaling
- The race server is per-room in-memory: run multiple API instances behind
  Caddy only after rooms are pinned/shared via Redis (documented next step in
  `README.md`) — a single instance comfortably serves the launch audience
- Move the JSON store to PostgreSQL (schema mirrors `server/server.js`
  records) before multi-instance operation
