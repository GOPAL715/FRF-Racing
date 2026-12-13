# FRF Race — V3.0 upgrade audit (Dec 2026)

Baseline audit mapping the 28-phase V3.0 recommendation onto the shipped
codebase (v2.0.0 + post-release fixes). **Decision rule:** reuse what works;
only build the genuine gaps. The implementation notes below record where a
recommendation is already satisfied, partially satisfied, or deliberately
not taken (with rationale).

## Stage 1 — Engineering foundation

| # | Recommendation | Status | Evidence / decision |
|---|---|---|---|
| 1 | Codebase audit | ✅ this doc | Whole-repo pass during the v2.0 merge; found e.g. the server track-cache list bug (Ice/City online races on Coast geometry — fixed `b7e7b89`). |
| 2 | Split `game.js`, TS interfaces | ◐ incremental | Full split/TypeScript migration rejected as high-risk/low-return for a zero-build client that works. Lite version: pure data extracted to `client/trackdefs.js` (shared `TRACK_DEFS`); JSDoc-typed. Rendering/physics/netcode stay in the one module by design (single-file game loop is deliberate: boot order and shared scratch state matter more than module count here). |
| 3 | Backend separation & contracts | ◐ already structured | `server.js` (HTTP API) vs `race-server.js` (authoritative sim) vs `queue.js`/`store.js` (pluggable backends) is the boundary; auth/matchmaking/leaderboard live in `server.js` handlers + `handler.js` (Vercel mirror). Errors are consistently `{error}` JSON; validation is per-route (placements permutation + anti-cheat sanity bounds, tag/category/shape checks). PgStore wraps `recordRace` in a transaction; pools are configured in `store.js`. A framework split was rejected: two runtimes (Node + Vercel copy) already duplicate intentionally, and the suites pin parity. |
| 4 | DB schema/indexes/migrations | ✅ + backup script | Idempotent `CREATE/ALTER … IF NOT EXISTS` schema migrations in `store.js`; unique indexes on email and `(race_id, player_id)`; dedupe-safe result recording (`recordRace` + verified-result store). Redis holds queues/lobbies/registry (ephemeral) only. Backup/restore: `scripts/backup.ps1` (+ DEPLOY.md runbook). |
| 5 | Lint/format/CI | ✅ lint gate added | `eslint.config.mjs` (`no-undef` errors, unused-var warnings), `npm run lint`, CI step. Syntax checks + 6-suite CI already existed. Branch protection/deploy approvals are GitHub settings (no repo-side artifact); the tag deploy workflow is secret-gated by design. |

## Stage 2 — Core racing experience

| # | Recommendation | Status | Evidence / decision |
|---|---|---|---|
| 6 | Advanced graphics | ◐ done, measured | Instanced barriers/trees/buildings, adaptive pixel-ratio quality, graphics presets, weather lighting. No textures exist to compress (all-procedural). Further fidelity work is deferred: measure-before-optimize — FPS counter + adaptive quality are the instrumentation. |
| 7 | Vehicle physics | ✅ consistent by design | Server fixed 30 Hz authoritative sim; client predicts + reconciles (deadband widens with estimated transit). Identical car physics for every racer incl. both bodies — handling differences between bodies were intentionally rejected (competitive fairness is a stated project rule: "same car for everyone"). |
| 8 | Tracks/environments | ✅ | 6 tracks (incl. ice grip + city buildings), weather variants (rain/dusk/night) affecting grip client+server, checkpoint gates with validated order server-side. |
| 9 | AI opponents | ◐ improved | Lane-following + rubber-banding exists; added bot spacing (followers ease off instead of overlapping) in server + client mirrors. Difficulty selection rejected for online (server-owned field); offline skill spread already varies per bot. |
| 10 | UI/UX | ◐ functional, not redesigned | HUD/menus exist with settings, key rebinding, gamepad, touch wheel, photo mode, reduced-motion. A visual redesign is subjective churn; incremental polish only (e.g. legible score columns, persist last setup). |
| 11 | Audio | ✅ | Layered synth engine (sub/intake/wind/gear), generated reverb, skid/impact/landing SFX, music loop, independent volume sliders, mute. No audio assets to load. |

## Stage 3 — Multiplayer and platform

