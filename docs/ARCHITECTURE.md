# FRF Race — architecture

One codebase, three runtimes, one contract. The web client is the reference
implementation; the Node server, Vercel API, Electron/Capacitor shells and
the Unity scripts all speak the same HTTP + WebSocket protocol.

## Components

```
Browser / Electron / Capacitor WebView          (index.html, game.js, client/)
        │  HTTPS (REST)                │  WSS (race sim)
        ▼                              ▼
┌───────────────────┐        ┌──────────────────────────────┐
│ API server        │        │ Race server (in-process)     │
│ server/server.js  │◄──────►│ server/race-server.js        │
│ api/ (Vercel fn)  │ rooms  │ 30 Hz authoritative rooms,   │
└─────────┬─────────┘        │ snapshots, verified results  │
          │                  └──────────────┬───────────────┘
          ▼                                 ▼
  PostgreSQL (players/results/      Redis (queue, lobbies, room
  clubs/feedback/verified)          registry, ownership leases,
                                    relay pub/sub)
          ▲
  JSON file fallback (zero-dep default) — same interfaces in server/store.js
```

## Race flow

1. Client signs in (guest or account) → bearer token (opaque, or HS256 JWT
   when `AUTH_SECRET` is set, with `kid` rotation grace).
2. Matchmaking ticket (mode/track/weather/region, optional party/private
   code) → matcher pairs humans (solo fills with 5 bots; multiplayer is
   humans-only, never bots) → lobby with `server.host` pinning the client
   to the race instance.
3. WS join → server validates token, joins/creates the room. First claimer
   in Redis owns the simulation; other instances proxy over pub/sub.
4. 30 Hz fixed-step sim: countdown → racing → finished. Clients send
   inputs only (stale inputs expire after ~0.7 s); snapshots carry velocity
   for interpolation/dead reckoning; own-car prediction reconciles with a
   lag-widened deadband. Tick saturation sheds snapshots to 15 Hz.
5. Server computes placements (including drift/pursuit scoring), stores a
   verified result keyed by raceId, and the API records *those* placements
   — client-claimed finishes are sanity-bounded (track length at capped
   pace, stunt-score rate) and otherwise ignored for verified races.

## Data stores (env-gated)

| Backend | `DATABASE_URL` | `REDIS_URL` | Used for |
|---|---|---|---|
| PostgreSQL (`PgStore`) | set | — | players, races, feedback, clubs, verified results |
| Redis (REST on Vercel / `ioredis` on Node) | — | set | matchmaking queue, lobbies, parties, room registry + relay |
| JSON file + memory (`JsonStore`/`MemoryBackend`) | unset | unset | zero-dependency dev/default mode |

Interfaces live in `server/store.js` and `server/queue.js`; the Vercel
function mirrors them in `api/_lib/` (single function, path-segment
dispatcher in `api/index.js` — hobby-plan function cap).

## Track geometry parity

`client/trackdefs.js` and `server/track.js` carry identical control points;
the server ports three.js Catmull-Rom sampling (600 spaced samples) so the
authoritative sim and every client race the same circuit. Custom tracks are
validated identically (`validateTrackPoints`) on both sides.

## Deployment shapes

- **Single process (default):** `node server/server.js` serves static game +
  API + race server; JSON store if no env is set. Docker/Caddy adds HTTPS.
- **Scaled:** multiple API/race instances share PostgreSQL + Redis; rooms
  are owned via Redis leases and proxied cross-instance (no sticky
  sessions); SIGTERM drains gracefully.
- **Vercel:** API-only serverless function; realtime races need the external
  race host (clients fall back to offline-vs-bots when it is unreachable).
- **Fly.io template:** `fly.toml` + DEPLOY.md regional runbook.

## Observability

`/api/v1/metrics` (JSON + Prometheus exposition): players, rooms by
instance/track, queue depth, utilization, tick EWMA, heap/RSS, WS
disconnects. Structured JSON access logs with `reqId` (`LOG_LEVEL` gated).
Grafana dashboard + alert rules under `grafana/`, `prometheus/`.

## Testing

`npm run test:all` = API suite (`server/test.js`), Vercel handler tests
(opaque + JWT child), PostgreSQL/Redis multi-instance suite, cross-instance
scale drill, load smoke (tick-rate under concurrency), soak (room churn +
heap bound). `npm run test:browser` = full Edge headless client smoke
(`test/browser-smoke.mjs`, skips cleanly without Edge). CI runs the suites
on every push; the browser smoke is manual/weekly (`.github/workflows/`).
