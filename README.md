# FRF Race

**Version 3.0.0** — see [CHANGELOG.md](CHANGELOG.md). Play it at
https://frf-race.vercel.app.

A 3D arcade racer: **one identical car model for everyone — you pick the color.**
Solo races are you + 5 bots; online races contain **only the connected humans**
(if 3 friends connect, it's a 3-car race — never bots). Five tracks (Coast
Circuit, Canyon GP, Forest Ring, Harbor GP, Glacier GP on ice) with jumps, booster pickups, driftable corners,
run-off areas and barriers, checkpoint resets, and a lobby → matchmaking →
race → results flow backed by HTTP APIs (real-time driving goes over the
multiplayer connection, never HTTP).

## Play it now (web prototype)

No install beyond Node (only used to serve files + run the API):

```powershell
node server/server.js     # API + game on http://localhost:3000
npm test                  # API smoke test (guest → ticket → lobby → results)
```

Serve it over HTTP (browsers block ES-module/CDN imports from `file://`):
`node server/server.js` above, any static server, or Docker —
`docker compose up --build` (game + API on :3000 with PostgreSQL/Redis
wired in via `DATABASE_URL`/`REDIS_URL`; plain `node server/server.js`
needs neither and uses the JSON-file store).
With no API running, the game falls back to a local practice lobby with
7 rival drivers — same field, same race.

<p align="center">
  <img src="docs/img/menu.png" width="32%" alt="FRF Race main menu">
  <img src="docs/img/race.png" width="32%" alt="Online race with HUD and minimap">
  <img src="docs/img/timetrial.png" width="32%" alt="Time Trial with lap timer">
</p>

| Folder | What it is |
|---|---|
| `index.html`, `style.css`, `game.js` | Playable 3D prototype (three.js): track, physics, AI field, HUD, menus, results, touch controls |
| `server/` | Node API + static server + **WebSocket race server** (`race-server.js`, authoritative 30 ticks/s) + pluggable persistence (`store.js` JSON/PostgreSQL, `queue.js` memory/Redis); `node server/test.js` verifies the full flow incl. pairing and live race sync, `npm run test:store` the multi-instance PG/Redis wiring |
| `backend/dotnet/` | ASP.NET Core (.NET 8) skeleton with the identical REST contract (needs .NET SDK) |
| `unity/` | Unity/C# port: `CarController`, `RaceManager`, checkpoints, pickups, camera, backend client + setup guide |

## Gameplay in this build

- **Modes:** Circuit (1/2/3/5 laps) · Sprint (1 lap) · Stunt Show (airtime +
  drift score) · Obstacle Survival (cone obstacles; shields smash through) ·
  Elimination (lowest racer out every 20 s, last standing wins) ·
  Drift King (90 s heat, most drift score wins) ·
  Time Trial (solo vs your best time per track/laps, stored on-device;
  local-only — no matchmaking or race server)
- **Tracks:** Coast Circuit · Canyon GP · Forest Ring · Harbor GP · Glacier GP
  (ice grip) — grouped players race the same track
- **Boosters:** ⚡ Boost (3 s speed) · 🛡 Shield (6 s, negates run-off slowdown
  and obstacle hits) · 🎯 Grip (6 s handling) — pads respawn after 8 s
- **Track:** closed circuit, start gantry, 7 checkpoint gates, 2 launch ramps,
  red/white barriers, run-off aprons, grandstand and scenery
- **Recovery:** get pushed off or stuck → **R** resets to your last checkpoint
  with a **+2 s penalty**; barriers keep you in the world
- **Race flow:** name + color → Find Race (guest sign-in → matchmaking ticket →
  8-driver lobby) → 3-2-1-GO countdown → live position/lap/time/minimap →
  results table → saved to your profile/history when the API is running

**Controls:** `WASD`/arrows drive · `SPACE` drift · `R` reset · `C` camera ·
`P`/`Esc` pause · `M` mute. Touch controls appear on mobile.

**Feedback & balance:** beta testers send feedback from the menu's
💬 Feedback panel (`POST /api/v1/feedback`, categories bug/feature/balance).
Balance numbers are intentionally unchanged until beta data arrives — the
load drills (`npm run test:load`, `test:scale`, `test:soak`) verify the
server holds 30 Hz ticks under concurrent rooms, but gameplay tuning
(pickup durations, bot skill spread, penalties) waits for real player
reports rather than blind tweaks.

**Performance & smoothness (web client):** the frame loop allocates nothing
(scalar physics, reused scratch vectors, in-place standings sort), DOM refs
are cached at boot and HUD text is written only when a value changes, the
minimap track outline is pre-rendered once per track, scenery/barriers are
drawn as instanced meshes, and the renderer steps its pixel ratio down
automatically if sustained FPS sags (check `__frfDebug().perf` in the
console). Animations (menu/results entrances, countdown/banner pops, boost
vignette + FOV kick, impact camera shake, pickup bursts) are
transform/opacity-only and respect `prefers-reduced-motion`.

