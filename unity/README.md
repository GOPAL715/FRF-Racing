# FRF Race — Unity build (port of the web prototype)

The playable reference implementation lives at the repo root (`index.html` +
`game.js`). This folder holds the Unity/C# version of the **same loop** so the
game can ship as a desktop/mobile title later. Unity was not installed in the
prototype environment, so these scripts are a faithful port — not yet
scene-tested. Follow the checklist below once Unity is available.

## Setup (Unity 2022 LTS recommended)

1. Create a new **3D (URP)** project named `FRF Race Unity`; copy this
   `Scripts/` folder into `Assets/Scripts/`.
2. **Track:** build one closed-loop circuit. Lay out a spline (e.g. with the
   Unity **Spline** package), generate the road ribbon like `ribbonGeometry`
   in `game.js`, or model it by hand. Width ≈ 14 m, with run-off shoulders and
   barrier walls at ≈ ±15.5 m. Add a start gantry + start/finish trigger, 7
   checkpoint gates, 2 ramps, booster pads, and (Survival mode) cone obstacles.
3. **Car prefab:** one model reused for every racer. Add `CarController`
   (Rigidbody, gravity on, continuous collision), 4 wheel meshes parented to
   pivots, a paint material instance per car (only the color changes), and a
   name label if you want one.
4. **Scene wiring:**
   - `RaceManager` on an empty object; `totalLaps`/`checkpointCount` per mode
     (Circuit 1/2/3/5, Sprint 1, Stunt 2, Survival 2).
   - Each gate: `Checkpoint` component, `index` 1..7, wide trigger collider.
     Start/finish gate calls `NotifyLapLine(racer)`.
   - Each pad: `BoosterPickup`, type Boost/Shield/Handling.
   - Camera: `CameraFollow` targeting the local car.
   - `BackendClient` with `apiBaseUrl` pointing at your API (localhost:3000 dev).
   - Grid placer: spawn the lobby field two-abreast behind the line, set
     `raceStartProgress` = −14, −14, −21, −21, … (as in `buildRacers` in
     `game.js`). Field rules match the web build: **solo = the player + 5
     bots (6 total); multiplayer = only the connected humans (2–8), never
     bots.**
5. **Menus/HUD:** re-skin the web HUD (position, lap, time, speed, effect
   chips, countdown, results table) with uGUI/TextMeshPro; logic mirrors
   `RaceManager.GetStandings()` and `BackendClient`.

## Multiplayer decision (do this after the offline build feels right)

Pick **one** of these and prototype with 4–8 clients before committing:

| Option | Fit |
|---|---|
| **Photon Fusion** (hosted) | Fastest to a working lobby; check dedicated-server + platform support for your targets. |
| **Netcode for GameObjects + dedicated server build** | Full control; you run one server process per race (headless build), clients send `NetworkInput` (throttle/steer/brake/handbrake), server runs `CarController.Drive`, validates pickups/checkpoints, broadcasts state at **30–60 ticks/s**. Clients predict the local car and dead-reckon remote cars. |

Either way: **server is authoritative** for movement, collisions, boosts and
results; HTTP (`BackendClient`) is only for guest auth, matchmaking tickets,
lobby lookup and result submission — exactly the flow in the web prototype.
Match the web implementation's realtime details (`server/race-server.js`):
inputs **expire ~0.7 s after receipt** server-side (a stalled client coasts
instead of driving blind), snapshots carry per-car `vx/vz` for dead
reckoning, and own-car reconciliation widens its deadband with estimated
transit delay. Connect the socket to `ticket.server.host` from the matched
ticket — the client pins straight to the instance that matched it.

## What is already decided (match these, don't reinvent per-platform)

- Field: solo = player + 5 bots (6); multiplayer = humans only (2–8). Identical
  car stats for everyone, color-only differentiation.
- Modes: Circuit / Sprint / Stunt Show / Survival / Time Trial (solo vs
  best time per track+laps on-device; local-only, no server field).
- Pickups: Boost 3 s · Shield 6 s · Grip 6 s, 8 s respawn.
- Run-off slows you; barriers at the edge bounce you back; **R** resets to the
  last checkpoint with a **+2 s** penalty.
- Countdown 3-2-1-GO, then live standings by continuous track progress.

## Backend parity

`../server/server.js` (Node, runs today) and
`../backend/dotnet/Program.cs` (ASP.NET Core .NET 8 scaffold) implement the
identical REST contract:

```
POST   /api/v1/auth/guest
POST   /api/v1/matchmaking/tickets        GET /api/v1/matchmaking/tickets/{id}
DELETE /api/v1/matchmaking/tickets/{id}
GET    /api/v1/lobbies/{lobbyId}
POST   /api/v1/races/{raceId}/results
GET    /api/v1/players/{playerId}/profile
GET    /api/v1/players/{playerId}/race-history
GET    /api/v1/metrics                    (rooms by instance, queue depth, …)
```

Persistence in the Node server is pluggable and env-gated (`../server/store.js`,
`../server/queue.js`): PostgreSQL for players/results + verified race records,
Redis for the matchmaking queue, lobbies and a race-room registry — multiple
API instances share all of it; unset `DATABASE_URL`/`REDIS_URL` and it runs on
the JSON file + in-memory backend. Results submitted for server-run races are
**verified**: the API stores the race server's placements from the shared
store, ignoring client claims. Auth: guest bearer tokens are **enforced** by
both HTTP backends (401 missing/invalid, 403 wrong player) and by the race
server on WS join (`token` field) — send `Authorization: Bearer <token>` on
every `BackendClient` request (already wired) and `token` on join. With
`AUTH_SECRET` configured (same on all instances) the issued token is a signed
JWT with enforced expiry — same client handling either way. Still to do
(next phase): token refresh/rotation, regional dedicated-server allocation
behind the ticket response (today the ticket's `server.host` already pins
the client to its matching instance), and OpenTelemetry dashboards.
