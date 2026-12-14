'use strict';
/**
 * Serverless version of the FRF Race REST API for Vercel (see ../README in
 * DEPLOY.md). Same contract as server/server.js (the long-running Node
 * deployment). Differences, by platform necessity:
 *  - No WebSocket race server on Vercel serverless functions: clients fall
 *    back to the offline race; results here are client-submitted
 *    (unverified) — the authoritative path lives in server/race-server.js.
 *  - Matchmaking pairing happens on-demand inside ticket POST/poll instead
 *    of a background interval (there are no long-lived processes).
 *  - Storage via api/_lib/store.js (Upstash Redis REST if configured,
 *    in-memory demo fallback otherwise).
 * Keep bot names/colors/skills in sync with server/server.js.
 */
const crypto = require('crypto');
const { store, levelForXp, xpForRace, evaluateAchievements } = require('./store'); // keep helpers in sync with server/store.js
const { signToken, verifyToken, hashPassword, verifyPassword } = require('./auth'); // keep in sync with server/auth.js
const issueToken = (pid, isAccount) => AUTH_SECRET ? signToken(pid, AUTH_SECRET, TOKEN_TTL_SEC, AUTH_KID, isAccount ? { acc: 1 } : undefined) : hex(18);
const AUTH_SECRET = process.env.AUTH_SECRET || '';
const AUTH_KID = process.env.AUTH_KID || 'v1';
const AUTH_SECRET_PREVIOUS = process.env.AUTH_SECRET_PREVIOUS || '';
const AUTH_KID_PREVIOUS = process.env.AUTH_KID_PREVIOUS || 'v0';
const AUTH_SECRETS = AUTH_SECRET ? { [AUTH_KID]: AUTH_SECRET, ...(AUTH_SECRET_PREVIOUS ? { [AUTH_KID_PREVIOUS]: AUTH_SECRET_PREVIOUS } : {}) } : null;
const TOKEN_TTL_SEC = parseInt(process.env.TOKEN_TTL_SEC, 10) || 3600;

const BOT_NAMES = ['Vex', 'Nova', 'Blaze', 'Riko', 'Talon', 'Mira', 'Juno'];
const BOT_COLORS = ['#2e7bff', '#ff2e4d', '#2ee66b', '#b44dff', '#22d3ee', '#f5f5f5', '#ff6ec7'];
const BOT_LANES = [-3.4, 3.2, -1.2, 4.2, 0.4, -4.4, 1.8];
const RACE_SIZE = 8;
const SOLO_BOTS = 5; // solo = player + 5 bots; multiplayer = connected humans only, never bots
const TRACK_IDS = ['coast', 'canyon', 'forest', 'harbor', 'ice', 'city'];
// Leaderboard period filter (mirrors server.js parseSince).
function parseSince(v) {
  if (!v) return null;
  const shortcuts = { '24h': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 };
  if (shortcuts[v]) return Date.now() - shortcuts[v];
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
// Rank tier from XP level (mirrors server.js rankForLevel; display-only).
function rankForLevel(level) {
  const lv = parseInt(level, 10) || 1;
  if (lv >= 50) return '👑 Legend';
  if (lv >= 30) return '💎 Diamond';
  if (lv >= 18) return '🏆 Platinum';
  if (lv >= 10) return '🥇 Gold';
  if (lv >= 5) return '🥈 Silver';
  return '🥉 Bronze';
}
const MODES = ['circuit', 'sprint', 'stunt', 'survival', 'elimination', 'timetrial', 'drift', 'pursuit'];
const SOLO_FILL_MS = 6000;
const startedAt = Date.now();

const hex = n => crypto.randomBytes(n).toString('hex');

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) return req.body;
  if (typeof req.body === 'string' && req.body) { try { return JSON.parse(req.body); } catch { return {}; } }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

/** Bearer-token auth (mirrors server/server.js): returns the token's player,
 *  or sends 401/403 and returns null. expectedPlayerId pins ownership. */
async function requirePlayer(req, res, expectedPlayerId) {
  const s = await store();
  const h = (req.headers && req.headers.authorization) || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  let me = null;
  if (m) {
    if (AUTH_SECRET) {
      const payload = verifyToken(m[1].trim(), AUTH_SECRETS);
      me = payload ? await s.getPlayer(payload.sub) : null;
    } else {
      me = await s.getPlayerByToken(m[1].trim());
    }
  }
  if (!me) { sendJson(res, 401, { error: 'unauthorized — sign in via POST /api/v1/auth/guest and send Authorization: Bearer <token>' }); return null; }
  if (expectedPlayerId && me.playerId !== expectedPlayerId) {
    sendJson(res, 403, { error: 'forbidden — token does not belong to this player' });
    return null;
  }
  return me;
}

