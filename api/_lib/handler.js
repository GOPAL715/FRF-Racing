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
const { store } = require('./store');

const BOT_NAMES = ['Vex', 'Nova', 'Blaze', 'Riko', 'Talon', 'Mira', 'Juno'];
const BOT_COLORS = ['#2e7bff', '#ff2e4d', '#2ee66b', '#b44dff', '#22d3ee', '#f5f5f5', '#ff6ec7'];
const BOT_LANES = [-3.4, 3.2, -1.2, 4.2, 0.4, -4.4, 1.8];
const RACE_SIZE = 8;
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
  }));
  const used = new Set(racers.map(r => r.color.toLowerCase()));
  for (let i = 0; i < RACE_SIZE - list.length; i++) {
    let color = BOT_COLORS[i % BOT_COLORS.length];
    if (used.has(color.toLowerCase())) color = BOT_COLORS.find(c => !used.has(c.toLowerCase())) || ('#' + hex(3));
    used.add(color.toLowerCase());
    racers.push({
      playerId: 'bot_' + hex(3), displayName: BOT_NAMES[i % BOT_NAMES.length], color,
      skill: 21.5 + (i % 4) * 1.4 + (i === 0 ? 1.0 : 0), lane: BOT_LANES[i % BOT_LANES.length], isBot: true,
    });
  }
  return racers;
}

async function makeMatch(s, group) {
  const lobbyId = 'lobby_' + hex(4);
  const raceId = 'race_' + hex(6);
  const laps = Math.max(1, Math.min(5, parseInt(group[0].laps, 10) || 3));
  const playersArr = [];
  for (const t of group) playersArr.push(await s.getPlayer(t.playerId));
  const racers = buildField(playersArr.filter(Boolean));
  await s.saveLobby({ lobbyId, raceId, mode: group[0].mode, region: group[0].region, laps, createdAt: new Date().toISOString(), racers });
  for (const t of group) {
    t.status = 'matched'; t.lobbyId = lobbyId; t.raceId = raceId; t.laps = laps;
    t.server = { host: 'wss://' + (t.host || 'localhost') + '/race', region: t.region, tickRate: 30, protocol: 'websocket (external race server)' };
    await s.saveTicket(t);
    await s.queueRemove(t.ticketId);
  }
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

const handleHealth = wrap(async (req, res) =>
  sendJson(res, 200, { ok: true, service: 'frf-race-api', tickRate: 30, runtime: 'vercel-serverless' }));

const handleMetrics = wrap(async (req, res) => {
  const s = await store();
  return sendJson(res, 200, {
    service: 'frf-race-api', tickRate: 30, runtime: 'vercel-serverless',
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    players: await s.playerCount(),
    racesRecorded: await s.raceCount(),
    ticketsQueued: (await s.queueList()).length,
    raceRooms: 0, humansOnline: 0, // realtime races run on the external race server, not here
  });
});

const handleGuest = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const s = await store();
  const playerId = 'p_' + hex(6);
  const token = hex(18);
  const profile = {
    playerId,
    displayName: (body.displayName || 'Racer').toString().slice(0, 20),
    color: body.color || '#ff8c1a',
    createdAt: new Date().toISOString(),
  };
  await s.savePlayer({ ...profile, token, races: 0, wins: 0 });
  return sendJson(res, 201, { playerId, token, expiresInSec: 3600, profile });
});

const handleCreateTicket = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const s = await store();
  const player = body.playerId ? await s.getPlayer(body.playerId) : null;
  if (!player) return sendJson(res, 401, { error: 'unknown playerId — sign in via POST /api/v1/auth/guest first' });
  const ticket = {
    ticketId: 't_' + hex(6), playerId: body.playerId, status: 'queued',
    region: body.region || 'auto', mode: body.mode || 'circuit', laps: body.laps ?? null,
    host: req.headers.host || 'localhost',
    createdAt: Date.now(), lobbyId: null, raceId: null, server: null,
  };
  await s.saveTicket(ticket);
  await s.queueAdd(ticket.ticketId);
  // On-demand pairing: if another human is waiting in this mode/region, match now.
  const queued = await liveQueue(s);
  const partner = queued.find(t => t.ticketId !== ticket.ticketId && t.mode === ticket.mode && t.region === ticket.region);
  if (partner) await makeMatch(s, [partner, ticket]);
  return sendJson(res, 201, { ticketId: ticket.ticketId, status: ticket.status });
});

