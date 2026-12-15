# 🏁 FRF Race

**Same car. Same track. Skill decides everything.**

A fast, free 3D arcade racer that runs in your browser and on mobile — no ads, no pay-to-win, and every player drives the **identical car** (you only pick the colour). Race solo against five bots, chase your own ghost in Time Trial, or register a free account and race real friends online.

**▶ Play now:** https://frf-race.vercel.app · **Version:** 3.0.0 · **License:** see [CHANGELOG.md](CHANGELOG.md)

<p align="center">
  <img src="docs/img/menu.png" width="32%" alt="FRF Race main menu">
  <img src="docs/img/race.png" width="32%" alt="Online race with HUD and minimap">
  <img src="docs/img/timetrial.png" width="32%" alt="Time Trial with lap timer">
</p>

## Contents

- [Play now](#-play-now-no-install)
- [Mobile app](#-mobile-app-android--ios)
- [How to play](#-how-to-play)
- [Tracks & modes](#-tracks--modes)
- [Playing with friends (multiplayer)](#-playing-with-friends-multiplayer)
- [Run it on your own machine](#-run-it-on-your-own-machine)
- [Project structure](#-project-structure)
- [API overview](#-api-overview)
- [Development & testing](#-development--testing)
- [Deployment](#-deployment)
- [FAQ / troubleshooting](#-faq--troubleshooting)
- [Project status](#-project-status)
- [Documentation](#-documentation)

---

## ▶ Play now (no install)

Open **[https://frf-race.vercel.app](https://frf-race.vercel.app)** in any modern browser — phone, tablet, PC or laptop. No account needed for offline play.

You can also **install it like an app**: in your browser menu choose *Install app* / *Add to Home Screen* (it's a PWA and works offline against bots once loaded).

## 📱 Mobile app (Android & iOS)

The mobile apps are a native shell (Capacitor) around the same game — identical gameplay, touch controls, and accounts.

- **Android:** build/install the APK yourself in 2 minutes — see [Build the Android app](#-build-the-android-app) below. (Not on Google Play yet — store enrolment is pending; see [docs/STORE-SUBMISSION.md](docs/STORE-SUBMISSION.md).)
- **iOS:** use the web link above with "Add to Home Screen" for now. The native iOS project (`ios/`) is complete and ready to archive from a Mac + Xcode — steps in [docs/STORE-SUBMISSION.md](docs/STORE-SUBMISSION.md).

## 🎮 How to play

1. Pick your **driver name** and **car colour**, a **track** and a **mode**.
2. Press **FIND RACE ▸** — 3·2·1·GO!
3. Follow the checkpoints, hit the pads, and don't get too friendly with the barriers.

**Controls**

| Action | Keyboard | Touch (mobile) | Gamepad |
|---|---|---|---|
| Drive | `W A S D` / arrow keys | On-screen buttons (steer pads, gas, brake) | Left stick + RT/A |
| Drift | `SPACE` | **DRIFT** button | RB |
| Camera | `C` | Settings → Camera | Y |
| Camera zoom | Mouse wheel / `-` / `+` | Settings slider | — |
| Reset to checkpoint (+2 s) | `R` | — (pause menu → restart) | X |
| Pause | `P` / `Esc` | ⏸ button (top-centre) | Start |
| Mute | `M` | Settings volumes | Back |
| Quick chat | `1`–`8` | 💬 button | — |
| Photo mode | Pause → 📸 Photo Mode | Pause → 📸 Photo Mode | — |

- **Cameras (5+1):** Chase, Far, Low, Hood, Top — plus an in-car **Driver** view with dashboard. Switch anytime with `C` or Settings.
- **Pickups:** ⚡ Boost (3 s speed) · 🛡️ Shield (6 s — negates run-off slowdown & obstacle hits) · 🎯 Grip (6 s handling). Pads respawn after 8 s.
- **Stuck or spun out?** Press `R` to reset to your last checkpoint (+2 s penalty).
- **Portrait phones:** the game is fully playable in portrait (a slim hint bar suggests landscape for the wide view) — nothing blocks your play.

## 🏎️ Tracks & modes

**6 circuits** — 🌴 Coast Circuit · 🏜️ Canyon GP · 🌲 Forest Ring · ⚓ Harbor GP · ❄️ Glacier GP (ice grip!) · 🏙️ City GP. Every track is also playable in the built-in **Track Builder** 🛠️ — tap/click the ground to lay out up to 24 points, save it, race it solo or share it with a code.

**8 modes**

| Mode | How it works |
|---|---|
| 🏁 Circuit | Timed laps (1/2/3/5) — first across the line wins |
| ⚡ Sprint | One flat-out lap |
| 🤸 Stunt Show | Jumps & drifts bank score |
| 🚧 Survival | Dodge the cone obstacles — shields smash through |
| 🎯 Elimination | Lowest racer eliminated every 20 s; last standing wins |
| 🔥 Drift King | 90 s heat — chained drifts multiply your score |
| 🚓 Pursuit | One hunter tags every runner within 90 s — or the runners escape |
| 🏅 Time Trial | Solo against your best time & ghost (local-only, works offline) |

**Solo field rule:** solo = you + 5 bots (6 cars). **Online field rule:** only connected humans (2–8 cars, never bots) — if 3 friends connect, it's a 3-car race.

**Progression:** races earn XP → ranks (Bronze → Legend), achievements, a daily challenge, and garage unlocks (2nd car body at Lv 3, decals, colours). Your stats, best times and history live on your account.

## 👥 Playing with friends (multiplayer)

Online racing requires a **free registered account** (email + password) — guests keep full offline play. Both players must be registered.

**Private room with a code (easiest):**
1. Scroll to **PRIVATE ROOM CODE** in the menu, choose track/mode, press **CREATE CODE**.
2. Send the code to your friends.
3. Everyone enters the same code → **JOIN WITH CODE** → press **FIND RACE ▸**.

**Party:** 👥 Party → *Create party* → share the party code → friends join → the leader queues everyone into one race.

**Also available:** 👥 watch live races (**👀 Watch races** — spectate with a director camera), 🏁 **Clubs** (create/join with a TAG, club leaderboards), 🏆 track leaderboards with period filters (24 h / 7 d / 30 d), and a preset quick-chat.

> **Current status note:** the public website's API (accounts, codes, chat, leaderboards) is live, but the live race *host* is being moved to dedicated regional servers (Fly.io template ready in [fly.toml](fly.toml)). Until that host is deployed, races from the public site gracefully fall back to bots so the game is always playable. Running the server yourself (next section) gives you real friend-vs-friend racing today.

## 🛠️ Run it on your own machine

**You need:** [Node.js](https://nodejs.org) 20+ (that's all for local play).

```powershell
git clone https://github.com/GOPAL715/FRF-Racing.git
cd FRF-Racing
npm install
npm start            # game + API on http://localhost:3000
```

Open http://localhost:3000 in two browser windows/profiles, register accounts, use the same private-room code — and you're racing. (No Docker or database needed locally: it defaults to a JSON file store + in-memory matchmaking.)

**Optional production-style stack (Docker):**

```bash
docker compose up --build        # game + API + PostgreSQL + Redis on :3000
cp .env.example .env             # set DOMAIN / ACME_EMAIL / POSTGRES_PASSWORD first
```

**Key environment variables** (see [.env.example](.env.example) for the full list):

| Variable | What it does |
|---|---|
| `PORT` | Server port (default 3000) |
| `DATABASE_URL` | PostgreSQL for accounts/results (unset = JSON file) |
| `REDIS_URL` | Redis for shared matchmaking/rooms (unset = in-memory) |
| `AUTH_SECRET` | Signs expiring JWT tokens — **set the same value on every instance in production** |
| `TOKEN_TTL_SEC` | Token lifetime (default 3600) |
| `RACE_REGION` / `REGION_HOSTS` | Regional race-host routing for multi-region deployments |

## 📱 Build the Android app

Prerequisites: Node.js, JDK 21, Android SDK (API 35+). From the repo root:

```powershell
npm run mobile:android:debug     # → android/app/build/outputs/apk/debug/app-debug.apk
```

Copy the APK to your phone (USB/email/chat) and tap to install (allow *Install unknown apps* once). Debug builds are for personal testing.

**Release (Google Play AAB):** create an upload keystore once, then:

```powershell
keytool -genkeypair -v -keystore frf-upload.keystore -alias frf-upload -keyalg RSA -keysize 2048 -validity 10000
npm run mobile:android:release   # → android/app/build/outputs/bundle/release/app-release.aab
```

Set `FRF_KEYSTORE_PATH`, `FRF_KEYSTORE_PASSWORD`, `FRF_KEY_ALIAS`, `FRF_KEY_PASSWORD` (env or the gitignored `android/keystore.properties`) — **never commit keys or passwords**. Full checklists for both stores: [docs/STORE-SUBMISSION.md](docs/STORE-SUBMISSION.md).

## 🗂️ Project structure

| Path | What it is |
|---|---|
| `index.html`, `style.css`, `game.js` | The game (zero-build ES modules + three.js): physics, AI bots, HUD, menus, touch controls, online client |
| `client/trackdefs.js` | Track layouts/palettes shared by client (mirrored in `server/track.js`) |
| `server/` | Node API + authoritative WebSocket race server (30 ticks/s) + stores (JSON/PostgreSQL/Redis) + matchmaking queue |
| `api/` | The same API as a single Vercel serverless function (`api/index.js`) |
| `android/`, `ios/` | Capacitor native projects (store-ready) |
| `promo-video/` | 45 s vertical promo video (Remotion) — render with `cd promo-video && npm install && npx remotion render PromoVideo final_promo.mp4` |
| `scripts/` | `stage-www.ps1` (build `www/` for mobile), `mobile-build.ps1`, `backup.ps1` |
| `electron/`, `backend/dotnet/`, `unity/` | Desktop shell, .NET API skeleton, Unity port scripts (see their READMEs) |
| `automation/` | Roadmap + dev-loop tooling (`automation/roadmap.json`) |
| `docs/`, `DEPLOY.md`, `CHANGELOG.md` | Architecture, deployment, store submission, test report, changelog |

## 🔌 API overview

Base URL: your server origin (local `http://localhost:3000`, public `https://frf-race.vercel.app`). Everything except auth/health/version/status/metrics needs `Authorization: Bearer <token>`; multiplayer endpoints additionally require a registered account.

```
POST   /api/v1/auth/guest | /auth/register | /auth/login | /auth/refresh
POST   /api/v1/matchmaking/tickets            GET  /api/v1/matchmaking/tickets/{id}
GET    /api/v1/lobbies/{id}
POST   /api/v1/races/{id}/results
GET    /api/v1/players/{id}/profile | /race-history | /public
PATCH  /api/v1/players/{id}/profile           DELETE /api/v1/players/{id}   (account deletion)
GET    /api/v1/players/search?q=
GET    /api/v1/leaderboard?trackId=&since=24h|7d|30d
POST   /api/v1/clubs · GET /api/v1/clubs?tag= · /{id}/join|leave · /{id}/leaderboard
POST   /api/v1/feedback
GET    /api/v1/health · /version · /status · /metrics (?format=prometheus)
WS     /race   (join with raceId + token; 30 Hz authoritative snapshots)
```

Results are server-verified (the race server's placements win; client claims are sanity-bounded) — see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full flow.

## 🧪 Development & testing

```powershell
npm start                  # run the game + API locally
npm run lint               # ESLint (0 errors required)
npm test                   # full API/WS suite (server/test.js)
npm run test:all           # everything: API, Vercel handlers, store/scale/load/soak, track parity
npm run test:browser       # headless-Edge browser smoke test
npm run test:soak          # 10-race churn + HTTP load soak
npm run mobile:android:debug
```

**Workflow:** every change lands via a `feat/<name>` branch cut from up-to-date `main` → verify (lint/tests/smoke as relevant) → push branch → merge to `main` → push `main` → delete branch. Sync (`git pull --ff-only`) before starting; nothing is force-pushed. The roadmap lives in `automation/roadmap.json` (`npm run automation -- status`).

## 🚀 Deployment

- **Web (fastest):** import the repo in Vercel — zero config needed (one serverless function serves all `/api/*`). For persistent data at scale, attach **Redis** (Vercel Storage) and set `AUTH_SECRET`; see [DEPLOY.md](DEPLOY.md) Option C.
- **Self-hosted:** `docker compose up --build` (Caddy HTTPS + PostgreSQL + Redis) — see [DEPLOY.md](DEPLOY.md).
- **Race host:** regional WebSocket servers via [fly.toml](fly.toml) + the runbook in [DEPLOY.md](DEPLOY.md); clients pin to their ticket's host automatically.
- **Mobile:** see [📱 above](#-mobile-app-android--ios) and [docs/STORE-SUBMISSION.md](docs/STORE-SUBMISSION.md).

## ❓ FAQ / troubleshooting

**"Online racing needs a free account" — why?** Anti-griefing: guests get offline practice vs bots and Time Trial; live multiplayer requires a registered email account (one-time, in the menu). Pressing FIND RACE as a guest prompts registration; pressing it again starts offline practice instead.

**My friends and I used a code but raced bots.** The public site currently has no deployed realtime race host (see the status note under [Playing with friends](#-playing-with-friends-multiplayer)). Run the server locally (or deploy the Fly host) and everyone joins that server for real head-to-head racing.

**Do my account/results persist on the public site?** Local/Docker runs persist via JSON/PostgreSQL+Redis. On the public Vercel deployment, persistence requires Redis to be attached (see [DEPLOY.md](DEPLOY.md)) — until then, serverless instances are memory-only and data can reset on redeploy. Your on-device best times/ghost always persist locally.

**The game is black/blank on `file://`.** Browsers block module/CDN imports from local files — serve it over HTTP (`npm start`).

**I see a portrait hint bar.** Purely informational — portrait play is fully supported; rotate to landscape for the wide view.

**Something's broken / unbalanced.** Use the in-menu 💬 **Feedback** panel (bug/feature/balance) — it lands in the same store as everything else.

## 📊 Project status

91 of 94 roadmap items are done. Open items, honestly:

- **Persistence + race host for the public site** — Redis attach (dashboard) + Fly.io host (`flyctl auth login`); templates/runbooks ready
- **Store launch** — enrolment fees, upload keystore, privacy-policy URL (needs launch domain/emails), Mac build for iOS
- **Hardware-BACK + on-device visual check** — one 1-minute pass on a real phone (details in [docs/MOBILE-TEST-REPORT.md](docs/MOBILE-TEST-REPORT.md))
- **Unity scene** — scripts + guide ready in `unity/`; needs a Unity editor install

## 📚 Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — component map, race flow, store/deployment matrix
- [DEPLOY.md](DEPLOY.md) — every deployment option (Docker, Vercel, Fly, bare metal)
- [docs/STORE-SUBMISSION.md](docs/STORE-SUBMISSION.md) — Play Store + App Store checklists, data-safety/privacy answers, reviewer notes
- [docs/STORE-LISTING.md](docs/STORE-LISTING.md) — store copy, keywords, rating guidance (+ assets in `store-assets/`)
- [docs/PRIVACY-POLICY.md](docs/PRIVACY-POLICY.md) · [privacy.html](privacy.html) · [terms.html](terms.html) — policy texts (fill in domain/contacts before launch)
- [docs/MOBILE-TEST-REPORT.md](docs/MOBILE-TEST-REPORT.md) — on-device test results and known limitations
- [docs/CROSS-PLATFORM.md](docs/CROSS-PLATFORM.md) · [docs/AUDIT-V3.md](docs/AUDIT-V3.md) · [CHANGELOG.md](CHANGELOG.md)
- `promo-video/` — the 45 s vertical promo (Remotion source + `storyboard.json`)

---

🏁 **Same car. Same track. Skill decides everything.** [Play free →](https://frf-race.vercel.app)