/** Multiplayer gate: registered accounts only (mirrors server.js). */
async function requireAccount(req, res, expectedPlayerId) {
  const me = await requirePlayer(req, res, expectedPlayerId);
  if (!me) return null;
  if (!me.email) { sendJson(res, 403, { error: 'account required for multiplayer — register with an email first' }); return null; }
  return me;
}

/** Wrap a handler: CORS preflight + JSON errors, like server/server.js. */
function wrap(fn) {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      });
      return res.end();
    }
    try { await fn(req, res); }
    catch (err) { sendJson(res, 400, { error: String((err && err.message) || err) }); }
  };
}

function buildField(playersArr) {
  const list = Array.isArray(playersArr) ? playersArr : [playersArr];
  const racers = list.map((player, i) => ({
    playerId: player.playerId, displayName: player.displayName,
    color: player.color || '#ff8c1a', skill: 0, lane: i % 2 === 0 ? -2.8 : 2.8, isBot: false,
    decal: player.decal || 'none', accent: player.accent || '#ffd23f', car: player.car === 'muscle' ? 'muscle' : 'sport',
  }));
  if (list.length >= 2) return racers; // multiplayer: only connected humans, never bots
  const used = new Set(racers.map(r => r.color.toLowerCase()));
  for (let i = 0; i < SOLO_BOTS; i++) {
    let color = BOT_COLORS[i % BOT_COLORS.length];
    if (used.has(color.toLowerCase())) color = BOT_COLORS.find(c => !used.has(c.toLowerCase())) || ('#' + hex(3));
    used.add(color.toLowerCase());
    racers.push({
      playerId: 'bot_' + hex(3), displayName: BOT_NAMES[i % BOT_NAMES.length], color,
      skill: 21.5 + (i % 4) * 1.4 + (i === 0 ? 1.0 : 0), lane: BOT_LANES[i % BOT_LANES.length], isBot: true,
      decal: 'none', accent: '#ffd23f', car: i % 2 ? 'muscle' : 'sport',
    });
  }
  return racers;
}

async function makeMatch(s, group) {
  const lobbyId = 'lobby_' + hex(4);
  const raceId = 'race_' + hex(6);
  const laps = Math.max(1, Math.min(5, parseInt(group[0].laps, 10) || 3));
  const isCustom = group[0].trackId === 'custom' && Array.isArray(group[0].trackPoints);
  const trackId = isCustom ? 'custom' : (TRACK_IDS.includes(group[0].trackId) ? group[0].trackId : 'coast');
  const playersArr = [];
  for (const t of group) playersArr.push(await s.getPlayer(t.playerId));
  const racers = buildField(playersArr.filter(Boolean));
  await s.saveLobby({ lobbyId, raceId, mode: group[0].mode, region: group[0].region, laps, trackId, trackPoints: isCustom ? group[0].trackPoints : null, trackName: isCustom ? String(group[0].trackName || 'Custom Track').slice(0, 24) : null, createdAt: new Date().toISOString(), racers });
  for (const t of group) {
    t.status = 'matched'; t.lobbyId = lobbyId; t.raceId = raceId; t.laps = laps; t.trackId = trackId;
    t.server = { host: 'wss://' + (t.host || 'localhost') + '/race', region: t.region, tickRate: 30, protocol: 'websocket (external race server)' };
    await s.saveTicket(t);
    await s.queueRemove(t.ticketId);
  }
}

/** On-demand group formation (no timers on serverless): 3+ humans match now;
 *  2 humans match once the oldest ticket is 2.5 s old; a solo ticket fills
 *  with 5 bots after SOLO_FILL_MS. Multiplayer races contain only humans. */
async function tryFormMatch(s, ticket) {
  const queued = await liveQueue(s);
  const key = t => [t.mode, t.region, t.trackId || 'coast', t.code || '', t.partyId || ''].join('|');
  const group = queued.filter(t => key(t) === key(ticket));
  if (!group.length) return;
  const age = Date.now() - group[0].createdAt;
  if (group.length >= 3) await makeMatch(s, group.slice(0, RACE_SIZE));
  else if (group.length >= 2 && age >= 2500) await makeMatch(s, group);
  else if (group.length === 1 && age > SOLO_FILL_MS && !group[0].code && !group[0].partyId) await makeMatch(s, [group[0]]); // private/party tickets never bot-fill
}