const handleTicketById = wrap(async (req, res) => {
  const s = await store();
  const id = req.query.ticketId;
  if (req.method === 'DELETE') {
    const t = await s.getTicket(id);
    if (t) { t.status = 'cancelled'; await s.saveTicket(t); }
    await s.deleteTicket(id);
    return sendJson(res, 200, { ok: true });
  }
  const t = await s.getTicket(id);
  if (!t) return sendJson(res, 404, { error: 'ticket not found' });
  // Solo fill: nobody paired within the window -> race with bots.
  if (t.status === 'queued' && Date.now() - t.createdAt > SOLO_FILL_MS) {
    await s.queueRemove(t.ticketId);
    await makeMatch(s, [t]);
    return sendJson(res, 200, await s.getTicket(id));
  }
  return sendJson(res, 200, t);
});

const handleGetLobby = wrap(async (req, res) => {
  const s = await store();
  const lobby = await s.getLobby(req.query.lobbyId);
  if (!lobby) return sendJson(res, 404, { error: 'lobby not found' });
  return sendJson(res, 200, lobby);
});

const handlePostResults = wrap(async (req, res) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
  const body = await readBody(req);
  const s = await store();
  const raceId = req.query.raceId;
  const placements = Array.isArray(body.placements) ? body.placements : [];
  const positions = placements.map(x => x.position).sort((a, b) => a - b);
  const valid = placements.length >= 1 &&
    positions.every((pos, i) => pos === i + 1) &&
    placements.every(x => Number.isFinite(x.timeMs) && x.timeMs > 0);
  if (!valid) return sendJson(res, 400, { error: 'placements must be a 1..n permutation with positive timeMs' });
  const record = {
    raceId, playerId: body.playerId || null,
    playerPosition: body.playerPosition ?? null,
    durationMs: body.durationMs ?? 0,
    mode: body.mode || 'circuit', laps: body.laps ?? null,
    penaltySeconds: body.penaltySeconds ?? 0,
    stuntScore: body.stuntScore ?? 0,
    verified: false, // no authoritative race server on this deployment (see race-server.js)
    placements, finishedAt: new Date().toISOString(),
  };
  await s.pushRace(record);
  if (record.playerId) {
    const pl = await s.getPlayer(record.playerId);
    if (pl) {
      pl.races++; if (record.playerPosition === 1) pl.wins++;
      await s.savePlayer(pl);
      await s.pushHistory(pl.playerId, record);
    }
  }
  return sendJson(res, 201, { ok: true, raceId, verified: false, playerPosition: record.playerPosition, savedAt: record.finishedAt });
});

const handleGetProfile = wrap(async (req, res) => {
  const s = await store();
  const pl = await s.getPlayer(req.query.playerId);
  if (!pl) return sendJson(res, 404, { error: 'player not found' });
  const { token, ...pub } = pl;
  return sendJson(res, 200, pub);
});

const handleGetHistory = wrap(async (req, res) => {
  const s = await store();
  const pl = await s.getPlayer(req.query.playerId);
  if (!pl) return sendJson(res, 404, { error: 'player not found' });
  return sendJson(res, 200, { playerId: pl.playerId, history: await s.getHistory(pl.playerId) });
});

module.exports = {
  handleHealth, handleMetrics, handleGuest, handleCreateTicket, handleTicketById,
  handleGetLobby, handlePostResults, handleGetProfile, handleGetHistory,
};
