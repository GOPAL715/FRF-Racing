# Changelog

All notable changes to FRF Race. Dates use the development timeline (Dec 2026).

## 3.0.0 — 2026-12-13

Engineering-hardening and progression release built from the V3 audit
(`docs/AUDIT-V3.md` maps all 28 roadmap recommendations to shipped code).

### Added
- Self-service account deletion: `DELETE /api/v1/players/{id}` (self-auth,
  club cleanup with leadership passing, token invalidation) on all backends
  + Settings danger-zone button with two-click confirm
- XP rank tiers (Bronze → Legend) on leaderboards, club boards, and stats
- Muscle car body is now a Level 3 garage unlock (equipped cars grandfathered)
- `frf_ws_disconnects` Prometheus gauge + heap/RSS Grafana panels
- `scripts/backup.ps1` timestamped backups (pg_dump or JSON copy) + restore runbook
- ESLint `no-undef` gate (`npm run lint`, in CI)
- Manual `browser-smoke` GitHub workflow (Windows runner, cached Edge profile)
- Last race setup (mode/track/weather/laps) persists across sessions

### Changed
- Daily challenge pool now includes Elimination, Drift King, and Pursuit
- Bots ease off behind the car ahead instead of overlapping (server + client)
- Pursuit survival score shown in the results table
- Stats panel fetches per-track bests in parallel
- Track/car data extracted to `client/trackdefs.js` (parity-verified vs server)

### Fixed
- Online Ice/City GP races simulated on Coast geometry server-side
  (race-server track lists now derive from `TRACK_DEFS`); WS regression test
- Vercel anti-cheat sanity bounds now include City GP track length

## 2.0.0 — 2026-12-13

Public launch release: the 1.1.0 game plus the hardening/content batch
(Phases 16–24, one branch per phase, merged together).

### Added
- Analog touch steering wheel + small-landscape responsive HUD for mobile
- Layered engine audio (sub/intake/wind/gear-blip layers), generated reverb,
  and per-bus volume sliders (engine/music/SFX) in Settings
- Player search API: `GET /api/v1/players/search?q=` (name-prefix, all stores)
- Public status probe: `GET /api/v1/status` (no auth) on Node + Vercel
- Beta feedback: `POST /api/v1/feedback` + menu panel (bug/feature/balance
  categories, optional 1–5 rating; JSON file, PostgreSQL table, Redis list)
- FPS counter toggle in Settings (throttled HUD writes); server heap/RSS
  gauges (`frf_heap_*_bytes`, `frf_rss_bytes`)
- `LOG_LEVEL` gating for structured access logs (5xx stays at error)
- Test tooling: `npm run test:all` (full suite), `test:soak` (room churn +
  heap-bound stability), `test:browser` (committed Edge headless smoke,
  `test/browser-smoke.mjs`)
- GitHub issue templates (bug report / feature request)
- Tag-triggered deploy workflow (`.github/workflows/deploy.yml`): runs the
  suite on `v*` tags and deploys to Vercel when secrets are configured

### Security / anti-cheat
- Result sanity bounds: unverified claims that beat physics (track length at
  a capped pace) are rejected on Node + Vercel
- Teleport detection in the authoritative sim: impossible per-tick progress
  jumps are clamped and recorded as strikes
- Per-email login/register throttling (credential-stuffing brake)
- Sanitized `GET /api/v1/players/{id}/public` profile (no email/token)

### Performance
- CDN `preconnect` for the three.js CDN; standings-box visibility writes
  guarded in the HUD loop; docker-compose API healthcheck; Dockerfile now
  ships `sw.js`
- `apiFetch` timeout 2.5 s → 6 s with a one-time retry on auth paths (cold
  service-worker first-load latency); countdown timer is wall-clock

## 1.1.0 — 2026-12-12

Second feature release, built as a phase batch (one branch per phase,
merged together). Everything from 1.0.0 carries over.

### Added
- Leaderboard mode filter: `GET /api/v1/leaderboard?trackId=coast&mode=sprint`
  (validated against circuit/sprint/stunt/survival/elimination/timetrial;
  response echoes the active `mode`, null when unfiltered) — all stores
  (JSON, PostgreSQL, Vercel in-memory/Redis)
- Named accounts: register/login with scrypt-hashed passwords, account
  tokens on both backends, plus login/register client UI
- Private rooms with join codes (matchmaker groups coded tickets, no
  bot-fill for coded rooms; create/join UI)
- Per-track atmosphere palettes (sky/fog/ground/sun per circuit: Coast
  bright default, Canyon golden hour, Forest softer green, Harbor dusk)
- Synth SFX pack (WebAudio, no assets): skid loop, barrier/impact thuds,
  landing burst
- Metrics by track: `frf_rooms_by_track` + `frf_races_by_track` Prometheus
  series and Grafana dashboard panels
- JWT key rotation: `kid`-tagged tokens, previous-secret verify grace via
  `AUTH_SECRET_PREVIOUS`/`AUTH_KID_PREVIOUS`
- Spectator follow: Tab cycles the followed racer while spectating
- Time Trial checkpoint split deltas vs ghost pace (green/red banner)
- Committed Vercel handler tests (opaque + JWT modes) wired into CI
- Dotnet skeleton parity: leaderboard/version/PATCH endpoints, placements cap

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