/** Load queued tickets, expire stale ones, return live ones (oldest first). */
async function liveQueue(s) {
  const ids = await s.queueList();
  const out = [];
  for (const id of ids) {
    const t = await s.getTicket(id);
    if (!t || t.status !== 'queued') { await s.queueRemove(id); continue; }
    if (Date.now() - t.createdAt > 120000) {
      t.status = 'expired'; await s.saveTicket(t); await s.queueRemove(id); continue;
    }
    out.push(t);
  }
  return out;
}

/* ---------------- routes ---------------- */

const handleVersion = wrap(async (req, res) =>
  sendJson(res, 200, { version: require('../../package.json').version, commit: process.env.GIT_SHA || null, runtime: 'vercel-serverless', tickRate: 30 }));

const handleHealth = wrap(async (req, res) =>
  sendJson(res, 200, { ok: true, service: 'frf-race-api', tickRate: 30, runtime: 'vercel-serverless' }));

const handleStatus = wrap(async (req, res) =>
  sendJson(res, 200, {
    status: 'ok', service: 'frf-race-api', version: require('../../package.json').version,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000), tickRate: 30,
    ts: new Date().toISOString(),
  }));

const handlePostFeedback = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const me = await requirePlayer(req, res);
  if (!me) return;
  const body = await readBody(req);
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
    id: 'fb_' + hex(6), playerId: me.playerId,
    category, message, rating, createdAt: new Date().toISOString(),
  };
  const s = await store();
  await s.saveFeedback(entry);
  return sendJson(res, 201, { ok: true, feedback: entry });
});

const handleMetrics = wrap(async (req, res) => {
  const s = await store();
  const m = {
    service: 'frf-race-api', tickRate: 30, runtime: 'vercel-serverless',
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    players: await s.playerCount(),
    racesRecorded: await s.raceCount(),
    ticketsQueued: (await s.queueList()).length,
    raceRooms: 0, humansOnline: 0, wsDisconnects: 0, // realtime races run on the external race server, not here
  };
  if (req.query && req.query.format === 'prometheus') {
    const L = '{instance="vercel-serverless",region="auto"}';
    const gauge = (name, help, val) => ['# HELP ' + name + ' ' + help, '# TYPE ' + name + ' gauge', name + L + ' ' + val];
    const lines = [
      ...gauge('frf_players', 'Registered guest players', m.players),
      ...gauge('frf_races_recorded', 'Races recorded', m.racesRecorded),
      ...gauge('frf_tickets_queued', 'Matchmaking tickets waiting', m.ticketsQueued),
      ...gauge('frf_race_rooms', 'Race rooms hosted on this instance', m.raceRooms),
      ...gauge('frf_humans_online', 'Humans connected to rooms on this instance', m.humansOnline),
      ...gauge('frf_uptime_seconds', 'Process uptime', m.uptimeSec),
      ...gauge('frf_ws_disconnects', 'WebSocket connection closes since boot', m.wsDisconnects),
    ];
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(lines.join('\n') + '\n');
  }
  return sendJson(res, 200, m);
});

const handleGuest = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const s = await store();
  const playerId = 'p_' + hex(6);
  const token = AUTH_SECRET ? signToken(playerId, AUTH_SECRET, TOKEN_TTL_SEC, AUTH_KID) : hex(18);
  const profile = {
    playerId,
    displayName: (body.displayName || 'Racer').toString().slice(0, 20),
    color: body.color || '#ff8c1a',
    races: 0, wins: 0, xp: 0, level: 1, achievements: [],
    createdAt: new Date().toISOString(),
  };
  await s.savePlayer({ ...profile, token, races: 0, wins: 0, xp: 0, level: 1, achievements: [] });
  return sendJson(res, 201, { playerId, token, expiresInSec: TOKEN_TTL_SEC, profile });
});

const loginHits = new Map(); // email -> [ts] (mirrors server/server.js)
function loginRateLimited(email) {
  const key = String(email || '').toLowerCase();
  if (!key) return false;
  if (loginHits.size > 8192) loginHits.clear();
  const now = Date.now();
  const hits = (loginHits.get(key) || []).filter(t => now - t < 60000);
  hits.push(now); loginHits.set(key, hits);
  return hits.length > 8;
}

