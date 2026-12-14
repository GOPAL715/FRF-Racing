# FRF Race — mobile app test report

Date: 2026-12-14 · Build tested: Capacitor debug APK (current `feat/mobile-test`
fixes) · Device: Android 15 emulator (API 35, 1080×2400, WebView Chrome 124)
driven two ways: (1) Chrome DevTools protocol into the app's WebView
(JS clicks, DOM/computed-style assertions, state polls), (2) real `adb` input
(taps, holds, keyevents, rotation). iOS: static validation only (no Mac).

> Environment caveat: this PC's emulator is shared with another project and
> was repeatedly rebooted/killed mid-run, and CPU contention caused eval
> timeouts. A second pass (quiet AVD, CDP-touch coordinates) closed most
> gaps; remaining NOT VERIFIED items (hardware BACK delivery, black-canvas
> captures) need a 5-minute pass on a real phone. Everything else below was
> executed against the real installed APK, not a desktop browser.

## Results by feature

| Area | Result | Evidence |
|---|---|---|
| Cold launch + splash hide | PASS | Menu visible after boot, no stuck splash |
| Native bridge | PASS | `Capacitor.Plugins.Haptics` + `SplashScreen` + `App` registered |
| Touch detection | PASS | `pointer: coarse = true`, touch buttons shown in race |
| Tracks (6) | PASS | All switch; preview names/lengths update (Coast 783 m … City) |
| Modes (8) | PASS | Circuit/Sprint/Stunt/Survival/Elimination/Time Trial/Drift/Pursuit selectable |
| Selects (weather/laps/region) | PASS | Value changes stick |
| Colour swatches / name | PASS | Persisted locally |
| Daily challenge line | PASS | Loads with track/mode |
| Guest multiplayer gate | PASS | Banner "🔒 Online racing needs a free account…", email field focused |
| UI registration vs prod API | PASS | Account created, token+playerId stored |
| Account FIND RACE → racing | PASS | Ticket accepted, offline fallback starts race (no prod WS host) |
| Guest offline practice (2nd click) | PASS | Starts race vs bots immediately |
| Countdown + GO | PASS | Numbers observed, GO! glow class |
| HUD live (pos/lap/speed/time) | PASS | Values update; speed sampled to 132 km/h |
| Touch GAS hold (real adb swipe) | PASS | Car accelerates to 117 km/h during hold |
| Time Trial finish + best save | PASS | Results summary proves TT; `frf_best_coast_1` + `frf_bestlap_coast_1` written |
| Pursuit finish + results + save | PASS | "YOU WIN" results, result saved to profile |
| Driver camera (mode 5) | PASS | Dash overlay shows when preset before race |
| Hit-flash on barrier impact | PASS | Forced gas+left into barrier fired the red flash |
| Lap pop / countdown animations | PASS (web) / partial (app) | Classes present; lap pop needs a multi-lap TT sample |
| Photo mode (enter/exit) | PASS | Proper flow with real touches: pause → PHOTO MODE → EXIT → back to pause → RESUME |
| Pause (button) | PASS | Real touch tap on the ⏸ button pauses (first attempt's miss traced to harness coordinate offset — status-bar inset — not the app) |
| Android BACK (race→pause, pause→resume, menu→exit) | NOT VERIFIED | `@capacitor/app` backButton listener added + plugin registered. Direct probe: even a freshly registered test listener never fired via `adb input keyevent` (4 / KEYCODE_BACK / tap-focus / `toggleBackButtonHandler(true)`) and the default exit also didn't happen — input delivery artifact of this emulator, not registration. **Check on a real device: BACK mid-race must pause, not exit.** |
| Settings (zoom/volume/HUD scale) | PASS | Zoom 150% applied + persisted in `frf_settings` |
| FPS counter toggle | PASS (state) | Card toggles visible; numeric readout updates during racing (menu has no HUD tick) |
| Garage | PASS | Opens; Sport selectable; Muscle correctly locked "🔒 · Lv 3" for new account |
| Leaderboard | PASS | Loads (empty-state text when no times on track) |
| Clubs | PASS (gating) | Fresh guest correctly blocked: "Race once to sign in first" |
| Party panel | PASS | Opens |
| Track editor (taps/save/race) | PASS after fix (bug #6) | Portrait panel compacted to a 46vh scrollable sheet; real ground taps outside the panel now add points (0→7), save works, library race reaches countdown |
| Spectate | PASS (graceful) | `👀 Watch races` button found and clicked; with no live room / guest gate it fails gracefully, no crash |
| Portrait mode | PASS | Hint bar bottom-anchored mid-race, no overlap with position card; landscape restore works |
| Offline (airplane) boot + race | PASS | Radios off → force-stop → cold boot from bundled assets → guest offline race starts |
| Persistence (restart) | PASS | Identity + best times survive force-stop/relaunch (part 1→3) |
| Console/page errors | PASS | 0 errors across the clean passes |
| 3D rendering in emulator | CAVEAT | Sim/telemetry all live (speed, positions, finishes) but CDP screenshots show black canvas — most likely an emulator GPU/CDP capture artifact (Edge/SwiftShader web renders correctly). **Confirm visually on a real device.** |

## Bugs found by testing — fixed in this batch

1. **No on-screen pause button** — touch users had no way to pause/quit/open
   photo mode (keyboard P / gamepad only). Added `#hudPauseBtn` (top-centre,
   animated visibility sync in the render loop). *Was hidden-by-CSS-bug
   initially (sibling selector across different parents) — caught by test.*
2. **Photo-mode exit resurrected the pause menu** over live races/results
   (`exitPhoto` unconditional unhide). Now only re-shows when truly paused.
3. **Portrait hint bar covered the logo and results table** (top-anchored,
   always-on in portrait). Now frame-synced: only while racing, bottom-anchored.
4. **Checkered results title unreadable** — black checker squares vanished on
   the dark panel. Switched to white/gold checker + drop shadow.
5. **Android BACK killed the app mid-race** (default behaviour). Added
   `@capacitor/app` backButton handling: race→pause, pause→resume,
   overlays close, results→menu, menu→exit. Runtime verification pending
   (emulator never delivers the key to any listener) — see NOT VERIFIED above.
6. **Track editor ground taps never reached the canvas** — the full-screen
   `.overlay` intercepted every tap/click, so its `pointerdown` handler on
   the 3D canvas could never fire for real users (the web smoke masked this
   by dispatching synthetic events directly on the canvas). Editor overlay
   now has `pointer-events:none` with the panel itself `auto`, and the
   portrait panel is compacted to a 46vh scrollable sheet. Verified in-app:
   real touches add points, save + library race work.

## UX feedback / watchlist (not fixed here)

- **Silent account downgrade:** if the profile fetch in `findRaceOnline`
  fails even once (timeout), the client signs in as a fresh guest, deletes
  the `frf_account` flag and overwrites the session token. Observed live
  during testing. Recommend: retry profile validation, and never overwrite
  a stored account token on a transient failure.
- Portrait hint strip slightly overlaps the speed card's lower border
  (cosmetic; pointer-events pass through except FULLSCREEN).
- Menu in portrait is long/scrollable — acceptable, but FIND RACE sits below
  the fold; remember real taps there need the button in view (normal scroll).
- Emulator performance is not representative: game-time dilates when FPS < 20
  (dt clamp), inflating race wall-times. Low quality + smaller render size
  restored sane pacing.

## iOS static validation (Python plistlib + project checks)

ALL PASS: `Info.plist` parses; display name "FRF Race"; export-compliance
pre-answered (`ITSAppUsesNonExemptEncryption=false`); arm64 capability;
iPhone + iPad orientations complete; `PrivacyInfo.xcprivacy` parses,
tracking=false, declared types match the listing (Email/Name/UserID/
GameplayContent) + UserDefaults CA92.1; app-icon set complete on disk;
bundle id + privacy manifest + assets wired into the Xcode project;
SPM `Package.swift` present. Remaining iOS work is unchanged from
`docs/STORE-SUBMISSION.md`: finish `cap sync ios` on a Mac (adds the new
App plugin), set Team, archive, device-test.

## Test-data cleanup

The production test account created for gate/multiplayer testing was deleted
(`DELETE /players/{id}` → 200; subsequent login → 401 verified). No test
data remains in production from this session.
