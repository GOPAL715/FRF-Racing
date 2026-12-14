'use strict';
/**
 * Store adapter for the Vercel serverless API (api/).
 *
 * - If Upstash Redis REST env vars are present (Vercel Marketplace KV
 *   injects KV_REST_API_URL / KV_REST_API_TOKEN; Upstash directly uses
 *   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN), data persists in Redis.
 * - Otherwise an in-memory fallback is used: fine for a quick demo on a warm
 *   instance, but data can vanish when instances scale/recycle. For a real
 *   launch, provision the free Upstash Redis from the Vercel dashboard
 *   (Storage → Create Database → Redis) and the env vars are picked up.
 */
const useRedis = () =>
  !!(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) &&
  !!(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN);

async function redisCmd(...args) {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const json = await res.json();
  if (!res.ok) throw new Error('redis error: ' + JSON.stringify(json).slice(0, 200));
  return json.result;
}

// ---- in-memory fallback (demo) ----
const mem = {
  players: new Map(), tickets: new Map(), lobbies: new Map(),
  queue: [], history: new Map(), races: [], feedback: [], clubs: new Map(),
};

const j = v => (v == null ? null : (typeof v === 'string' ? JSON.parse(v) : v));

async function store() {
  if (!useRedis()) return memStore;
  return redisStore;
}

const memStore = {
  async savePlayer(p) { mem.players.set(p.playerId, p); },
  async getPlayer(id) { return mem.players.get(id) || null; },
  async getPlayerByToken(token) {
    if (!token) return null;
    for (const p of mem.players.values()) if (p.token === token) return p;
    return null;
  },
  async getPlayerByEmail(email) {
    if (!email) return null;
    const needle = String(email).toLowerCase();
    for (const p of mem.players.values()) if (p.email && p.email.toLowerCase() === needle) return p;
    return null;
  },
  async searchPlayers(q, limit = 10) {
    const needle = String(q || '').toLowerCase();
    if (!needle) return [];
    const lim = Math.max(1, Math.min(50, parseInt(limit, 10) || 10));
    return [...mem.players.values()]
      .filter(p => (p.displayName || '').toLowerCase().startsWith(needle))
      .slice(0, lim)
      .map(p => ({ playerId: p.playerId, displayName: p.displayName, color: p.color, level: p.level || 1 }));
  },
  async rotateToken(playerId, token) {
    const p = mem.players.get(playerId);
    if (!p) return false;
    p.token = token;
    return true;
  },
  async saveFeedback(entry) { mem.feedback.push({ ...entry }); return entry; },
  async listFeedback(limit = 50) {
    const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 50));
    return mem.feedback.slice(-lim).reverse();
  },
  async saveClub(club) { mem.clubs.set(club.id, { ...club, members: [...(club.members || [])] }); return mem.clubs.get(club.id); },
  async getClub(id) { return mem.clubs.get(id) || null; },
  async getClubByTag(tag) {
    const needle = String(tag || '').toUpperCase();
    for (const c of mem.clubs.values()) if (c.tag === needle) return c;
    return null;
  },
  async listClubs(limit = 50) {
    const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    return [...mem.clubs.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(0, lim);
  },
  async deleteClub(id) { mem.clubs.delete(id); },
  async deletePlayer(playerId) {
    mem.players.delete(playerId);
    mem.history.delete(playerId);
    mem.races = mem.races.filter(r => r.playerId !== playerId);
    mem.feedback = mem.feedback.filter(f => f.playerId !== playerId);
  },
  async updateProfile(playerId, fields) {
    const p = mem.players.get(playerId);
    if (!p) return null;
    if (fields.displayName !== undefined) p.displayName = fields.displayName;
    if (fields.color !== undefined) p.color = fields.color;
    if (fields.decal !== undefined) p.decal = fields.decal;
    if (fields.accent !== undefined) p.accent = fields.accent;
    if (fields.car !== undefined) p.car = fields.car;
    return p;
  },
  async playerCount() { return mem.players.size; },
  async saveTicket(t) { mem.tickets.set(t.ticketId, t); },
  async getTicket(id) { return mem.tickets.get(id) || null; },
  async deleteTicket(id) { mem.tickets.delete(id); removeFromQueue(id); },
  async queueAdd(id) { if (!mem.queue.includes(id)) mem.queue.push(id); },
  async queueList() { return [...mem.queue]; },
  async queueRemove(id) { removeFromQueue(id); },
  async saveLobby(l) { mem.lobbies.set(l.lobbyId, l); },
  async getLobby(id) { return mem.lobbies.get(id) || null; },
  async pushRace(r) {
    if (r.playerId && mem.races.some(x => x.raceId === r.raceId && x.playerId === r.playerId)) return false;
    mem.races.push(r);
    return true;
  },
  async raceCount() { return mem.races.length; },
  async racesByTrack() {
    const out = {};
    for (const r of mem.races) { const k = r.trackId || 'unknown'; out[k] = (out[k] || 0) + 1; }
    return out;
  },
  async pushHistory(pid, rec) {
    if (!mem.history.has(pid)) mem.history.set(pid, []);
    mem.history.get(pid).unshift(rec);
  },
  async getHistory(pid) { return mem.history.get(pid) || []; },
  async getLeaderboard(trackId, limit = 10, offset = 0, mode = null, sinceMs = null) {
    const best = new Map();
    for (const r of mem.races) {
      if (r.trackId !== trackId || (mode && r.mode !== mode) || !r.playerId || !(r.durationMs > 0)) continue;
      if (sinceMs && !(Date.parse(r.finishedAt) >= sinceMs)) continue;
      const cur = best.get(r.playerId);
      if (!cur || r.durationMs < cur.timeMs) best.set(r.playerId, {
        playerId: r.playerId,
        displayName: (mem.players.get(r.playerId) || {}).displayName || 'Racer',
        timeMs: r.durationMs, raceId: r.raceId, finishedAt: r.finishedAt,
      });
    }
    return [...best.values()].sort((a, b) => a.timeMs - b.timeMs).slice(offset, offset + limit);
  },
};
function removeFromQueue(id) { const i = mem.queue.indexOf(id); if (i >= 0) mem.queue.splice(i, 1); }