const handleRegister = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (loginRateLimited(email)) return sendJson(res, 429, { error: 'too many attempts for this email — wait a minute and retry' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8)
    return sendJson(res, 400, { error: 'valid email and password of at least 8 characters required' });
  const s = await store();
  if (await s.getPlayerByEmail(email)) return sendJson(res, 409, { error: 'account already exists — sign in instead' });
  const playerId = 'p_' + hex(6);
  const token = issueToken(playerId, true);
  const profile = {
    playerId, email,
    displayName: (body.displayName || email.split('@')[0] || 'Racer').toString().slice(0, 20),
    color: body.color || '#ff8c1a',
    races: 0, wins: 0, xp: 0, level: 1, achievements: [],
    createdAt: new Date().toISOString(),
  };
  await s.savePlayer({ ...profile, token, passHash: hashPassword(password), races: 0, wins: 0, xp: 0, level: 1, achievements: [] });
  return sendJson(res, 201, { playerId, token, expiresInSec: TOKEN_TTL_SEC, profile });
});

const handleLogin = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  if (loginRateLimited(email)) return sendJson(res, 429, { error: 'too many attempts for this email — wait a minute and retry' });
  const s = await store();
  const player = email ? await s.getPlayerByEmail(email) : null;
  if (!player || !player.passHash || !verifyPassword(String(body.password || ''), player.passHash))
    return sendJson(res, 401, { error: 'invalid email or password' });
  const token = issueToken(player.playerId, true);
  await s.rotateToken(player.playerId, token);
  const profile = { playerId: player.playerId, email: player.email, displayName: player.displayName, color: player.color, races: player.races || 0, wins: player.wins || 0, xp: player.xp || 0, level: player.level || 1, achievements: player.achievements || [], createdAt: player.createdAt };
  return sendJson(res, 200, { playerId: player.playerId, token, expiresInSec: TOKEN_TTL_SEC, profile });
});

const handleRefresh = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const s = await store();
  const h = (req.headers && req.headers.authorization) || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  const raw = m ? m[1].trim() : '';
  if (!raw) return sendJson(res, 401, { error: 'unauthorized — sign in via POST /api/v1/auth/guest first' });
  if (AUTH_SECRET) {
    const payload = verifyToken(raw, AUTH_SECRETS, 600);
    const player = payload ? await s.getPlayer(payload.sub) : null;
    if (!player) return sendJson(res, 401, { error: 'unauthorized — token invalid or expired beyond grace; sign in again' });
    return sendJson(res, 200, { playerId: player.playerId, token: signToken(player.playerId, AUTH_SECRET, TOKEN_TTL_SEC, AUTH_KID, player.email ? { acc: 1 } : undefined), expiresInSec: TOKEN_TTL_SEC });
  }
  const player = await s.getPlayerByToken(raw);
  if (!player) return sendJson(res, 401, { error: 'unauthorized — sign in again' });
  const token = hex(18);
  await s.rotateToken(player.playerId, token);
  return sendJson(res, 200, { playerId: player.playerId, token, expiresInSec: TOKEN_TTL_SEC });
});

const handleCreateTicket = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requireAccount(req, res, body.playerId || null);
  if (!me) return;
  const s = await store();
  const player = body.playerId ? await s.getPlayer(body.playerId) : null;
  if (!player) return sendJson(res, 401, { error: 'unknown playerId — sign in via POST /api/v1/auth/guest first' });
  const codeRaw = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  let partyId = null;
  if (typeof body.partyId === 'string' && body.partyId) {
    const party = parties.get(body.partyId);
    if (party && party.members.includes(body.playerId)) partyId = body.partyId;
  }
  const customPts = Array.isArray(body.trackPoints) && body.trackPoints.length >= 4 && body.trackPoints.length <= 24 &&
    body.trackPoints.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 170 && Math.abs(p[1]) <= 170)
    ? body.trackPoints.map(p => [Math.round(p[0]), Math.round(p[1])]) : null;
  const isCustom = body.trackId === 'custom' && !!customPts;
  const ticket = {
    ticketId: 't_' + hex(6), playerId: body.playerId, status: 'queued', partyId,
    code: /^[A-Z0-9]{4,8}$/.test(codeRaw) ? codeRaw : null,
    region: body.region || 'auto', mode: body.mode || 'circuit', laps: body.laps ?? null,
    trackId: isCustom ? 'custom' : (TRACK_IDS.includes(body.trackId) ? body.trackId : 'coast'),
    weather: ['clear', 'rain', 'dusk', 'night'].includes(body.weather) ? body.weather : 'clear',
    trackPoints: isCustom ? customPts : null,
    trackName: isCustom ? String(body.trackName || 'Custom Track').slice(0, 24) : null,
    host: req.headers.host || 'localhost',
    createdAt: Date.now(), lobbyId: null, raceId: null, server: null,
  };
  await s.saveTicket(ticket);
  await s.queueAdd(ticket.ticketId);
  await tryFormMatch(s, ticket);
  const saved = await s.getTicket(ticket.ticketId);
  return sendJson(res, 201, { ticketId: ticket.ticketId, status: saved ? saved.status : 'queued' });
});

