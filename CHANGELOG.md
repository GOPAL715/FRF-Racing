# Changelog

All notable changes to FRF Race. Dates use the development timeline (Dec 2026).

## 1.0.0 — 2026-12-12

First complete release: playable offline **and** real online racing, from
matchmaking to verified results, scalable to multiple instances.

### Added — gameplay
- 4 tracks (Coast Circuit, Canyon GP, Forest Ring, Harbor GP), 5 modes
  (Circuit, Sprint, Stunt Show, Obstacle Survival, Time Trial)
- Boost/Shield/Grip pickups, checkpoints with +2s reset penalty, barriers,
  run-off, ramps/jumps, rubber-band AI (solo = player + 5 bots)
- Time Trial: best total + best lap per track/laps (on-device), translucent
  ghost of your best run — also for offline races
- Spectator joins for full/live rooms, mid-race join sync, daily challenge
  preset, per-track leaderboard (menu pager), finish-line confetti, animated
  HUD/menus (reduced-motion aware), touch controls, settings modal

### Added — multiplayer & server
- Authoritative WebSocket race server (30 Hz fixed-step accumulator ticking,
  true rate even on coarse OS timers), client prediction + reconciliation,
  snapshot interpolation buffer + dead reckoning
- Matchmaking: humans-only multiplayer races, solo bot-fill, per-region
  matcher leaders, shared Redis queue; rooms claim ownership in Redis and
  proxy cross-instance over pub/sub (no sticky sessions), with 90 s leases,
  owner-death watchdog and graceful SIGTERM drain
- Server-verified results: placements recorded from the race server
  (auto-recorded at finish, deduped against client submission), stored
  shared across instances
- Auth: guest tokens enforced on HTTP (401/403) and WS joins; optional
  HS256 JWTs with expiry (`AUTH_SECRET`) + refresh/rotation
  (`POST /auth/refresh`, 10-min grace for JWTs)
- Persistence: PostgreSQL (players/results/leaderboard/verified results)
  and Redis (queue/lobbies/registry/relay) via env-gated stores; JSON-file
  + in-memory zero-dependency defaults
- Ops: `/health`, `/ready`, JSON + Prometheus metrics, tick-duration and
  snapshot-shedding signals, structured request logging, admission limits
  (8 humans/room, rooms/instance, guest/join/message rate limits, WS
  backpressure, oversized-frame refusal)
- Deployment: Docker + Caddy (automatic HTTPS, health-checked round-robin),
  Vercel serverless API, horizontal scale-out verified live, Prometheus +
  Grafana observability profile with alerts and a provisioned dashboard
- Developer automation: sync-first cycle runner with roadmap + verify
  gates (`automation/automation.mjs`), guest/load/scale/store test suites

### Changed
- Results placements capped at 64 entries (validation hardening)

### Known limitations
- Unity port is scripts/docs only (no editor scene yet)
- Legal pages use placeholder contacts until a launch domain is set
- Regional hosting beyond per-region config requires real hosts to provision
