#!/usr/bin/env node
/**
 * FRF Race — backend API (zero-dependency Node reference server).
 *
 * Implements the HTTP side of the design: guest accounts, matchmaking tickets,
 * lobbies, race results, profiles and race history. These endpoints map 1:1 to
 * the ASP.NET Core skeleton in ../backend/dotnet/ (see README there) — run
 * whichever you prefer. Real-time race simulation runs on the dedicated race
 * server (server/race-server.js), NOT over HTTP; this API only hands clients
 * the connection details and records results.
 *
 * Persistence is pluggable (see store.js / queue.js): JSON file + in-memory
 * matchmaking by default; set DATABASE_URL for PostgreSQL players/results
 * and REDIS_URL for a shared Redis matchmaking queue (multiple API instances
 * can then share matchmaking — race rooms stay per-instance, see queue.js).
 *
 * Run:  node server/server.js        (PORT env to change, default 3000)
 * Test: node server/test.js          (JSON/memory mode)
 *       node server/test-store.js    (PostgreSQL + Redis mode, needs the URLs)
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { attachRaceServer } = require('./race-server');
const { validateTrackPoints, createTrack } = require('./track');
const trackLenCache = new Map();
function trackLengthFor(trackId) {
  if (!TRACK_IDS.includes(trackId)) return 150; // custom/unknown: conservative nominal
  if (!trackLenCache.has(trackId)) trackLenCache.set(trackId, createTrack(trackId).trackLen);
  return trackLenCache.get(trackId);
}
// Minimum plausible race time: track length at a generous 55 m/s cap, with margin.
function sanityMinMs(trackId, laps) {
  return Math.max(1, parseInt(laps, 10) || 3) * trackLengthFor(trackId) / 55 * 1000 * 0.6;
}
function pointsKey(pts) {
  const s = JSON.stringify(pts || []);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return 'h' + h;
}
const { createStoreFromEnv } = require('./store');
const { createBackendFromEnv } = require('./queue');
const { signToken, verifyToken, hashPassword, verifyPassword } = require('./auth');

const ROOT = path.join(__dirname, '..');
const BOT_NAMES = ['Vex', 'Nova', 'Blaze', 'Riko', 'Talon', 'Mira', 'Juno'];
const BOT_COLORS = ['#2e7bff', '#ff2e4d', '#2ee66b', '#b44dff', '#22d3ee', '#f5f5f5', '#ff6ec7'];
const RACE_SIZE = 8;
const SOLO_BOTS = 5; // solo field = 1 player + 5 bots (6 total); multiplayer = humans only, never bots
const TRACK_IDS = ['coast', 'canyon', 'forest', 'harbor', 'ice', 'city'];
const WEATHERS = ['clear', 'rain', 'dusk', 'night'];
const MODES = ['circuit', 'sprint', 'stunt', 'survival', 'elimination', 'timetrial', 'drift', 'pursuit'];
const PKG_VERSION = require('../package.json').version;
const TICK_RATE = 30; // dedicated race server tick (tune 30-60 in Unity build)
const clampInt = (v, dflt, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt; };
// Leaderboard period filter: ?since=24h|7d|30d|ISO8601 → epoch ms cutoff (or null).
function parseSince(v) {
  if (!v) return null;
  const shortcuts = { '24h': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 };
  if (shortcuts[v]) return Date.now() - shortcuts[v];
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
// Rank tier from XP level (mirrors client rankForLevel; display-only).
function rankForLevel(level) {
  const lv = parseInt(level, 10) || 1;
  if (lv >= 50) return '👑 Legend';
  if (lv >= 30) return '💎 Diamond';
  if (lv >= 18) return '🏆 Platinum';
  if (lv >= 10) return '🥇 Gold';
  if (lv >= 5) return '🥈 Silver';
  return '🥉 Bronze';
}

/** Build the 8-driver field for a lobby: the real player(s) + bot rivals. */
function buildField(playersArr, mode) {
  const list = Array.isArray(playersArr) ? playersArr : [playersArr];
  const racers = list.map((player, i) => ({
    playerId: player.playerId, displayName: player.displayName,
    color: player.color || '#ff8c1a', skill: 0, lane: i % 2 === 0 ? -2.8 : 2.8, isBot: false,
    decal: player.decal || 'none', accent: player.accent || '#ffd23f', car: player.car === 'muscle' ? 'muscle' : 'sport',
  }));
  if (list.length >= 2) return racers; // multiplayer: only the connected humans, never bots
  const usedColors = new Set(racers.map(r => r.color.toLowerCase()));
  for (let i = 0; i < SOLO_BOTS; i++) {
    let color = BOT_COLORS[i % BOT_COLORS.length];
    if (usedColors.has(color.toLowerCase()))
      color = BOT_COLORS.find(c => !usedColors.has(c.toLowerCase())) || ('#' + crypto.randomBytes(3).toString('hex'));
    usedColors.add(color.toLowerCase());
    racers.push({
      playerId: 'bot_' + crypto.randomBytes(3).toString('hex'),
      displayName: BOT_NAMES[i], color,
      skill: 21.5 + (i % 4) * 1.4 + (i === 0 ? 1.0 : 0),
      lane: [-3.4, 3.2, -1.2, 4.2, 0.4, -4.4, 1.8][i], isBot: true,
      decal: 'none', accent: '#ffd23f', car: i % 2 ? 'muscle' : 'sport',
    });
  }
  return racers;
}