const handleTicketById = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const id = req.query.ticketId;
  if (req.method === 'DELETE') {
    const t = await s.getTicket(id);
    if (t && t.playerId !== me.playerId) return sendJson(res, 403, { error: 'forbidden — token does not belong to this player' });
    if (t) { t.status = 'cancelled'; await s.saveTicket(t); }
    await s.deleteTicket(id);
    return sendJson(res, 200, { ok: true });
  }
  const t = await s.getTicket(id);
  if (!t) return sendJson(res, 404, { error: 'ticket not found' });
  if (t.playerId !== me.playerId) return sendJson(res, 403, { error: 'forbidden — token does not belong to this player' });
  if (t.status === 'queued') {
    await tryFormMatch(s, t); // group match at 3+, pair after grace, solo-fill after window
    return sendJson(res, 200, await s.getTicket(id));
  }
  return sendJson(res, 200, t);
});

const handleGetLobby = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const lobby = await s.getLobby(req.query.lobbyId);
  if (!lobby) return sendJson(res, 404, { error: 'lobby not found' });
  return sendJson(res, 200, lobby);
});

const handlePostResults = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requirePlayer(req, res, body.playerId || null);
  if (!me) return;
  const s = await store();
  const raceId = req.query.raceId;
  const placements = Array.isArray(body.placements) ? body.placements : [];
  const positions = placements.map(x => x.position).sort((a, b) => a - b);
  const valid = placements.length >= 1 && placements.length <= 64 &&
    positions.every((pos, i) => pos === i + 1) &&
    placements.every(x => Number.isFinite(x.timeMs) && x.timeMs > 0);
  if (!valid) return sendJson(res, 400, { error: 'placements must be a 1..n permutation (n<=64) with positive timeMs' });
  // Anti-cheat sanity (mirrors server/server.js): unverified claims can't beat physics.
  const TRACK_LEN = { coast: 783, canyon: 825, forest: 746, harbor: 840, ice: 835, city: 953 };
  const minMs = Math.max(1, parseInt(body.laps, 10) || 3) * (TRACK_LEN[body.trackId] || 150) / 55 * 1000 * 0.6;
  if (placements.some(x => x.timeMs < minMs)) return sendJson(res, 400, { error: 'placement timeMs implausibly fast for this track/laps' });
  if (Number.isFinite(body.durationMs) && body.durationMs > 0 && body.durationMs < minMs) return sendJson(res, 400, { error: 'durationMs implausibly fast for this track/laps' });
  if (Number.isFinite(body.durationMs) && body.durationMs > 1800000) return sendJson(res, 400, { error: 'durationMs out of range' });
  // Anti-cheat stunt bound (mirrors server/server.js).
  const stuntSecs = Math.max((Number(body.durationMs) || 0) / 1000, (body.mode === 'drift' || body.mode === 'pursuit') ? 90 : 0);
  if ((Number(body.stuntScore) || 0) > stuntSecs * 400 + 1000) return sendJson(res, 400, { error: 'stuntScore implausible for race duration' });
  const record = {
    raceId, playerId: body.playerId || me.playerId,
    playerPosition: body.playerPosition ?? null,
    durationMs: body.durationMs ?? 0,
    mode: body.mode || 'circuit', laps: body.laps ?? null,
    penaltySeconds: body.penaltySeconds ?? 0,
    stuntScore: body.stuntScore ?? 0,
    verified: false, // no authoritative race server on this deployment (see race-server.js)
    trackId: body.trackId || null,
    placements, finishedAt: new Date().toISOString(),
  };
  await s.pushRace(record);
  if (record.playerId) {
    const pl = await s.getPlayer(record.playerId);
    if (pl) {
      pl.races++; if (record.playerPosition === 1) pl.wins++;
      pl.xp = (pl.xp || 0) + xpForRace(record); pl.level = levelForXp(pl.xp);
      pl.achievements = [...new Set([...(pl.achievements || []), ...evaluateAchievements(pl, record, [...await s.getHistory(pl.playerId), record])])];
      await s.savePlayer(pl);
      await s.pushHistory(pl.playerId, record);
    }
  }
  return sendJson(res, 201, { ok: true, raceId, verified: false, playerPosition: record.playerPosition, savedAt: record.finishedAt });
});

