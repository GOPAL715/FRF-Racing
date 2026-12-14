# FRF Race — Privacy Policy

> **Before submitting to any store:** replace every `[BRACKETED]` placeholder
> below (domain, contact email, effective date), publish this text at a public
> URL (e.g. `https://[YOUR-DOMAIN]/privacy.html` — the web build already ships
> `privacy.html`/`terms.html` shells at the repo root; fill those in and
> deploy, or host this file), and paste that URL into Play Console / App Store
> Connect. Both stores reject listings without a working privacy-policy URL
> for apps that collect accounts.

Effective date: [EFFECTIVE DATE] · Controller: [YOUR NAME / STUDIO] · Contact: [PRIVACY CONTACT EMAIL]

## What FRF Race collects

FRF Race is an arcade racing game (web + Android + iOS). Accounts are
**optional for offline play** (practice vs bots, Time Trial) and **required
for online multiplayer**. Guest play needs no personal data.

- **Account data (only if you register):** email address, a password (stored
  on the server only as a one-way hash — never in plaintext), display name,
  and your chosen car colour.
- **Gameplay data:** race results and times, XP/level, achievements, garage
  selections, club membership, feedback you submit, and quick-chat messages
  sent during races.
- **Local device data:** settings, best times, and your session token are
  stored on your own device (local storage / app storage). Android builds set
  `allowBackup=false`; tokens are not included in cloud backups.
- **Technical data:** standard server logs (including IP address) used for
  rate limiting, abuse prevention, and security monitoring. Logs are
  rotated; they are not used for advertising.

## What we do NOT do

- No ads, no ad trackers, no third-party analytics, no fingerprinting.
- No sale or sharing of personal data with third parties for marketing.
- No location, contacts, photos, microphone, or camera access (the app asks
  for no such permissions; Android requests only Internet + Vibration).

## Why we collect it

- To provide accounts, leaderboards, multiplayer matchmaking, clubs, and
  anti-cheat protections (app functionality).
- To secure the service (rate limiting, login throttling, abuse detection).

## Retention and deletion

- Account and gameplay data are kept while your account exists.
- **You can delete your account and all associated data yourself at any time
  inside the app:** menu → Settings → Delete account. Deletion is immediate
  and also leaves any club you lead (leadership passes automatically).
- You may also email [PRIVACY CONTACT EMAIL] to request access or deletion.

## Children

FRF Race is not directed at children under 13 (or the minimum age in your
country). If you believe a child provided data, contact us and we will delete
it.

## Security

Passwords are hashed; transport is encrypted (HTTPS/WSS in production);
access is token-based with per-account throttling. No system is perfectly
secure, but we apply the same protections described in `docs/ARCHITECTURE.md`.

## Changes

We will update this page with a new effective date when the policy changes.
Material changes will be announced in-game where practical.

## Contact

[YOUR NAME / STUDIO] — [PRIVACY CONTACT EMAIL] — [POSTAL ADDRESS IF REQUIRED BY YOUR JURISDICTION]