function createServer(opts = {}) {
  const store = opts.store || createStoreFromEnv();      // store.js: JSON file or PostgreSQL
  const backend = opts.backend || createBackendFromEnv(); // queue.js: memory or Redis
  const instanceId = (opts.instanceId || (crypto.randomBytes(4).toString('hex') + '@' + process.pid));
  // Regional routing: this instance's region ('auto' tickets adopt it), and an
  // optional region -> race-server URL map (REGION_HOSTS env, JSON). When a
  // ticket's region has an advertised host, clients pin their socket there;
  // otherwise they connect to the matching instance directly (see wsHost).
  const instanceRegion = opts.region || process.env.RACE_REGION || 'auto';
  let regionHosts = opts.regionHosts || {};
  if (!opts.regionHosts && process.env.REGION_HOSTS) {
    try { regionHosts = JSON.parse(process.env.REGION_HOSTS); }
    catch (e) { console.error('[server] ignoring invalid REGION_HOSTS JSON:', e.message); regionHosts = {}; }
  }
  const maxHumansPerInstance = opts.maxHumansPerInstance || parseInt(process.env.MAX_HUMANS_PER_INSTANCE, 10) || 64;
  const maxRoomsPerInstance = opts.maxRoomsPerInstance || parseInt(process.env.MAX_ROOMS_PER_INSTANCE, 10) || 256;
  // AUTH_SECRET set -> signed JWT guest tokens (expiry enforced, stateless);
  // unset -> opaque stored tokens (zero-config dev). See auth.js.
  const authSecret = opts.authSecret ?? process.env.AUTH_SECRET ?? '';
  const tokenTtlSec = opts.tokenTtlSec || parseInt(process.env.TOKEN_TTL_SEC, 10) || 3600;
  // Key rotation: sign with current secret+kid; verify also accepts the
  // previous secret+kid when configured (AUTH_SECRET_PREVIOUS/AUTH_KID_PREVIOUS).
  const authKid = opts.authKid || process.env.AUTH_KID || 'v1';
  const authSecretPrevious = opts.authSecretPrevious || process.env.AUTH_SECRET_PREVIOUS || '';
  const authKidPrevious = opts.authKidPrevious || process.env.AUTH_KID_PREVIOUS || 'v0';
  // Log level gate (LOG_LEVEL env or opts.logLevel): error < warn < info < debug.
  // Access logs emit at info; 5xx responses emit at error so failures stay
  // visible even with LOG_LEVEL=error.
  const LOG_RANKS = { error: 0, warn: 1, info: 2, debug: 3 };
  const logRank = LOG_RANKS[String(opts.logLevel || process.env.LOG_LEVEL || 'info').toLowerCase()] ?? 2;
  const logEnabled = level => (LOG_RANKS[level] ?? 2) <= logRank;
  const authSecretsMap = authSecret ? { [authKid]: authSecret, ...(authSecretPrevious ? { [authKidPrevious]: authSecretPrevious } : {}) } : null;
  const issueToken = (pid, isAccount) => authSecret ? signToken(pid, authSecret, tokenTtlSec, authKid, isAccount ? { acc: 1 } : undefined) : crypto.randomBytes(18).toString('hex');
  const rateHits = new Map();  // ip -> [ts]
  const guestHits = new Map(); // ip -> [ts] (stricter cap: guest creation is the spam vector)
  const loginHits = new Map(); // email -> [ts] (per-email credential-stuffing throttle)
  function loginRateLimited(email) {
    const key = String(email || '').toLowerCase();
    if (!key) return false;
    if (loginHits.size > 8192) loginHits.clear();
    const now = Date.now();
    const hits = (loginHits.get(key) || []).filter(t => now - t < 60000);
    hits.push(now); loginHits.set(key, hits);
    return hits.length > 8;
  }
  const guestRateLimitPerMin = opts.guestRateLimitPerMin || 10;
  function guestRateLimited(req) {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const hits = (guestHits.get(ip) || []).filter(t => now - t < 60000);
    hits.push(now); guestHits.set(ip, hits);
    return hits.length > guestRateLimitPerMin;
  }
  const SOLO_FILL_MS = 6000;   // start with bots if no second human joins in time

  async function makeMatch(group) {
    const lobbyId = 'lobby_' + crypto.randomBytes(4).toString('hex');
    const raceId = 'race_' + crypto.randomBytes(6).toString('hex');
    const laps = Math.max(1, Math.min(5, parseInt(group[0].laps, 10) || 3));
    const isCustom = group[0].trackId === 'custom' && validateTrackPoints(group[0].trackPoints) === null;
    const trackId = isCustom ? 'custom' : (TRACK_IDS.includes(group[0].trackId) ? group[0].trackId : 'coast');
    const players = await Promise.all(group.map(t => store.getPlayer(t.playerId)));
    const racers = buildField(group.map((t, i) => players[i] || { playerId: t.playerId, displayName: 'Racer', color: '#ff8c1a' }), group[0].mode);
    await backend.saveLobby({
      lobbyId, raceId, mode: group[0].mode, region: group[0].region, laps, trackId,
      weather: WEATHERS.includes(group[0].weather) ? group[0].weather : 'clear',
      trackPoints: isCustom ? group[0].trackPoints.map(p => [Math.round(p[0]), Math.round(p[1])]) : null,
      trackName: isCustom ? String(group[0].trackName || 'Custom Track').slice(0, 24) : null,
      createdAt: new Date().toISOString(), racers,
    });
    for (const t of group) {
      t.status = 'matched'; t.lobbyId = lobbyId; t.raceId = raceId; t.laps = laps; t.trackId = trackId;
      // Advertise the region's race host when configured; else the matching
      // instance's own race endpoint (t.wsHost) — either way the client pins
      // its socket to exactly one instance and the room is created there.
      t.server = { host: regionHosts[t.region] || t.wsHost || 'ws://localhost:3000/race', region: t.region, tickRate: TICK_RATE, protocol: 'websocket' };
      await backend.saveTicket(t);
    }
  }

  const PARTY_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  async function partyView(party) {
    const members = [];
    for (const pid of party.members) {
      const pl = await store.getPlayer(pid).catch(() => null);
      members.push({ playerId: pid, displayName: pl ? pl.displayName : 'Racer', isLeader: pid === party.leaderId });
    }
    return { partyId: party.partyId, code: party.code, leaderId: party.leaderId, members, tickets: party.tickets || {}, createdAt: party.createdAt };
  }
  // Remove a player from a club (leadership passes on; empty club is deleted).
  async function leaveClub(club, playerId) {
    club.members = (club.members || []).filter(id => id !== playerId);
    if (!club.members.length) { await store.deleteClub(club.id); return null; }
    if (club.leaderId === playerId) club.leaderId = club.members[0];
    await store.saveClub(club);
    return club;
  }
  async function clubView(club) {
    const members = [];
    for (const pid of club.members || []) {
      const pl = await store.getPlayer(pid).catch(() => null);
      members.push({ playerId: pid, displayName: pl ? pl.displayName : 'Racer', color: pl ? pl.color : '#ff8c1a', isLeader: pid === club.leaderId });
    }
    return { id: club.id, name: club.name, tag: club.tag, leaderId: club.leaderId, members, memberCount: members.length, createdAt: club.createdAt };
  }
  async function removeFromParty(playerId, exceptPartyId) {
    const party = await backend.getPartyByPlayer(playerId).catch(() => null);
    if (!party || party.partyId === exceptPartyId || !party.members.includes(playerId)) return;
    party.members = party.members.filter(id => id !== playerId);
    if (party.leaderId === playerId) party.leaderId = party.members[0] || null;
    if (!party.members.length) await backend.deleteParty(party.partyId);
    else await backend.saveParty(party);
  }

  // Gather queued players (same mode+region+track) into one lobby/race:
  // 3+ humans match immediately as a humans-only race; 2 humans match after a
  // 2.5 s grace window (a third may join); a lone ticket fills with 5 bots
  // after SOLO_FILL_MS. Multiplayer races NEVER contain bots.
  // With Redis the matcher runs under a leader lock (one instance at a time);
  // with the memory backend it always runs locally.
  let lastPruneAt = 0;
  async function matcherTick() {
    const now0 = Date.now();
    if (now0 - lastPruneAt > 60000) {
      lastPruneAt = now0;
      if (backend.prune) await backend.prune(now0).catch(() => {});
    }
    // Discover which regions have waiting tickets, then match per region
    // under that region's leader lock (a regionless instance serves all;
    // a regional instance only its own/advertised regions).
    const waiting = await backend.queuedTickets();
    const regions = [...new Set(waiting.map(t => t.region))];
    for (const region of regions) {
      if (instanceRegion !== 'auto' && region !== instanceRegion && !regionHosts[region]) continue;
      await backend.runAsLeader(async () => {
        // Re-read inside the lock so we never match tickets another leader took.
        const fresh = (await backend.queuedTickets()).filter(t => t.region === region);
        const groups = new Map();
        for (const t of fresh) {
          const key = t.mode + '|' + (t.trackId || 'coast') + '|' + (t.code || '') + '|' + (t.partyId || '') + (t.trackId === 'custom' ? '|' + pointsKey(t.trackPoints) : '');
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(t);
        }
        for (const group of groups.values()) {
          if (!group.length) continue;
          const age = Date.now() - group[0].createdAt;
          if (group.length >= 3) await makeMatch(group.splice(0, Math.min(group.length, RACE_SIZE)));
          else if (group.length >= 2 && age >= 2500) await makeMatch(group.splice(0, group.length));
          else if (group.length === 1 && age > SOLO_FILL_MS && !group[0].code && !group[0].partyId) await makeMatch(group.splice(0, 1)); // private/party tickets never bot-fill
        }
      }, region);
    }
  }
  const matcher = setInterval(() => { matcherTick().catch(err => console.error('[matchmaking]', err.message)); }, 200);
  matcher.unref && matcher.unref();

  // Bearer-token auth: guest tokens are required on every endpoint except
  // guest sign-in, health and metrics. Mutating/personal endpoints also
  // require the token to belong to the player they act for (403 otherwise).
  async function authPlayer(req) {
    const h = (req.headers && req.headers.authorization) || '';
    const m = String(h).match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    const token = m[1].trim();
    if (authSecret) {
      const payload = verifyToken(token, authSecretsMap);
      return payload ? store.getPlayer(payload.sub) : null;
    }
    return store.getPlayerByToken(token);
  }
  async function requirePlayer(req, res, expectedPlayerId) {
    const me = await authPlayer(req);
    if (!me) { sendJson(res, 401, { error: 'unauthorized — sign in via POST /api/v1/auth/guest and send Authorization: Bearer <token>' }); return null; }
    if (expectedPlayerId && me.playerId !== expectedPlayerId) {
      sendJson(res, 403, { error: 'forbidden — token does not belong to this player' });
      return null;
    }
    return me;
  }
  // Multiplayer gate: online racing (tickets, party queues, WS joins)
  // requires a registered account (email), not a guest token.
  async function requireAccount(req, res, expectedPlayerId) {
    const me = await requirePlayer(req, res, expectedPlayerId);
    if (!me) return null;
    if (!me.email) { sendJson(res, 403, { error: 'account required for multiplayer — register with an email first' }); return null; }
    return me;
  }

  async function collectMetrics() {
    let humansOnline = 0;
    const rooms = server.raceServer ? [...server.raceServer.rooms.values()] : [];
    for (const room of rooms) humansOnline += room.humans().filter(r => r.connected).length;
    const [players, racesRecorded, queued] = await Promise.all([
      store.countPlayers(), store.countRaces(), backend.queuedTickets(),
    ]);
    const registered = await backend.listRooms().catch(() => []);
    const roomsByInstance = {};
    const roomsByTrack = {};
    for (const r of registered) {
      const k = r.instanceId || 'unknown'; roomsByInstance[k] = (roomsByInstance[k] || 0) + 1;
      const tk = r.trackId || 'unknown'; roomsByTrack[tk] = (roomsByTrack[tk] || 0) + 1;
    }
    const racesByTrack = await store.racesByTrack().catch(() => ({}));
    const mem = process.memoryUsage();
    const mb = b => Math.round(b / 1048576 * 10) / 10;
    return {
      service: 'frf-race-api', tickRate: TICK_RATE, instanceId, region: instanceRegion,
      uptimeSec: Math.round(process.uptime()),
      players, racesRecorded,
      ticketsQueued: queued.length,
      raceRooms: rooms.length, humansOnline,
      registeredRooms: registered.length, roomsByInstance, roomsByTrack, racesByTrack,
      // Autoscaling signals: scale out when tickets queue or utilization
      // stays high; scale in only after drain (SIGTERM closes cleanly).
      maxHumansPerInstance,
      utilization: Math.round((humansOnline / Math.max(1, maxHumansPerInstance)) * 100) / 100,
      tickMsEma: server.raceServer ? Math.round(server.raceServer.tickMsEma * 10) / 10 : 0,
      wsDisconnects: server.raceServer ? (server.raceServer.disconnects || 0) : 0,
      snapshotEvery: server.raceServer ? server.raceServer.snapshotEvery : 1,
      heapUsedMb: mb(mem.heapUsed), heapTotalMb: mb(mem.heapTotal), rssMb: mb(mem.rss),
      heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal, rssBytes: mem.rss,
    };
  }
  const promLabel = v => String(v).replace(/[^A-Za-z0-9_-]/g, '_');
  function prometheusText(m) {
    const L = `{instance="${promLabel(m.instanceId)}",region="${promLabel(m.region)}"}`;
    const gauge = (name, help, val) => ['# HELP ' + name + ' ' + help, '# TYPE ' + name + ' gauge', name + L + ' ' + val];
    const lines = [
      ...gauge('frf_players', 'Registered guest players', m.players),
      ...gauge('frf_races_recorded', 'Races recorded', m.racesRecorded),
      ...gauge('frf_tickets_queued', 'Matchmaking tickets waiting', m.ticketsQueued),
      ...gauge('frf_race_rooms', 'Race rooms hosted on this instance', m.raceRooms),
      ...gauge('frf_humans_online', 'Humans connected to rooms on this instance', m.humansOnline),
      ...gauge('frf_registered_rooms', 'Rooms in the shared registry (all instances)', m.registeredRooms),
      ...gauge('frf_utilization', 'humansOnline / maxHumansPerInstance on this instance', m.utilization),
      ...gauge('frf_tick_ms', 'EWMA duration of one authoritative tick batch (ms)', m.tickMsEma),
      ...gauge('frf_ws_disconnects', 'WebSocket connection closes since boot', m.wsDisconnects),
      ...gauge('frf_snapshot_every', 'Snapshot broadcast divisor (1=30Hz, 2=15Hz when shedding)', m.snapshotEvery),
      ...gauge('frf_heap_used_bytes', 'JS heap used (bytes)', m.heapUsedBytes),
      ...gauge('frf_heap_total_bytes', 'JS heap total (bytes)', m.heapTotalBytes),
      ...gauge('frf_rss_bytes', 'Process RSS (bytes)', m.rssBytes),
      ...gauge('frf_uptime_seconds', 'Process uptime', m.uptimeSec),
      '# HELP frf_rooms_by_instance Registered rooms by hosting instance',
      '# TYPE frf_rooms_by_instance gauge',
    ];
    for (const [inst, n] of Object.entries(m.roomsByInstance)) {
      lines.push(`frf_rooms_by_instance{instance="${promLabel(inst)}",region="${promLabel(m.region)}"} ${n}`);
    }
    lines.push('# HELP frf_rooms_by_track Registered rooms by track (all instances reporting here)');
    lines.push('# TYPE frf_rooms_by_track gauge');
    for (const [track, n] of Object.entries(m.roomsByTrack || {})) {
      lines.push(`frf_rooms_by_track{instance="${promLabel(m.instanceId)}",region="${promLabel(m.region)}",track="${promLabel(track)}"} ${n}`);
    }
    lines.push('# HELP frf_races_by_track Races recorded by track');
    lines.push('# TYPE frf_races_by_track gauge');
    for (const [track, n] of Object.entries(m.racesByTrack || {})) {
      lines.push(`frf_races_by_track{instance="${promLabel(m.instanceId)}",region="${promLabel(m.region)}",track="${promLabel(track)}"} ${n}`);
    }
    return lines.join('\n') + '\n';
  }

  const apiRateLimitPerMin = opts.apiRateLimitPerMin || 120;
  function rateLimited(req) {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const hits = (rateHits.get(ip) || []).filter(t => now - t < 60000);
    hits.push(now); rateHits.set(ip, hits);
    return hits.length > apiRateLimitPerMin;
  }

  function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
      req.on('end', () => {
        if (!data) return resolve({});
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    // Structured access log for API calls (one JSON line per request).
    const reqId = crypto.randomBytes(4).toString('hex');
    const reqStartAt = Date.now();
    if (p.startsWith('/api/')) {
      res.on('finish', () => {
        if (!logEnabled(res.statusCode >= 500 ? 'error' : 'info')) return;
        console.log(JSON.stringify({ ts: new Date().toISOString(), reqId, method: req.method, path: p, status: res.statusCode, ms: Date.now() - reqStartAt }));
      });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      });
      return res.end();
    }

    /* ---------------- API ---------------- */
    if (p.startsWith('/api/v1/')) {
      try {
        if (rateLimited(req)) return sendJson(res, 429, { error: 'rate limited' });

        // POST /api/v1/auth/guest  {displayName?, color?} -> {playerId, token, profile}
        if (p === '/api/v1/auth/guest' && req.method === 'POST') {
          if (guestRateLimited(req)) return sendJson(res, 429, { error: 'too many guest sign-ins — wait a minute and retry' });
          const body = await readBody(req).catch(() => ({}));
          const playerId = 'p_' + crypto.randomBytes(6).toString('hex');
          const token = issueToken(playerId);
          const profile = {
            playerId,
            displayName: (body.displayName || 'Racer').toString().slice(0, 20),
            color: body.color || '#ff8c1a',
            races: 0, wins: 0, xp: 0, level: 1, achievements: [],
            createdAt: new Date().toISOString(),
          };
          await store.createPlayer({ ...profile, token });
          return sendJson(res, 201, { playerId, token, expiresInSec: tokenTtlSec, profile });
        }

        // POST /api/v1/auth/register {email, password, displayName?, color?}
        if (p === '/api/v1/auth/register' && req.method === 'POST') {
          if (guestRateLimited(req)) return sendJson(res, 429, { error: 'too many sign-ins — wait a minute and retry' });
          const body = await readBody(req).catch(() => ({}));
          const email = String(body.email || '').trim().toLowerCase();
          const password = String(body.password || '');
          if (loginRateLimited(email)) return sendJson(res, 429, { error: 'too many attempts for this email — wait a minute and retry' });
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8)
            return sendJson(res, 400, { error: 'valid email and password of at least 8 characters required' });
          if (await store.getPlayerByEmail(email)) return sendJson(res, 409, { error: 'account already exists — sign in instead' });
          const playerId = 'p_' + crypto.randomBytes(6).toString('hex');
          const token = issueToken(playerId, true);
          const profile = {
            playerId, email,
            displayName: (body.displayName || email.split('@')[0] || 'Racer').toString().slice(0, 20),
            color: body.color || '#ff8c1a',
            races: 0, wins: 0, xp: 0, level: 1, achievements: [],
            createdAt: new Date().toISOString(),
          };
          await store.createPlayer({ ...profile, token, passHash: hashPassword(password) });
          return sendJson(res, 201, { playerId, token, expiresInSec: tokenTtlSec, profile });
        }

        // POST /api/v1/auth/login {email, password} -> fresh token
        if (p === '/api/v1/auth/login' && req.method === 'POST') {
          if (guestRateLimited(req)) return sendJson(res, 429, { error: 'too many sign-ins — wait a minute and retry' });
          const body = await readBody(req).catch(() => ({}));
          const email = String(body.email || '').trim().toLowerCase();
          if (loginRateLimited(email)) return sendJson(res, 429, { error: 'too many attempts for this email — wait a minute and retry' });
          const player = email ? await store.getPlayerByEmail(email) : null;
          if (!player || !player.passHash || !verifyPassword(String(body.password || ''), player.passHash))
            return sendJson(res, 401, { error: 'invalid email or password' });
          const token = issueToken(player.playerId, true);
          await store.rotateToken(player.playerId, token);
          const profile = { playerId: player.playerId, email: player.email, displayName: player.displayName, color: player.color, races: player.races || 0, wins: player.wins || 0, xp: player.xp || 0, level: player.level || 1, achievements: player.achievements || [], createdAt: player.createdAt };
          return sendJson(res, 200, { playerId: player.playerId, token, expiresInSec: tokenTtlSec, profile });
        }

        // POST /api/v1/auth/refresh (Authorization: Bearer <current token>)
        // JWT mode: re-issues within a 10-min grace window after expiry.
        // Opaque mode: rotates the stored token (the old one stops working).
        if (p === '/api/v1/auth/refresh' && req.method === 'POST') {
          const h = (req.headers && req.headers.authorization) || '';
          const m = String(h).match(/^Bearer\s+(.+)$/i);
          const raw = m ? m[1].trim() : '';
          if (!raw) return sendJson(res, 401, { error: 'unauthorized — sign in via POST /api/v1/auth/guest first' });
          if (authSecret) {
            const payload = verifyToken(raw, authSecretsMap, 600);
            const player = payload ? await store.getPlayer(payload.sub) : null;
            if (!player) return sendJson(res, 401, { error: 'unauthorized — token invalid or expired beyond grace; sign in again' });
            return sendJson(res, 200, { playerId: player.playerId, token: signToken(player.playerId, authSecret, tokenTtlSec, authKid, player.email ? { acc: 1 } : undefined), expiresInSec: tokenTtlSec });
          }
          const player = await store.getPlayerByToken(raw);
          if (!player) return sendJson(res, 401, { error: 'unauthorized — sign in again' });
          const token = crypto.randomBytes(18).toString('hex');
          await store.rotateToken(player.playerId, token);
          return sendJson(res, 200, { playerId: player.playerId, token, expiresInSec: tokenTtlSec });
        }

        // POST /api/v1/parties  {playerId} -> party (create; caller becomes leader)
        if (p === '/api/v1/parties' && req.method === 'POST') {
          const body = await readBody(req);
          const me = await requirePlayer(req, res, body.playerId || null);
          if (!me) return;
          if (guestRateLimited(req)) return sendJson(res, 429, { error: 'too many party changes — wait a minute and retry' });
          await removeFromParty(me.playerId, null);
          let party = null;
          for (let i = 0; i < 6 && !party; i++) {
            const code = Array.from({ length: 6 }, () => PARTY_CODE_CHARS[Math.floor(Math.random() * PARTY_CODE_CHARS.length)]).join('');
            if (!(await backend.getPartyByCode(code).catch(() => null))) {
              party = { partyId: 'party_' + crypto.randomBytes(4).toString('hex'), code, leaderId: me.playerId, members: [me.playerId], tickets: {}, createdAt: new Date().toISOString(), createdAtMs: Date.now() };
            }
          }
          if (!party) return sendJson(res, 503, { error: 'could not allocate a party code — retry' });
          await backend.saveParty(party);
          return sendJson(res, 201, await partyView(party));
        }

        // POST /api/v1/parties/join  {playerId, code}
        if (p === '/api/v1/parties/join' && req.method === 'POST') {
          const body = await readBody(req);
          const me = await requirePlayer(req, res, body.playerId || null);
          if (!me) return;
          const code = String(body.code || '').trim().toUpperCase();
          const party = await backend.getPartyByCode(code).catch(() => null);
          if (!party) return sendJson(res, 404, { error: 'party not found for that code' });
          if (!party.members.includes(me.playerId)) {
            if (party.members.length >= 8) return sendJson(res, 400, { error: 'party is full (8 max)' });
            await removeFromParty(me.playerId, party.partyId);
            party.members.push(me.playerId);
            await backend.saveParty(party);
          }
          return sendJson(res, 200, await partyView(party));
        }

        const partyMatch = p.match(/^\/api\/v1\/parties\/([\w-]+)(?:\/(queue|leave))?$/);
        if (partyMatch && !partyMatch[2] && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const party = await backend.getParty(partyMatch[1]).catch(() => null);
          if (!party) return sendJson(res, 404, { error: 'party not found' });
          if (!party.members.includes(me.playerId)) return sendJson(res, 403, { error: 'forbidden — not a party member' });
          return sendJson(res, 200, await partyView(party));
        }
        if (partyMatch && partyMatch[2] === 'leave' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          const me = await requirePlayer(req, res, body.playerId || null);
          if (!me) return;
          const party = await backend.getParty(partyMatch[1]).catch(() => null);
          if (!party) return sendJson(res, 404, { error: 'party not found' });
          if (!party.members.includes(me.playerId)) return sendJson(res, 403, { error: 'forbidden — not a party member' });
          party.members = party.members.filter(id => id !== me.playerId);
          if (party.leaderId === me.playerId) party.leaderId = party.members[0] || null;
          if (!party.members.length) await backend.deleteParty(party.partyId);
          else await backend.saveParty(party);
          return sendJson(res, 200, { ok: true });
        }
        if (partyMatch && partyMatch[2] === 'queue' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          const me = await requirePlayer(req, res, body.playerId || null);
          if (!me) return;
          const party = await backend.getParty(partyMatch[1]).catch(() => null);
          if (!party) return sendJson(res, 404, { error: 'party not found' });
          if (party.leaderId !== me.playerId) return sendJson(res, 403, { error: 'forbidden — only the party leader can queue the party' });
          for (const pid of party.members) {
            const mp = await store.getPlayer(pid).catch(() => null);
            if (!mp || !mp.email) return sendJson(res, 403, { error: 'all party members need an account (email) to race online' });
          }
          const fwdProto = String((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim();
          const wsProto = (fwdProto || (req.socket.encrypted ? 'https' : 'http')) === 'https' ? 'wss' : 'ws';
          const reqRegion = body.region || 'auto';
          const tickets = {};
          for (const pid of party.members) {
            const ticket = {
              ticketId: 't_' + crypto.randomBytes(6).toString('hex'), playerId: pid, status: 'queued', code: null, partyId: party.partyId,
              region: reqRegion === 'auto' ? instanceRegion : reqRegion, mode: body.mode || 'circuit', laps: body.laps ?? null,
              trackId: TRACK_IDS.includes(body.trackId) ? body.trackId : 'coast',
              wsHost: wsProto + '://' + ((req.headers && req.headers.host) || 'localhost:3000') + '/race',
              createdAt: Date.now(), lobbyId: null, raceId: null, server: null,
            };
            await backend.createTicket(ticket);
            tickets[pid] = ticket.ticketId;
          }
          party.tickets = tickets;
          await backend.saveParty(party);
          return sendJson(res, 201, { ok: true, tickets, leaderTicketId: tickets[me.playerId] });
        }

        // POST /api/v1/matchmaking/tickets {playerId, region, mode, ...} -> {ticketId}
        if (p === '/api/v1/matchmaking/tickets' && req.method === 'POST') {
          const body = await readBody(req);
          const me = await requireAccount(req, res, body.playerId || null);
          if (!me) return;
          if (!body.playerId)
            return sendJson(res, 401, { error: 'unknown playerId — sign in via POST /api/v1/auth/guest first' });
          const ticketId = 't_' + crypto.randomBytes(6).toString('hex');
          // Full race-server URL for THIS instance (ws or wss behind TLS
          // terminators) — the client connects straight here, pinning the
          // race to this instance even behind a load balancer.
          const fwdProto = String((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim();
          const wsProto = (fwdProto || (req.socket.encrypted ? 'https' : 'http')) === 'https' ? 'wss' : 'ws';
          // 'auto' adopts this instance's region so auto players match the
          // region's players instead of forming a separate pool.
          const reqRegion = body.region || 'auto';
          const codeRaw = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
          const code = /^[A-Z0-9]{4,8}$/.test(codeRaw) ? codeRaw : null; // private-room code (optional)
          let partyId = null;
          if (typeof body.partyId === 'string' && body.partyId) {
            const party = await backend.getParty(body.partyId).catch(() => null);
            if (party && party.members.includes(body.playerId)) partyId = body.partyId;
          }
          const isCustom = body.trackId === 'custom' && validateTrackPoints(body.trackPoints) === null;
          const ticket = {
            ticketId, playerId: body.playerId, status: 'queued', code, partyId,
            region: reqRegion === 'auto' ? instanceRegion : reqRegion, mode: body.mode || 'circuit', laps: body.laps ?? null,
            trackId: isCustom ? 'custom' : (TRACK_IDS.includes(body.trackId) ? body.trackId : 'coast'),
            weather: WEATHERS.includes(body.weather) ? body.weather : 'clear',
            trackPoints: isCustom ? body.trackPoints.map(p => [Math.round(p[0]), Math.round(p[1])]) : null,
            trackName: isCustom ? String(body.trackName || 'Custom Track').slice(0, 24) : null,
            wsHost: wsProto + '://' + ((req.headers && req.headers.host) || 'localhost:3000') + '/race',
            createdAt: Date.now(), lobbyId: null, raceId: null, server: null,
          };
          await backend.createTicket(ticket); // matcher pairs humans together, or fills with bots after SOLO_FILL_MS
          return sendJson(res, 201, { ticketId, status: 'queued' });
        }

        // GET /api/v1/matchmaking/tickets/{id}  (poll)  |  DELETE ... (cancel)
        const ticketMatch = p.match(/^\/api\/v1\/matchmaking\/tickets\/([\w-]+)$/);
        if (ticketMatch && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const t = await backend.getTicket(ticketMatch[1]);
          if (!t) return sendJson(res, 404, { error: 'ticket not found' });
          if (t.playerId !== me.playerId) return sendJson(res, 403, { error: 'forbidden — token does not belong to this player' });
          return sendJson(res, 200, t);
        }
        if (ticketMatch && req.method === 'DELETE') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const t = await backend.getTicket(ticketMatch[1]);
          if (t && t.playerId !== me.playerId) return sendJson(res, 403, { error: 'forbidden — token does not belong to this player' });
          await backend.deleteTicket(ticketMatch[1]);
          return sendJson(res, 200, { ok: true });
        }

        // GET /api/v1/lobbies/{id}
        const lobbyMatch = p.match(/^\/api\/v1\/lobbies\/([\w-]+)$/);
        if (lobbyMatch && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const l = await backend.getLobby(lobbyMatch[1]);
          if (!l) return sendJson(res, 404, { error: 'lobby not found' });
          return sendJson(res, 200, l);
        }

        // POST /api/v1/races/{raceId}/results {playerId, placements[], durationMs, ...}
        const resultsMatch = p.match(/^\/api\/v1\/races\/([\w-]+)\/results$/);
        if (resultsMatch && req.method === 'POST') {
          const body = await readBody(req);
          const me = await requirePlayer(req, res, body.playerId || null);
          if (!me) return;
          const raceId = resultsMatch[1];
          // Server-verified results take precedence: for races run on the
          // authoritative race server we store ITS placements/times and ignore
          // whatever the client claims. Offline races use the validated client
          // submission (verified:false) — see the 400 checks below.
          // Local room cache first, then the shared store (race ran on another instance)
          const verifiedRecord = (server.raceServer && server.raceServer.getRoomResults(raceId)) || (await store.getVerifiedResult(raceId));
          let placements, verified = false, serverPlayer = null;
          if (verifiedRecord) {
            verified = true;
            placements = verifiedRecord.placements;
            serverPlayer = placements.find(x => x.playerId === body.playerId) || null;
          } else {
            placements = Array.isArray(body.placements) ? body.placements : [];
            const positions = placements.map(x => x.position).sort((a, b) => a - b);
            const valid = placements.length >= 1 && placements.length <= 64 &&
              positions.every((pos, i) => pos === i + 1) &&
              placements.every(x => Number.isFinite(x.timeMs) && x.timeMs > 0);
            if (!valid) return sendJson(res, 400, { error: 'placements must be a 1..n permutation (n<=64) with positive timeMs' });
            // Anti-cheat sanity: unverified claims can't beat physics.
            const minMs = sanityMinMs(body.trackId, body.laps);
            if (placements.some(x => x.timeMs < minMs))
              return sendJson(res, 400, { error: 'placement timeMs implausibly fast for this track/laps' });
            if (Number.isFinite(body.durationMs) && body.durationMs > 0 && body.durationMs < minMs)
              return sendJson(res, 400, { error: 'durationMs implausibly fast for this track/laps' });
            if (Number.isFinite(body.durationMs) && body.durationMs > 1800000)
              return sendJson(res, 400, { error: 'durationMs out of range' });
          }
          // Anti-cheat: stuntScore is client-claimed even on verified races —
          // bound it by what the race duration could plausibly produce.
          const effDurationMs = (verified && serverPlayer) ? serverPlayer.timeMs : (Number(body.durationMs) || 0);
          const stuntSecs = Math.max(effDurationMs / 1000, (body.mode === 'drift' || body.mode === 'pursuit') ? 90 : 0);
          if ((Number(body.stuntScore) || 0) > stuntSecs * 400 + 1000)
            return sendJson(res, 400, { error: 'stuntScore implausible for race duration' });
          const record = {
            raceId, playerId: body.playerId || me.playerId,
            playerPosition: verified ? (serverPlayer ? serverPlayer.position : (body.playerPosition ?? null)) : (body.playerPosition ?? null),
            durationMs: verified && serverPlayer ? serverPlayer.timeMs : (body.durationMs ?? 0),
            mode: verifiedRecord ? verifiedRecord.mode : (body.mode || 'circuit'),
            laps: verifiedRecord ? verifiedRecord.laps : (body.laps ?? null),
            trackId: (verifiedRecord && verifiedRecord.trackId) || body.trackId || null,
            penaltySeconds: body.penaltySeconds ?? 0,
            stuntScore: body.stuntScore ?? 0,
            verified,
            placements, finishedAt: new Date().toISOString(),
          };
          await store.recordRace(record); // also bumps player races/wins + history when the player is known
          return sendJson(res, 201, { ok: true, raceId, verified, playerPosition: record.playerPosition, savedAt: record.finishedAt });
        }

        // GET /api/v1/players/{id}/profile
        // GET /api/v1/players/search?q=&limit=  (name-prefix player search)
        if (p === '/api/v1/players/search' && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const q = url.searchParams.get('q') || '';
          const players = await store.searchPlayers(q, clampInt(url.searchParams.get('limit'), 10, 1, 50));
          return sendJson(res, 200, { players });
        }

        // GET /api/v1/players/{id}/public  (sanitized profile — no email/token)
        if (p.startsWith('/api/v1/players/') && p.endsWith('/public') && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const id = decodeURIComponent(p.slice('/api/v1/players/'.length, -'/public'.length));
          const player = await store.getPlayer(id);
          if (!player) return sendJson(res, 404, { error: 'player not found' });
          return sendJson(res, 200, {
            playerId: player.playerId, displayName: player.displayName, color: player.color,
            level: player.level || 1, races: player.races || 0, wins: player.wins || 0,
            achievements: (player.achievements || []).length,
          });
        }

        // --- Racing clubs ---
        // POST /api/v1/clubs {name, tag} (auth; tag 2-4 letters, unique)
        if (p === '/api/v1/clubs' && req.method === 'POST') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const body = await readBody(req).catch(() => ({}));
          const name = String(body.name || '').trim().slice(0, 24);
          const tag = String(body.tag || '').trim().toUpperCase();
          if (!name) return sendJson(res, 400, { error: 'club name required' });
          if (!/^[A-Z]{2,4}$/.test(tag)) return sendJson(res, 400, { error: 'tag must be 2-4 letters' });
          if (await store.getClubByTag(tag)) return sendJson(res, 409, { error: 'tag already taken — pick another' });
          const club = {
            id: 'club_' + crypto.randomBytes(6).toString('hex'), name, tag,
            leaderId: me.playerId, members: [me.playerId], createdAt: new Date().toISOString(),
          };
          await store.saveClub(club);
          return sendJson(res, 201, { club: await clubView(club) });
        }
        // GET /api/v1/clubs (?tag=XXX for one club, else browse list)
        if (p === '/api/v1/clubs' && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const tagQ = url.searchParams.get('tag');
          if (tagQ) {
            const club = await store.getClubByTag(tagQ);
            if (!club) return sendJson(res, 404, { error: 'club not found' });
            return sendJson(res, 200, { club: await clubView(club) });
          }
          const clubs = [];
          for (const c of await store.listClubs(clampInt(url.searchParams.get('limit'), 50, 1, 200))) {
            clubs.push({ id: c.id, name: c.name, tag: c.tag, leaderId: c.leaderId, memberCount: (c.members || []).length, createdAt: c.createdAt });
          }
          return sendJson(res, 200, { clubs });
        }
        const clubMatch = p.match(/^\/api\/v1\/clubs\/([\w-]+)(?:\/(join|leave|leaderboard))?$/);
        if (clubMatch && req.method === 'GET' && !clubMatch[2]) {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const club = await store.getClub(clubMatch[1]);
          if (!club) return sendJson(res, 404, { error: 'club not found' });
          return sendJson(res, 200, { club: await clubView(club) });
        }
        if (clubMatch && clubMatch[2] === 'join' && req.method === 'POST') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const club = await store.getClub(clubMatch[1]);
          if (!club) return sendJson(res, 404, { error: 'club not found' });
          if (!club.members.includes(me.playerId)) {
            if (club.members.length >= 50) return sendJson(res, 400, { error: 'club is full (50 members)' });
            club.members.push(me.playerId);
            await store.saveClub(club);
          }
          return sendJson(res, 200, { club: await clubView(club) });
        }
        if (clubMatch && clubMatch[2] === 'leave' && req.method === 'POST') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const club = await store.getClub(clubMatch[1]);
          if (!club) return sendJson(res, 404, { error: 'club not found' });
          const remaining = await leaveClub(club, me.playerId);
          return sendJson(res, 200, { ok: true, club: remaining ? await clubView(remaining) : null });
        }
        if (clubMatch && clubMatch[2] === 'leaderboard' && req.method === 'GET') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const club = await store.getClub(clubMatch[1]);
          if (!club) return sendJson(res, 404, { error: 'club not found' });
          const trackId = url.searchParams.get('trackId') || 'coast';
          if (!TRACK_IDS.includes(trackId)) return sendJson(res, 400, { error: 'unknown trackId — expected one of ' + TRACK_IDS.join(', ') });
          const all = await store.getLeaderboard(trackId, 1000, 0, null, parseSince(url.searchParams.get('since')));
          const memberSet = new Set(club.members);
          const entries = all.filter(e => memberSet.has(e.playerId)).slice(0, 50);
          for (const e of entries) {
            const pl = await store.getPlayer(e.playerId).catch(() => null);
            e.rank = rankForLevel(pl ? pl.level : 1);
          }
          return sendJson(res, 200, { trackId, tag: club.tag, entries });
        }

        // DELETE /api/v1/players/{id} — self-service account deletion (auth as self)
        if (p.startsWith('/api/v1/players/') && req.method === 'DELETE') {
          const id = decodeURIComponent(p.slice('/api/v1/players/'.length));
          const me = await requirePlayer(req, res, id);
          if (!me) return;
          for (const club of await store.listClubs(200)) {
            if ((club.members || []).includes(id)) await leaveClub(club, id);
          }
          await store.deletePlayer(id);
          return sendJson(res, 200, { ok: true });
        }

        const profileMatch = p.match(/^\/api\/v1\/players\/([\w-]+)\/profile$/);
        if (profileMatch && req.method === 'GET') {
          const me = await requirePlayer(req, res, profileMatch[1]);
          if (!me) return;
          const pl = await store.getPlayer(profileMatch[1]);
          if (!pl) return sendJson(res, 404, { error: 'player not found' });
          const { token, passHash, ...pub } = pl;
          return sendJson(res, 200, pub);
        }
        if (profileMatch && req.method === 'PATCH') {
          const me = await requirePlayer(req, res, profileMatch[1]);
          if (!me) return;
          const body = await readBody(req).catch(() => ({}));
          const fields = {};
          if (typeof body.displayName === 'string' && body.displayName.trim()) fields.displayName = body.displayName.trim().slice(0, 20);
          if (typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color)) fields.color = body.color;
          if (typeof body.decal === 'string' && ['none', 'stripe', 'twin', 'side', 'spoiler'].includes(body.decal)) fields.decal = body.decal;
          if (typeof body.car === 'string' && ['sport', 'muscle'].includes(body.car)) fields.car = body.car;
          if (typeof body.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.accent)) fields.accent = body.accent;
          const updated = await store.updateProfile(profileMatch[1], fields);
          if (!updated) return sendJson(res, 404, { error: 'player not found' });
          const { token, passHash, ...pub } = updated;
          return sendJson(res, 200, pub);
        }

        // GET /api/v1/players/{id}/race-history
        const historyMatch = p.match(/^\/api\/v1\/players\/([\w-]+)\/race-history$/);
        if (historyMatch && req.method === 'GET') {
          const id = historyMatch[1];
          const me = await requirePlayer(req, res, id);
          if (!me) return;
          if (!(await store.getPlayer(id))) return sendJson(res, 404, { error: 'player not found' });
          return sendJson(res, 200, { playerId: id, history: await store.getHistory(id) });
        }

        // GET /api/v1/leaderboard?trackId=coast&limit=10 — best times per player
        if (p === '/api/v1/leaderboard') {
          const trackId = url.searchParams.get('trackId') || 'coast';
          if (!TRACK_IDS.includes(trackId)) return sendJson(res, 400, { error: 'unknown trackId — expected one of ' + TRACK_IDS.join(', ') });
          const limit = clampInt(url.searchParams.get('limit'), 10, 1, 50);
          const offset = clampInt(url.searchParams.get('offset'), 0, 0, 100000);
          const modeParam = url.searchParams.get('mode');
          if (modeParam && !MODES.includes(modeParam)) return sendJson(res, 400, { error: 'unknown mode — expected one of ' + MODES.join(', ') });
          const entries = await store.getLeaderboard(trackId, limit, offset, modeParam || null, parseSince(url.searchParams.get('since')));
          for (const e of entries) {
            const pl = await store.getPlayer(e.playerId).catch(() => null);
            e.rank = rankForLevel(pl ? pl.level : 1);
          }
          return sendJson(res, 200, { trackId, mode: modeParam || null, entries });
        }

        // GET /api/v1/rooms — live race rooms from the shared registry (spectator picker)
        if (p === '/api/v1/rooms') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const rooms = await backend.listRooms().catch(() => []);
          return sendJson(res, 200, {
            rooms: rooms.map(r => ({
              raceId: r.raceId, trackId: r.trackId || null, mode: r.mode || null,
              laps: r.laps || null, instanceId: r.instanceId || null, createdAt: r.createdAt || null,
              phase: r.phase || null, humans: r.humans || 0, spectators: r.spectators || 0,
            })),
          });
        }

        if (p === '/api/v1/version') return sendJson(res, 200, { version: PKG_VERSION, commit: process.env.GIT_SHA || null, runtime: 'node', tickRate: TICK_RATE, instanceId, region: instanceRegion });

        if (p === '/api/v1/health') return sendJson(res, 200, { ok: true, service: 'frf-race-api', tickRate: TICK_RATE, instanceId, region: instanceRegion });

        // GET /api/v1/status — public, unauthenticated uptime/version probe
        // for status pages and monitors (no instance internals beyond uptime).
        if (p === '/api/v1/status') return sendJson(res, 200, {
          status: 'ok', service: 'frf-race-api', version: PKG_VERSION,
          uptimeSec: Math.round(process.uptime()), tickRate: TICK_RATE,
          ts: new Date().toISOString(),
        });

        // POST /api/v1/feedback {category?, message, rating?} — beta feedback
        // (auth required; categories bug|feature|balance|other, rating 1..5)
        if (p === '/api/v1/feedback' && req.method === 'POST') {
          const me = await requirePlayer(req, res);
          if (!me) return;
          const body = await readBody(req).catch(() => ({}));
          const message = String(body.message || '').trim();
          const category = body.category || 'other';
          if (!message || message.length > 1000) return sendJson(res, 400, { error: 'message required (1..1000 chars)' });
          if (!['bug', 'feature', 'balance', 'other'].includes(category)) return sendJson(res, 400, { error: 'invalid category' });
          let rating = null;
          if (body.rating !== undefined && body.rating !== null && body.rating !== '') {
            rating = parseInt(body.rating, 10);
            if (!Number.isInteger(rating) || rating < 1 || rating > 5) return sendJson(res, 400, { error: 'rating must be 1..5' });
          }
          const entry = {
            id: 'fb_' + crypto.randomBytes(6).toString('hex'), playerId: me.playerId,
            category, message, rating, createdAt: new Date().toISOString(),
          };
          await store.saveFeedback(entry);
          return sendJson(res, 201, { ok: true, feedback: entry });
        }

        // GET /api/v1/ready — readiness probe for load balancers (store + queue)
        if (p === '/api/v1/ready') {
          let storeOk = true, queueOk = true;
          try { storeOk = store.ping ? await store.ping() : true; } catch { storeOk = false; }
          try { queueOk = backend.ping ? await backend.ping() : true; } catch { queueOk = false; }
          const ok = !!(storeOk && queueOk);
          return sendJson(res, ok ? 200 : 503, { ok, instanceId, region: instanceRegion, checks: { store: !!storeOk, matchmaking: !!queueOk } });
        }

        // GET /api/v1/metrics (+ ?format=prometheus | /prometheus) — ops view
        if (p === '/api/v1/metrics' || p === '/api/v1/metrics/prometheus') {
          const m = await collectMetrics();
          if (p.endsWith('/prometheus') || url.searchParams.get('format') === 'prometheus') {
            res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(prometheusText(m));
          }
          return sendJson(res, 200, m);
        }

        return sendJson(res, 404, { error: 'not found: ' + req.method + ' ' + p });
      } catch (err) {
        return sendJson(res, 400, { error: String(err.message || err) });
      }
    }

    /* ---------------- Static game files ---------------- */
    if (req.method === 'GET' || req.method === 'HEAD') {
      const rel = p === '/' ? 'index.html' : decodeURIComponent(p.slice(1));
      const file = path.normalize(path.join(ROOT, rel));
      if (!file.startsWith(ROOT) || file.includes(`${path.sep}server${path.sep}`) || file.includes(`${path.sep}unity${path.sep}`)) {
        res.writeHead(403); return res.end('forbidden');
      }
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        const ext = path.extname(file).toLowerCase();
        const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.md': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
        // ETag revalidation (Cache-Control stays no-cache: browsers revalidate
        // every load so deploys land instantly, but unchanged files cost a
        // 304 instead of a full re-download) + gzip for larger text assets.
        const etag = '"' + crypto.createHash('sha256').update(data).digest('hex').slice(0, 16) + '"';
        const baseHeaders = {
          'Content-Type': mime,
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
          'Cache-Control': 'no-cache', 'ETag': etag,
        };
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, baseHeaders);
          return res.end();
        }
        const wantsGzip = req.method === 'GET' && data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        let body = data;
        if (wantsGzip) {
          try { body = zlib.gzipSync(data); baseHeaders['Content-Encoding'] = 'gzip'; baseHeaders['Vary'] = 'Accept-Encoding'; }
          catch { body = data; }
        }
        res.writeHead(200, { ...baseHeaders, 'Content-Length': body.length });
        res.end(req.method === 'HEAD' ? undefined : body);
      });
      return;
    }

    res.writeHead(405); res.end('method not allowed');
  });

  server.store = store;
  server.backend = backend;
  server.instanceId = instanceId;
  server.closeStores = async () => { await store.close().catch(() => {}); await backend.close().catch(() => {}); };
  // Verified room results are ALSO persisted to the shared store, so a results
  // POST landing on a different instance still verifies (see results handler).
  // Rooms register themselves in the shared registry (which instance hosts
  // them) for cross-instance visibility/routing; simulation stays local.
  server.raceServer = attachRaceServer(server, {
    onResultsPersist: rec => store.saveVerifiedResult(rec),
    onResultsRecord: async rec => {
      for (const pl of rec.placements || []) {
        await store.recordRace({
          raceId: rec.raceId, playerId: pl.playerId, playerPosition: pl.position,
          durationMs: pl.timeMs, mode: rec.mode, laps: rec.laps, trackId: rec.trackId || null,
          penaltySeconds: 0, stuntScore: 0, verified: true,
          placements: rec.placements, finishedAt: rec.verifiedAt || new Date().toISOString(),
        });
      }
    },
    onRoomCreated: (raceId, info) => backend.registerRoom(raceId, { ...info, instanceId }),
    onRoomHeartbeat: (raceId, info) => backend.registerRoom(raceId, { ...info, instanceId }),
    onRoomClosed: raceId => backend.unregisterRoom(raceId),
    instanceId,
    maxRooms: maxRoomsPerInstance,
    joinLimitPerMinute: opts.joinLimitPerMinute,
    maxMessagesPerSecond: opts.maxMessagesPerSecond,
    // Cross-instance room relay over Redis pub/sub (backend.publish exists
    // only on RedisBackend): first claimer owns the sim, others proxy.
    relay: typeof backend.publish === 'function' ? backend : null,
    validatePlayer: async (playerId, token) => {
      if (!token) return false;
      if (authSecret) {
        // Stateless: a valid signature for this subject is enough (the player
        // may have been issued on another instance/deployment sharing the
        // secret — e.g. Vercel-issued JWTs joining a tunnel-hosted race).
        const payload = verifyToken(token, authSecretsMap);
        return !!payload && payload.sub === playerId && payload.acc === 1;
      }
      const p = await store.getPlayer(playerId);
      return !!p && p.token === token && !!p.email;
    },
  }); // ws://<host>/race — authoritative 30 Hz race sim
  return server;
}