const handleSearchPlayers = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const q = (req.query && req.query.q) || '';
  const n = parseInt(req.query && req.query.limit, 10);
  const limit = Number.isFinite(n) ? Math.max(1, Math.min(50, n)) : 10;
  return sendJson(res, 200, { players: await s.searchPlayers(q, limit) });
});

const handlePublicProfile = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const player = await s.getPlayer(req.query.playerId);
  if (!player) return sendJson(res, 404, { error: 'player not found' });
  return sendJson(res, 200, {
    playerId: player.playerId, displayName: player.displayName, color: player.color,
    level: player.level || 1, races: player.races || 0, wins: player.wins || 0,
    achievements: (player.achievements || []).length,
  });
});

const handleDeletePlayer = wrap(async (req, res) => {
  if (req.method !== 'DELETE') return sendJson(res, 405, { error: 'DELETE only' });
  const me = await requirePlayer(req, res, req.query.playerId);
  if (!me) return;
  const s = await store();
  for (const club of await s.listClubs(200)) {
    if ((club.members || []).includes(me.playerId)) await leaveClubCommon(s, club, me.playerId);
  }
  await s.deletePlayer(me.playerId);
  return sendJson(res, 200, { ok: true });
});

const handleGetProfile = wrap(async (req, res) => {
  const me = await requirePlayer(req, res, req.query.playerId);
  if (!me) return;
  const s = await store();
  const pl = await s.getPlayer(req.query.playerId);
  if (!pl) return sendJson(res, 404, { error: 'player not found' });
  const { token, passHash, ...pub } = pl;
  return sendJson(res, 200, pub);
});

const handlePatchProfile = wrap(async (req, res) => {
  const me = await requirePlayer(req, res, req.query.playerId);
  if (!me) return;
  const body = await readBody(req);
  const fields = {};
  if (typeof body.displayName === 'string' && body.displayName.trim()) fields.displayName = body.displayName.trim().slice(0, 20);
  if (typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color)) fields.color = body.color;
  if (typeof body.decal === 'string' && ['none', 'stripe', 'twin', 'side', 'spoiler'].includes(body.decal)) fields.decal = body.decal;
  if (typeof body.car === 'string' && ['sport', 'muscle'].includes(body.car)) fields.car = body.car;
  if (typeof body.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.accent)) fields.accent = body.accent;
  const s = await store();
  const updated = await s.updateProfile(req.query.playerId, fields);
  if (!updated) return sendJson(res, 404, { error: 'player not found' });
  const { token, passHash, ...pub } = updated;
  return sendJson(res, 200, pub);
});

const handleGetHistory = wrap(async (req, res) => {
  const me = await requirePlayer(req, res, req.query.playerId);
  if (!me) return;
  const s = await store();
  const pl = await s.getPlayer(req.query.playerId);
  if (!pl) return sendJson(res, 404, { error: 'player not found' });
  return sendJson(res, 200, { playerId: pl.playerId, history: await s.getHistory(pl.playerId) });
});

const handleLeaderboard = wrap(async (req, res) => {
  const trackId = (req.query && req.query.trackId) || 'coast';
  if (!TRACK_IDS.includes(trackId)) return sendJson(res, 400, { error: 'unknown trackId — expected one of ' + TRACK_IDS.join(', ') });
  const n = parseInt(req.query && req.query.limit, 10);
  const limit = Number.isFinite(n) ? Math.max(1, Math.min(50, n)) : 10;
  const o = parseInt(req.query && req.query.offset, 10);
  const offset = Number.isFinite(o) ? Math.max(0, Math.min(100000, o)) : 0;
  const modeParam = (req.query && req.query.mode) || null;
  if (modeParam && !MODES.includes(modeParam)) return sendJson(res, 400, { error: 'unknown mode — expected one of ' + MODES.join(', ') });
  const s = await store();
  const entries = await s.getLeaderboard(trackId, limit, offset, modeParam, parseSince(req.query && req.query.since));
  for (const e of entries) {
    const pl = await s.getPlayer(e.playerId).catch(() => null);
    e.rank = rankForLevel(pl ? pl.level : 1);
  }
  return sendJson(res, 200, { trackId, mode: modeParam, entries });
});

/* Parties — in-instance Map (serverless demo parity; the Node deployment
 * persists parties in the shared queue backend). */
