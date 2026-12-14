# FRF Race — mobile store submission guide (Android + iOS)

The mobile apps are **Capacitor** shells around the zero-build web game
(`www/` staged by `scripts/stage-www.ps1`). One codebase, two stores.
Native projects (`android/`, `ios/`) are committed to git; build outputs
and signing secrets are not.

**Already done in-repo (verified):**
- Android: `targetSdkVersion 37` (Play minimum is API 35+; we exceed it),
  `minSdk 26`, only `INTERNET` (+ `VIBRATE` via Haptics) permissions,
  `allowBackup=false` (tokens stay out of cloud backups), release minify on.
- `app.frfrace.game` / FRF Race 1.0, generated icons + splash for both
  platforms (`assets/icon.png`, `assets/splash.png` → `npx capacitor-assets generate`),
  Play feature graphic + screenshots in `store-assets/`.
- iOS: bundle id `app.frfrace.game`, `ITSAppUsesNonExemptEncryption=false`
  (pre-answers export compliance), arm64 capabilities, `PrivacyInfo.xcprivacy`
  declaring Email/Name/UserID/GameplayContent (linked, no tracking) +
  UserDefaults API (CA92.1).
- Review-critical features Apple/Google require: **in-app account deletion**
  (Settings → Delete account — App Review Guideline 5.1.1(v)), privacy
  policy text (`docs/PRIVACY-POLICY.md`), listing copy (`docs/STORE-LISTING.md`).
- Native-only behaviour is guarded: Haptics + SplashScreen hooks in
  `game.js` are no-ops on web. No ads, no IAP, no tracking SDKs — nothing
  extra to declare.

**Still required from you before upload (accounts/fees are yours):**
1. Google Play Console enrolment ($25 one-time) and Apple Developer
   Program ($99/yr) — plus a Mac + Xcode for the iOS build (Apple only
   allows building/signing on macOS).
2. A public privacy-policy URL: replace the `[BRACKETED]` placeholders in
   `docs/PRIVACY-POLICY.md` (needs your domain + contact email — see the
   deferred `legal-contacts` roadmap item), host it (fill root
   `privacy.html` and deploy), and paste the URL in both consoles.
3. Signing identities (below). Keep backups of the upload keystore — losing
   it means Play support intervention to reset your upload key.

---

## Android (Google Play) — buildable today on this Windows PC

Prerequisites present here: JDK 21, Android SDK (platforms 34–37,
build-tools 37), Capacitor 9.2.

1. Create the upload keystore **once** (never commit it — `*.keystore` and
   `keystore.properties` are gitignored):

   ```
   keytool -genkeypair -v -keystore frf-upload.keystore -alias frf-upload -keyalg RSA -keysize 2048 -validity 10000
   ```

   Then either create `android/keystore.properties`:
   `storeFile=../frf-upload.keystore` (path relative to `android/app/`) +
   `storePassword=`, `keyAlias=frf-upload`, `keyPassword=` — or set env vars
   `FRF_KEYSTORE_PATH`, `FRF_KEYSTORE_PASSWORD`, `FRF_KEY_ALIAS`,
   `FRF_KEY_PASSWORD`. `android/app/build.gradle` reads both; CI can use env.
2. Build the Play bundle (AAB — APK uploads are no longer accepted):

   ```
   powershell -ExecutionPolicy Bypass -File scripts/mobile-build.ps1 -Platform android -Variant release
   ```

   Output: `android/app/build/outputs/bundle/release/app-release.aab`
   (versionCode 1; bump via `FRF_VERSION_CODE` for later uploads).
3. Play Console: create app → upload AAB to an **internal testing** track
   first → fill listing from `docs/STORE-LISTING.md` → Data safety answers
   (see listing doc) → content rating questionnaire → target audience
   (13+) → privacy policy URL → promote to production.
4. Play App Signing will re-sign with Google's key; your upload key above
   is what Play Console asks for at enrolment. Keep it backed up securely.

Verified here: debug APK builds and `aapt2 dump badging` shows
`app.frfrace.game`, versionName 1.0, minSdk 26, targetSdk 37,
label "FRF Race", INTERNET permission only in the manifest.

## iOS (App Store) — needs a Mac

1. On macOS: install Xcode, clone repo, `npm install`, then
   `npx cap sync ios` (on Windows the SPM symlink step fails with EPERM —
   expected; completing the sync happens on the Mac).
2. Open `ios/App/App.xcworkspace`, set the Apple **Team**, confirm bundle
   id `app.frfrace.game`, version 1.0 (build 1).
3. Product → Archive → Distribute App → App Store Connect upload.
4. App Store Connect: listing copy (above), privacy nutrition labels =
   Email/Name/User ID/Gameplay Content linked, not tracking; age rating
   as guided; export compliance already answered (`ITSAppUsesNonExemptEncryption=false`);
   privacy policy URL (same as Play).
5. **Reviewer notes (paste-ready):**

   ```
   FRF Race can be played immediately without an account (guest mode:
   tap FIND RACE twice for offline practice vs bots, or choose Time Trial).
   Online multiplayer requires a free in-app account (menu -> register with
   any email/password) - reviewers may create their own test account.
   Account deletion: Settings -> Delete account (deletes profile, stats,
   tokens immediately). The app has no ads, no tracking and no in-app
   purchases.
   ```

## Ongoing release checklist

- Bump version: `versionName`/iOS MARKETING_VERSION + `FRF_VERSION_CODE`.
- Re-stage web assets (`scripts/stage-www.ps1` runs inside mobile-build).
- Re-run `npm run test:all` + browser smoke before store builds.
- Keep `docs/PRIVACY-POLICY.md` and `PrivacyInfo.xcprivacy` in sync with
  any new data collection; never add a tracker/ads SDK without updating
  both stores' declarations.