if (require.main === module) {
  const port = parseInt(process.env.PORT || '3000', 10);
  const srv = createServer();
  srv.listen(port, () => {
    console.log('FRF Race API + game on http://localhost:' + port + ' (instance ' + srv.instanceId + ', region ' + (process.env.RACE_REGION || 'auto') + ')');
    console.log('  API: POST /api/v1/auth/guest · /api/v1/matchmaking/tickets · GET /api/v1/lobbies/{id} · POST /api/v1/races/{id}/results');
  });
  // Graceful drain for autoscaling/rolling deploys: refuse NEW rooms/joins,
  // stop accepting HTTP, but keep simulating live rooms for up to 10 s so
  // near-finish races complete and results land; then close tick loop +
  // stores and exit 0. (srv.close() callback isn't awaited — live WebSocket
  // rooms legitimately keep the HTTP server "open" until they end.)
  let shuttingDown = false;
  const shutdown = sig => {
    if (shuttingDown) return; shuttingDown = true;
    console.log('[server] ' + sig + ' — draining (' + srv.instanceId + ')...');
    const force = setTimeout(() => { console.error('[server] drain timeout, forcing exit'); process.exit(1); }, 15000);
    srv.raceServer.setDraining(true);
    srv.close();
    (async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && srv.raceServer.rooms.size > 0) await new Promise(r => setTimeout(r, 250));
      try { await srv.raceServer.close(); await srv.closeStores(); } catch { /* noop */ }
      clearTimeout(force);
      console.log('[server] drained, goodbye');
      process.exit(0);
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createServer };