const parties = new Map();
const PARTY_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function partyByCode(code) { return [...parties.values()].find(p => p.code === code) || null; }
function removeFromPartyMap(playerId, exceptId) {
  for (const [id, p] of parties) {
    if (id === exceptId || !p.members.includes(playerId)) continue;
    p.members = p.members.filter(x => x !== playerId);
    if (p.leaderId === playerId) p.leaderId = p.members[0] || null;
    if (!p.members.length) parties.delete(id);
  }
}
async function partyView(s, p) {
  const members = [];
  for (const pid of p.members) {
    const pl = await s.getPlayer(pid).catch(() => null);
    members.push({ playerId: pid, displayName: pl ? pl.displayName : 'Racer', isLeader: pid === p.leaderId });
  }
  return { partyId: p.partyId, code: p.code, leaderId: p.leaderId, members, tickets: p.tickets || {}, createdAt: p.createdAt };
}
async function leaveClubCommon(s, club, playerId) {
  club.members = (club.members || []).filter(id => id !== playerId);
  if (!club.members.length) { await s.deleteClub(club.id); return null; }
  if (club.leaderId === playerId) club.leaderId = club.members[0];
  await s.saveClub(club);
  return club;
}

async function clubView(s, club) {
  const members = [];
  for (const pid of club.members || []) {
    const pl = await s.getPlayer(pid).catch(() => null);
    members.push({ playerId: pid, displayName: pl ? pl.displayName : 'Racer', color: pl ? pl.color : '#ff8c1a', isLeader: pid === club.leaderId });
  }
  return { id: club.id, name: club.name, tag: club.tag, leaderId: club.leaderId, members, memberCount: members.length, createdAt: club.createdAt };
}

const handleCreateClub = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requirePlayer(req, res, body.playerId || null);
  if (!me) return;
  const name = String(body.name || '').trim().slice(0, 24);
  const tag = String(body.tag || '').trim().toUpperCase();
  if (!name) return sendJson(res, 400, { error: 'club name required' });
  if (!/^[A-Z]{2,4}$/.test(tag)) return sendJson(res, 400, { error: 'tag must be 2-4 letters' });
  const s = await store();
  if (await s.getClubByTag(tag)) return sendJson(res, 409, { error: 'tag already taken — pick another' });
  const club = { id: 'club_' + hex(6), name, tag, leaderId: me.playerId, members: [me.playerId], createdAt: new Date().toISOString() };
  await s.saveClub(club);
  return sendJson(res, 201, { club: await clubView(s, club) });
});

const handleListClubs = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const tagQ = (req.query && req.query.tag) || '';
  if (tagQ) {
    const club = await s.getClubByTag(tagQ);
    if (!club) return sendJson(res, 404, { error: 'club not found' });
    return sendJson(res, 200, { club: await clubView(s, club) });
  }
  const clubs = (await s.listClubs(50)).map(c => ({ id: c.id, name: c.name, tag: c.tag, leaderId: c.leaderId, memberCount: (c.members || []).length, createdAt: c.createdAt }));
  return sendJson(res, 200, { clubs });
});

const handleGetClub = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const club = await s.getClub(req.query.clubId);
  if (!club) return sendJson(res, 404, { error: 'club not found' });
  return sendJson(res, 200, { club: await clubView(s, club) });
});

const handleJoinClub = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const club = await s.getClub(req.query.clubId);
  if (!club) return sendJson(res, 404, { error: 'club not found' });
  if (!club.members.includes(me.playerId)) {
    if (club.members.length >= 50) return sendJson(res, 400, { error: 'club is full (50 members)' });
    club.members.push(me.playerId);
    await s.saveClub(club);
  }
  return sendJson(res, 200, { club: await clubView(s, club) });
});

const handleLeaveClub = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const club = await s.getClub(req.query.clubId);
  if (!club) return sendJson(res, 404, { error: 'club not found' });
  const remaining = await leaveClubCommon(s, club, me.playerId);
  return sendJson(res, 200, { ok: true, club: remaining ? await clubView(s, remaining) : null });
});

const handleClubLeaderboard = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const s = await store();
  const club = await s.getClub(req.query.clubId);
  if (!club) return sendJson(res, 404, { error: 'club not found' });
  const trackId = (req.query && req.query.trackId) || 'coast';
  if (!TRACK_IDS.includes(trackId)) return sendJson(res, 400, { error: 'unknown trackId — expected one of ' + TRACK_IDS.join(', ') });
  const all = await s.getLeaderboard(trackId, 1000, 0, null, parseSince(req.query && req.query.since));
  const memberSet = new Set(club.members);
  const entries = all.filter(e => memberSet.has(e.playerId)).slice(0, 50);
  for (const e of entries) {
    const pl = await s.getPlayer(e.playerId).catch(() => null);
    e.rank = rankForLevel(pl ? pl.level : 1);
  }
  return sendJson(res, 200, { trackId, tag: club.tag, entries });
});