## Multiplayer architecture (implemented in the web build)

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the component map,
race flow, and store/deployment matrix.

```
Client ──HTTP──▶ API (auth · matchmaking · lobbies · results · profiles) ──▶ PostgreSQL / Redis (prod)
   │                    │
   └── WebSocket ───────▼──▶ Race server (authoritative, 30 ticks/s)  ws://<api-host>/race
                              simulates every car, validates inputs/pickups/resets/finishes
```

<img src="docs/architecture.svg" alt="FRF Race system architecture" width="100%">

1. Guest sign-in (`POST /api/v1/auth/guest`) → token. The token is **enforced**:
   every endpoint except sign-in/health/metrics requires
   `Authorization: Bearer <token>` (401 missing/invalid), mutating/personal
   endpoints require it to belong to the acting player (403 otherwise), and
   the race server rejects WS joins whose token doesn't match the claimed
   `playerId` — in both the Node and Vercel handlers. With `AUTH_SECRET` set
   (same on every instance) tokens are signed HS256 JWTs with enforced
   expiry (`TOKEN_TTL_SEC`, default 3600) validated statelessly (with `kid`
   key rotation: `AUTH_SECRET_PREVIOUS`/`AUTH_KID_PREVIOUS` keep verifying
   old tokens during rollover); unset, they
   are opaque random tokens validated against the store (`server/auth.js`).
   `POST /api/v1/auth/refresh` (Bearer = current token) rotates opaque tokens
   (old one dies) or re-issues JWTs within a 10-minute post-expiry grace
   window; the web client refreshes transparently once on any 401. The web
   client also reuses its stored guest identity across sessions (validated
   via `GET profile`, name/color edits synced via `PATCH profile`), so
   races/wins/history accumulate — shown in the menu profile box.
2. Matchmaking ticket with region + mode + track (`POST /api/v1/matchmaking/tickets`, poll GET).
   The queue **gathers real players into one lobby/race** (same mode/region/track):
   3+ match immediately, 2 match after a 2.5 s grace window — **multiplayer races
   contain only those humans, never bots**. A solo ticket fills with 5 bots after ~6 s.
3. Lobby + race-server connection details (`GET /api/v1/lobbies/{id}`, ticket poll)
4. Client connects to `/race`, sends `{type:'join', raceId, playerId, slot, laps, …}`.
   The server runs the countdown, simulates humans + bot field at 30 Hz from client
   inputs (`{type:'input', gas, brake, left, right, drift}` — plus `{type:'reset'}`),
   and broadcasts snapshots. Clients predict their own car with identical physics and
   reconcile against the authoritative copy; everyone else renders from snapshots.
5. Server determines finish order; the client submits results
   (`POST /api/v1/races/{raceId}/results`) and the API stores them.
6. **Reconnects:** if the socket drops mid-race, the client keeps predicting
   locally and retries the same room (server keeps the racer's slot/progress,
   clears stale inputs so the car coasts). On rejoin the client blends back to
   the authoritative position; if the room is gone it falls back to offline bots.
   Simulated lag for testing: append `?lag=200` to the URL (delays inputs and
   snapshots by 200 ms each way; reconciliation thresholds scale accordingly,
   remote cars dead-reckon from snapshot velocity, and on the server an input
   stops being trusted ~0.7 s after receipt so a stalled client coasts).

**Try real multiplayer:** run `node server/server.js`, open the game in **two
browser windows/profiles**, pick the same mode, and press **FIND RACE** in both
within a few seconds — you race each other (+ bots to fill 8). If the race
server is unreachable, the game silently falls back to the offline race.

The Unity build mirrors this exactly (see `unity/README.md`): server-side
`CarController.Drive` consumes network inputs at 30–60 ticks/s, clients
interpolate remote cars.

## API endpoints