const redisStore = {
  async savePlayer(p) {
    await redisCmd('HSET', 'frf:players:index', p.playerId, '1');
    await redisCmd('SET', 'frf:player:' + p.playerId, JSON.stringify(p));
    if (p.token) await redisCmd('SET', 'frf:token:' + p.token, p.playerId);
    if (p.email) await redisCmd('SET', 'frf:email:' + String(p.email).toLowerCase(), p.playerId);
  },
  async getPlayer(id) { return j(await redisCmd('GET', 'frf:player:' + id)); },
  async getPlayerByToken(token) {
    if (!token) return null;
    const pid = await redisCmd('GET', 'frf:token:' + token);
    return pid ? j(await redisCmd('GET', 'frf:player:' + pid)) : null;
  },
  async getPlayerByEmail(email) {
    if (!email) return null;
    const pid = await redisCmd('GET', 'frf:email:' + String(email).toLowerCase());
    return pid ? j(await redisCmd('GET', 'frf:player:' + pid)) : null;
  },
  async searchPlayers(q, limit = 10) {
    const needle = String(q || '').toLowerCase();
    if (!needle) return [];
    const lim = Math.max(1, Math.min(50, parseInt(limit, 10) || 10));
    const ids = await redisCmd('HKEYS', 'frf:players:index');
    const out = [];
    for (const id of ids) {
      const p = j(await redisCmd('GET', 'frf:player:' + id));
      if (p && (p.displayName || '').toLowerCase().startsWith(needle)) {
        out.push({ playerId: p.playerId, displayName: p.displayName, color: p.color, level: p.level || 1 });
        if (out.length >= lim) break;
      }
    }
    return out;
  },
  async saveFeedback(entry) {
    await redisCmd('RPUSH', 'frf:feedback', JSON.stringify(entry));
    return entry;
  },
  async listFeedback(limit = 50) {
    const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 50));
    const items = await redisCmd('LRANGE', 'frf:feedback', -lim, -1);
    return (items || []).map(x => j(x)).reverse();
  },
  async saveClub(club) {
    await redisCmd('HSET', 'frf:clubs:index', club.id, '1');
    await redisCmd('SET', 'frf:club:' + club.id, JSON.stringify(club));
    await redisCmd('SET', 'frf:clubtag:' + String(club.tag).toUpperCase(), club.id);
    return club;
  },
  async getClub(id) { return j(await redisCmd('GET', 'frf:club:' + id)); },
  async getClubByTag(tag) {
    const id = await redisCmd('GET', 'frf:clubtag:' + String(tag || '').toUpperCase());
    return id ? redisStore.getClub(id) : null;
  },
  async listClubs(limit = 50) {
    const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    const ids = await redisCmd('HKEYS', 'frf:clubs:index');
    const out = [];
    for (const id of ids) {
      const c = j(await redisCmd('GET', 'frf:club:' + id));
      if (c) out.push(c);
    }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(0, lim);
  },
  async deleteClub(id) {
    const c = await redisStore.getClub(id);
    await redisCmd('HDEL', 'frf:clubs:index', id);
    await redisCmd('DEL', 'frf:club:' + id);
    if (c) await redisCmd('DEL', 'frf:clubtag:' + String(c.tag).toUpperCase());
  },
  async deletePlayer(playerId) {
    const p = await redisStore.getPlayer(playerId);
    await redisCmd('DEL', 'frf:player:' + playerId);
    await redisCmd('HDEL', 'frf:players:index', playerId);
    if (p && p.token) await redisCmd('DEL', 'frf:token:' + p.token);
    if (p && p.email) await redisCmd('DEL', 'frf:email:' + String(p.email).toLowerCase());
    await redisCmd('DEL', 'frf:history:' + playerId);
    const races = ((await redisCmd('LRANGE', 'frf:races', 0, -1)) || []).map(x => j(x)).filter(r => r && r.playerId !== playerId);
    await redisCmd('DEL', 'frf:races');
    for (const r of races) await redisCmd('RPUSH', 'frf:races', JSON.stringify(r));
    const fb = ((await redisCmd('LRANGE', 'frf:feedback', 0, -1)) || []).map(x => j(x)).filter(f => f && f.playerId !== playerId);
    await redisCmd('DEL', 'frf:feedback');
    for (const f of fb) await redisCmd('RPUSH', 'frf:feedback', JSON.stringify(f));
  },
  async rotateToken(playerId, token) {
    const p = await redisStore.getPlayer(playerId);
    if (!p) return false;
    if (p.token) await redisCmd('DEL', 'frf:token:' + p.token);
    p.token = token;
    await redisStore.savePlayer(p);
    return true;
  },
  async updateProfile(playerId, fields) {
    const p = await redisStore.getPlayer(playerId);
    if (!p) return null;
    if (fields.displayName !== undefined) p.displayName = fields.displayName;
    if (fields.color !== undefined) p.color = fields.color;
    if (fields.decal !== undefined) p.decal = fields.decal;
    if (fields.accent !== undefined) p.accent = fields.accent;
    if (fields.car !== undefined) p.car = fields.car;
    await redisStore.savePlayer(p);
    return p;
  },
  async playerCount() { return Number(await redisCmd('HLEN', 'frf:players:index')); },
  async saveTicket(t) { await redisCmd('SET', 'frf:ticket:' + t.ticketId, JSON.stringify(t), 'EX', 3600); },
  async getTicket(id) { return j(await redisCmd('GET', 'frf:ticket:' + id)); },
  async deleteTicket(id) { await redisCmd('DEL', 'frf:ticket:' + id); await redisCmd('LREM', 'frf:queue', 0, id); },
  async queueAdd(id) { await redisCmd('RPUSH', 'frf:queue', id); },
  async queueList() { return (await redisCmd('LRANGE', 'frf:queue', 0, -1)) || []; },
  async queueRemove(id) { await redisCmd('LREM', 'frf:queue', 0, id); },
  async saveLobby(l) { await redisCmd('SET', 'frf:lobby:' + l.lobbyId, JSON.stringify(l), 'EX', 86400); },
  async getLobby(id) { return j(await redisCmd('GET', 'frf:lobby:' + id)); },
  async pushRace(r) {
    if (r.playerId) {
      const all = ((await redisCmd('LRANGE', 'frf:races', 0, -1)) || []).map(x => JSON.parse(x));
      if (all.some(x => x.raceId === r.raceId && x.playerId === r.playerId)) return false;
    }
    await redisCmd('RPUSH', 'frf:races', JSON.stringify(r));
    return true;
  },
  async raceCount() { return Number(await redisCmd('LLEN', 'frf:races')); },
  async racesByTrack() {
    const all = ((await redisCmd('LRANGE', 'frf:races', 0, -1)) || []).map(x => JSON.parse(x));
    const out = {};
    for (const r of all) { const k = r.trackId || 'unknown'; out[k] = (out[k] || 0) + 1; }
    return out;
  },
  async pushHistory(pid, rec) { await redisCmd('LPUSH', 'frf:history:' + pid, JSON.stringify(rec)); },
  async getHistory(pid) { return ((await redisCmd('LRANGE', 'frf:history:' + pid, 0, -1)) || []).map(x => JSON.parse(x)); },
  async getLeaderboard(trackId, limit = 10, offset = 0, mode = null, sinceMs = null) {
    const all = ((await redisCmd('LRANGE', 'frf:races', 0, -1)) || []).map(x => JSON.parse(x));
    const best = new Map();
    for (const r of all) {
      if (r.trackId !== trackId || (mode && r.mode !== mode) || !r.playerId || !(r.durationMs > 0)) continue;
      if (sinceMs && !(Date.parse(r.finishedAt) >= sinceMs)) continue;
      const cur = best.get(r.playerId);
      if (!cur || r.durationMs < cur.timeMs) best.set(r.playerId, {
        playerId: r.playerId, displayName: 'Racer',
        timeMs: r.durationMs, raceId: r.raceId, finishedAt: r.finishedAt,
      });
    }
    const out = [...best.values()].sort((a, b) => a.timeMs - b.timeMs).slice(offset, offset + limit);
    for (const e of out) { const p = await redisStore.getPlayer(e.playerId); if (p) e.displayName = p.displayName; }
    return out;
  },
};