const handleCreateParty = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requirePlayer(req, res, body.playerId || null);
  if (!me) return;
  removeFromPartyMap(me.playerId, null);
  let party = null;
  for (let i = 0; i < 6 && !party; i++) {
    const code = Array.from({ length: 6 }, () => PARTY_CODE_CHARS[Math.floor(Math.random() * PARTY_CODE_CHARS.length)]).join('');
    if (!partyByCode(code)) party = { partyId: 'party_' + hex(4), code, leaderId: me.playerId, members: [me.playerId], tickets: {}, createdAt: new Date().toISOString() };
  }
  if (!party) return sendJson(res, 503, { error: 'could not allocate a party code — retry' });
  parties.set(party.partyId, party);
  return sendJson(res, 201, await partyView(await store(), party));
});
const handleJoinParty = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requirePlayer(req, res, body.playerId || null);
  if (!me) return;
  const party = partyByCode(String(body.code || '').trim().toUpperCase());
  if (!party) return sendJson(res, 404, { error: 'party not found for that code' });
  if (!party.members.includes(me.playerId)) {
    if (party.members.length >= 8) return sendJson(res, 400, { error: 'party is full (8 max)' });
    removeFromPartyMap(me.playerId, party.partyId);
    party.members.push(me.playerId);
  }
  return sendJson(res, 200, await partyView(await store(), party));
});
const handleGetParty = wrap(async (req, res) => {
  const me = await requirePlayer(req, res);
  if (!me) return;
  const party = parties.get(req.query.partyId);
  if (!party) return sendJson(res, 404, { error: 'party not found' });
  if (!party.members.includes(me.playerId)) return sendJson(res, 403, { error: 'forbidden — not a party member' });
  return sendJson(res, 200, await partyView(await store(), party));
});
const handlePartyLeave = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requirePlayer(req, res, body.playerId || null);
  if (!me) return;
  const party = parties.get(req.query.partyId);
  if (!party) return sendJson(res, 404, { error: 'party not found' });
  if (!party.members.includes(me.playerId)) return sendJson(res, 403, { error: 'forbidden — not a party member' });
  party.members = party.members.filter(id => id !== me.playerId);
  if (party.leaderId === me.playerId) party.leaderId = party.members[0] || null;
  if (!party.members.length) parties.delete(party.partyId);
  return sendJson(res, 200, { ok: true });
});
const handlePartyQueue = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const me = await requirePlayer(req, res, body.playerId || null);
  if (!me) return;
  const s = await store();
  const party = parties.get(req.query.partyId);
  if (!party) return sendJson(res, 404, { error: 'party not found' });
  if (party.leaderId !== me.playerId) return sendJson(res, 403, { error: 'forbidden — only the party leader can queue the party' });
  for (const pid of party.members) {
    const mp = await s.getPlayer(pid).catch(() => null);
    if (!mp || !mp.email) return sendJson(res, 403, { error: 'all party members need an account (email) to race online' });
  }
  const tickets = {};
  for (const pid of party.members) {
    const ticket = {
      ticketId: 't_' + hex(6), playerId: pid, status: 'queued', code: null, partyId: party.partyId,
      region: body.region || 'auto', mode: body.mode || 'circuit', laps: body.laps ?? null,
      trackId: TRACK_IDS.includes(body.trackId) ? body.trackId : 'coast',
      host: req.headers.host || 'localhost',
      createdAt: Date.now(), lobbyId: null, raceId: null, server: null,
    };
    await s.saveTicket(ticket);
    await s.queueAdd(ticket.ticketId);
    tickets[pid] = ticket.ticketId;
  }
  party.tickets = tickets;
  return sendJson(res, 201, { ok: true, tickets, leaderTicketId: tickets[me.playerId] });
});

module.exports = {
  handleHealth, handleVersion, handleStatus, handlePostFeedback, handleMetrics, handleGuest, handleRegister, handleLogin, handleRefresh, handleCreateTicket, handleTicketById,
  handleGetLobby, handlePostResults, handleGetProfile, handlePatchProfile, handleGetHistory, handleLeaderboard, handleSearchPlayers, handlePublicProfile,
  handleCreateParty, handleJoinParty, handleGetParty, handlePartyQueue, handlePartyLeave,
  handleCreateClub, handleListClubs, handleGetClub, handleJoinClub, handleLeaveClub, handleClubLeaderboard, handleDeletePlayer,
};