| # | Recommendation | Status | Evidence / decision |
|---|---|---|---|
| 12 | Production multiplayer | ✅ | Authoritative 30 Hz sim, prediction + interpolation/dead-reckoning, input staleness expiry, oversized-frame refusal, backpressure shedding, reconnect + mid-race join, verified results. Covered by `server/test.js` WS sections. |
| 13 | Matchmaking/lobbies | ✅ (no skill matchmaking) | Public + private code rooms, parties, region pinning, bot-fill solo rule. Skill-based pairing deliberately not implemented: at current population it would starve queues; ranks are display-only (see #20). Ready-states: lobby auto-starts by timer (2 humans → 0.8 s grace, solo → 5 s). |
| 14 | Auth/profiles | ✅ + account deletion | Guest + register/login (scrypt, JWT rotation with `kid`), enforced bearer auth HTTP+WS, profiles/history/leaderboards. Added: self-service account deletion. Password reset by email remains out of scope (no mail infrastructure). |
| 15 | Realtime infra | ✅ | Redis-backed room ownership leases + pub/sub proxying (no sticky sessions), registry, graceful SIGTERM drain, health/readiness probes. Regional hosting templates ready (`fly.toml`, DEPLOY runbook); provisioning awaits the owner's Fly account. |
| 16 | Security/anti-cheat | ✅ | Server-verified placements, sanity bounds, teleport clamp + strikes, per-email login throttle, per-IP guest caps, WS rate limits, sanitized public profiles. |
| 17 | Scalability/observability | ✅ + disconnect metric | Prometheus + Grafana + alerts, heap/RSS/tick/utilization gauges, load/scale/soak drills with capacity signals. Added WS disconnect counter. Distributed tracing not applicable (single-process services; structured logs carry `reqId`). |

## Stage 4 — Progression and competition

| # | Recommendation | Status | Evidence / decision |
|---|---|---|---|
| 18 | Garage/customization | ✅ (no handling split) | 2 bodies, 5 decals, 6 accents, level gates, persisted server-side + locally. Wheel-only customization and per-category handling rejected (identical-car rule). |
| 19 | Career/progression | ✅ | 8-round season vs 5 rivals, points in `frf_career_v1`, XP/levels, achievements. Muscle body is now a level-gated unlock (Lv3) like decals. |
| 20 | Ranked/leaderboards | ◐ lite | Time leaderboards per track+mode exist (verified). Added rank tiers derived from XP level (display-only); full MMR/seasonal divisions rejected until population justifies (see #13). |
| 21 | Tournaments | ◐ local cup | 3-heat local cup bracket with persisted standings exists. Scheduled online tournaments need population + administration tooling beyond current scope; clubs (#22) are the multiplayer-competition substrate. |
| 22 | Track builder/community | ✅ core, ratings n/a | Editor + share codes + online custom races + clubs. Track ratings/moderation rejected: tracks travel as share codes (no hosted UGC surface to moderate). |

## Stage 5 — Optimization and release

| # | Recommendation | Status | Evidence / decision |
|---|---|---|---|
| 23 | Mobile/cross-device | ✅ | Touch wheel + buttons, landscape gate, PWA + SW, responsive HUD. Verified via Edge touch emulation in smoke segments. |
| 24 | Performance engineering | ✅ measured | Zero-alloc frame loop rules, HUD write guards, instancing, adaptive quality, snapshot shedding (30→15 Hz under load), load/soak drills. Binary WS encoding rejected for now: JSON snapshots pass load drills at target scale; revisit if payload profiling demands it. |
| 25 | Testing/QA | ✅ | API suite, Vercel handler tests, PG/Redis store + scale drills, load + soak, full Edge browser smoke (`npm run test:browser`, also manual CI workflow). Disconnect/failure paths covered in-suite (stale inputs, drops, reconnect, shedding). |
| 26 | Production release | ✅ v2.0.0/v3.0 | CI, tag-compatible deploy workflow (secret-gated), Prometheus/Grafana/alerts, drain-safe deploys, closed-beta feedback endpoint live. |

## Stage 6 — Long-term expansion

| # | Recommendation | Status | Evidence / decision |
|---|---|---|---|
| 27 | Cross-platform | ◐ shells ready | Capacitor config + Electron skeleton + docs; same API/accounts across shells by design. Store submission + native builds are account/device work, not code. |
| 28 | Ecosystem | ◐ substrate live | Spectator director cam + telemetry, ghost/TT replays, clubs, daily challenge, cup. Full race-replay recording (snapshot capture/playback) deferred: ghosts already cover the personal-best use-case; spectator + live rooms cover remote viewing. |

## V3.0 batch implemented from this audit

1. ESLint `no-undef` gate in CI (Phase 5)
2. Account deletion endpoint + settings UI (Phase 14)
3. Bot spacing in server + client sims (Phase 9)
4. Muscle body Lv3 unlock (Phase 19)
5. Rank tiers from XP level on leaderboard/profile/stats (Phase 20 lite)
6. WS disconnect metric `frf_ws_disconnects` (Phase 17)
7. Backup script + restore notes (Phase 4)
8. `client/trackdefs.js` extraction (Phase 2 lite)
9. Version bump to 3.0.0 with changelog consolidation