/* XP/levels — keep in sync with server/store.js */
function levelForXp(xp) {
  const x = Math.max(0, xp | 0);
  return Math.min(50, Math.floor(Math.sqrt(x / 100)) + 1);
}
function xpForRace(record) {
  let g = 100;
  if (record.playerPosition === 1) g += 50;
  else if (record.playerPosition && record.playerPosition <= 3) g += 25;
  return g;
}

/* Achievements — keep in sync with server/store.js */
const ACHIEVEMENTS = [
  { id: 'first-win', name: 'First Victory', desc: 'Win a race', test: (p, r) => r.playerPosition === 1 },
  { id: 'ten-wins', name: 'Winner ×10', desc: 'Win 10 races', test: p => p.wins >= 10 },
  { id: 'fifty-races', name: 'Getting Warmed Up', desc: 'Finish 50 races', test: p => p.races >= 50 },
  { id: 'hundred-races', name: 'Seasoned Racer', desc: 'Finish 100 races', test: p => p.races >= 100 },
  { id: 'level-5', name: 'Rising Star', desc: 'Reach level 5', test: p => (p.level || 1) >= 5 },
  { id: 'level-10', name: 'Veteran', desc: 'Reach level 10', test: p => (p.level || 1) >= 10 },
  { id: 'all-tracks', name: 'Grand Tourer', desc: 'Record a result on every track', test: (p, r, ctx) => ctx.tracks.size >= 5 },
  { id: 'all-modes', name: 'Versatile', desc: 'Record results in 4+ different modes', test: (p, r, ctx) => ctx.modes.size >= 4 },
  { id: 'podium-5', name: 'Podium Regular', desc: 'Finish on the podium 5 times', test: (p, r, ctx) => ctx.podiums >= 5 },
  { id: 'stunt-1000', name: 'Stunt Machine', desc: 'Score 1,000+ stunt points in one race', test: (p, r) => (r.stuntScore || 0) >= 1000 },
];
function evaluateAchievements(pl, record, records) {
  const have = new Set(pl.achievements || []);
  const ctx = {
    tracks: new Set(records.map(r => r.trackId).filter(Boolean)),
    modes: new Set(records.map(r => r.mode).filter(Boolean)),
    podiums: records.filter(r => r.playerPosition && r.playerPosition <= 3).length,
  };
  const out = [];
  for (const a of ACHIEVEMENTS) if (!have.has(a.id) && a.test(pl, record, ctx)) out.push(a.id);
  return out;
}

module.exports = { store, redisAvailable: useRedis, levelForXp, xpForRace, ACHIEVEMENTS, evaluateAchievements };