```
POST   /api/v1/auth/guest
POST   /api/v1/matchmaking/tickets
GET    /api/v1/matchmaking/tickets/{ticketId}     DELETE …/tickets/{ticketId}
GET    /api/v1/lobbies/{lobbyId}
POST   /api/v1/races/{raceId}/results
GET    /api/v1/players/{playerId}/profile
GET    /api/v1/players/{playerId}/race-history
GET    /api/v1/leaderboard?trackId=coast&limit=10   (best time per player; results carry trackId)
GET    /api/v1/health
GET    /api/v1/version                                 (package version + commit when GIT_SHA set)
GET    /api/v1/ready                                  (store + matchmaking checks)
GET    /api/v1/metrics                                (?format=prometheus for text exposition)
POST   /api/v1/feedback                               (auth; {category, message, rating?} beta feedback)
GET    /api/v1/status                                 (public; {status, service, version, uptimeSec, ts})
GET    /api/v1/players/search?q=&limit=               (auth; name-prefix player search)
GET    /api/v1/players/{playerId}/public              (auth; sanitized profile — no email/token)
POST   /api/v1/clubs                                  (auth; {name, tag} — tag 2-4 letters, unique)
GET    /api/v1/clubs (?tag=XXX)                       (auth; browse list or one club by tag)
GET    /api/v1/clubs/{clubId}                         (auth; club with enriched members)
POST   /api/v1/clubs/{clubId}/join|leave              (auth; leadership passes on leader leave)
GET    /api/v1/clubs/{clubId}/leaderboard?trackId=    (auth; member best times on a track)
```

Both backends validate result placements (must be a 1..n permutation with
positive times) — the server never trusts a client's claimed finish order.

## Automation loop

Development cycles run through `automation/automation.mjs` (roadmap in
`automation/roadmap.json`). **Branch-first rule (2026-12-13): every piece of
work starts on a fresh `feat/<name>` branch cut from up-to-date `main`** —
commits land there, are verified, pushed, and only then merged to `main`;
no new work is committed directly to `main`. Every cycle starts by **syncing first**
(`fetch` + `pull --ff-only`, then `push` of queued commits), and **stops
and asks** whenever sync fails or the next item needs your input — nothing
is force-pushed, rebased or discarded automatically.

```powershell
npm run automation -- status   # roadmap + git ahead/behind
npm run automation -- sync     # pull/push gate only
npm run automation -- next     # sync, then pick the next item (asks first if it needs input)
npm run automation -- done <id> # run the item's verify commands, mark done on success
npm run automation -- branch <id>  # sync, then create/checkout feat/<id> for a phase
npm run automation -- land <id>    # verify, commit, push feat/<id>, back to main (merge manually)
npm run automation -- batch-status # phases + their feat branches at a glance
```

## Status & next steps

Done: playable offline racing **and** real online races (authoritative
WebSocket race server, lobby pairing, bot fill, reconnect handling,
**server-verified results** — the API stores the race server's placements, not
client claims, auto-recorded server-side at finish and deduped (raceId,
playerId) against the client's submission), verified end-to-end with two browser clients racing each
other. The web build is launch-ready: see **DEPLOY.md** (Docker + automatic
HTTPS via Caddy, metrics endpoint, privacy/terms pages). Bot pace was tuned
down (skills 21.5–26.7 m/s, ~32–35 s sprint laps) so a clean human lap is
competitive; rubber-banding keeps the pack close.

Latency hardening (④) is done: the race server expires inputs ~0.7 s after
receipt (a stalled/half-open client coasts instead of driving blind),
snapshots carry per-car velocity for client dead reckoning, own-car
reconciliation estimates real transit delay from `raceTime − simTime` (not
just simulated lag), oversized WebSocket frames are refused, and
`server/test.js` covers all of it incl. a 250 ms-delayed-input race.

Persistence (②) is done: `server/store.js` + `server/queue.js` put the API
behind async interfaces — set `DATABASE_URL` for PostgreSQL players/results
and `REDIS_URL` for a shared Redis matchmaking queue (leader-elected
matcher), and multiple API instances can share matchmaking/profiles/results
(proven by `server/test-store.js`: two instances, one PG + Redis). Unset
both and the zero-dependency JSON-file + in-memory default runs exactly as
before. Live rooms simulate on a single **owner** instance (first claim in
Redis wins `frf:room:<raceId>`); clients landing on any other instance are
proxied over Redis pub/sub — inputs relay to the owner, snapshots/broadcasts
relay back — so with Redis there are no sticky sessions at all (the client
still prefers its ticket's `server.host`). Verified results persist to the
shared store, and `/api/v1/metrics` reports `roomsByInstance` from the
registry. (`server/test-store.js` races two clients joined via different
instances into one room.)

Regional routing + autoscaling signals are in: instances declare
`RACE_REGION`, `auto` tickets adopt it, per-region race hosts can be
advertised via `REGION_HOSTS` (the ticket's `server.host` pins the client),
`/api/v1/metrics` exposes per-instance utilization, and SIGTERM drains
cleanly for scale-in (see DEPLOY.md). Room *simulation* is still
per-instance (registry-only sharing) — moving live sim state is the
remaining step there.

Next, in order: ① replace the placeholder contact addresses in
`privacy.html`/`terms.html` and launch the web beta (needs the launch
domain) · ② (optional) Unity scene from `unity/README.md` using the same
tuning values, with Fusion **or** Netcode dedicated-server transport behind
the same input/snapshot contract.
