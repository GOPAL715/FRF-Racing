# FRF Race — cross-platform shells (Phase 28)

The web build is the product; these shells wrap it for stores/desktop.
Everything here is **code/config/docs only** — no native binaries are built
or committed. Native projects (`android/`, `ios/`, `www/`) are git-ignored
and generated locally.

## How the game behaves outside a browser origin

`game.js` already resolves its backends by origin (`apiBase()` /
`raceWSUrl()`), so shells need no bridging code:

- Served by the Node API (localhost/dev origin) → same-origin API + WS
- `frf-race.vercel.app` → same-origin API; realtime races use the hosted
  race URL baked into `game.js` (`PROD_RACE_WS_URL`), falling back to
  offline-vs-bots when it is unreachable
- `file://` (Electron) or any static host → production API
  (`https://frf-race.vercel.app`) + hosted race URL, offline fallback

Landscape-only: the web build gates portrait screens ≤1024 px with the
rotate overlay; in Electron/Capacitor set the window/screen orientation to
landscape (Electron window is 1280×720 by default).

## Capacitor (Android/iOS)

Config: `capacitor.config.json` (`appId: app.frfrace.game`, `webDir: www`).

```powershell
npm install -D @capacitor/core @capacitor/cli
npx cap init "FRF Race" app.frfrace.game --web-dir=www   # already configured; safe to skip if prompted
npx cap add android   # and/or: npx cap add ios (macOS + Xcode required)
# stage the web assets Capacitor will bundle:
New-Item -ItemType Directory -Force www
Copy-Item index.html, game.js, sw.js, style.css, manifest.webmanifest, icon.svg, privacy.html, terms.html www\
Copy-Item -Recurse client www\client
npx cap sync
npx cap open android  # build/run from Android Studio
```

Notes:

- Android scheme is `https` (no mixed content; the API/WS URLs are
  https/wss in production). Cleartext `http://` dev APIs will be blocked
  on device — use the production deployment or an https tunnel for testing.
- The service worker (`sw.js`) also runs inside the WebView; the shell
  cache keys on `frf-shell-v*` — bump together with web releases.
- iOS requires macOS + Xcode for `cap add ios` and signing; the config
  itself is platform-neutral.

## Electron (desktop)

Skeleton: `electron/main.cjs` — a single hardened `BrowserWindow`
(context isolation on, node integration off, sandbox on) loading
`../index.html` directly.

```powershell
npm run electron                                  # windowed
$env:FRF_ELECTRON_FULLSCREEN='1'; npm run electron  # fullscreen
```

Packaging (assistant/distribution builds) is intentionally not wired up;
add `electron-builder` when a desktop release is scheduled. External
links (privacy/terms) open in the system browser.

## WebGPU probe

`game.js` feature-detects WebGPU at boot (fire-and-forget
`navigator.gpu.requestAdapter()`) and exposes the result as
`__frfDebug().perf.webgpu` ∈ `unknown | adapter | no-adapter |
unsupported | error`. Rendering stays on the three.js WebGL path today;
the probe exists so a future WebGPU renderer can be gated per-device
without another detection pass.

## Existing native tracks

- `unity/` — Unity C# client scripts + README (editor scene still
  pending; see roadmap `unity-scene`)
- `backend/dotnet/` — .NET API skeleton mirroring the Node API surface
