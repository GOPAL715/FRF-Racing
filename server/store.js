#!/usr/bin/env node
/**
 * FRF Race — persistence layer.
 *
 * One async interface, two implementations:
 *   JsonStore  players/results in a JSON file (zero-dependency default, as before)
 *   PgStore    PostgreSQL via `pg` (enabled when DATABASE_URL is set)
 *
 * Interface (all return Promises):
 *   createPlayer({playerId, displayName, color, token, createdAt})
 *   getPlayer(playerId)          -> player|null  (includes token/races/wins)
 *   getPlayerByToken(token)      -> player|null  (Bearer auth for the API/WS)
 *   searchPlayers(q, limit)      -> [{playerId, displayName, color, level}] name-prefix matches
 *   getPlayerByEmail(email)      -> account player|null (login/register)
 *   rotateToken(playerId, token) -> replaces the stored opaque token
 *   updateProfile(playerId, {displayName?, color?}) -> updated player|null
 *   recordRace(record)           -> inserts result; bumps player races/wins/xp/level if known
 *   getLeaderboard(trackId, limit) -> [{playerId, displayName, timeMs, raceId, finishedAt}] best per player
 *   racesByTrack()               -> {trackId: count} (metrics)
 *   getHistory(playerId)         -> [record] newest first
 *   countPlayers() / countRaces()
 *   saveVerifiedResult(record)   -> authoritative placements from a race-server
 *                                   room, keyed by raceId (shared across instances
 *                                   so any instance can verify a results POST)
 *   getVerifiedResult(raceId)    -> record|null
 *   saveFeedback(entry)          -> stored beta-feedback entry {id, playerId, category, message, rating, createdAt}
 *   listFeedback(limit)          -> [entry] newest first (ops review)
 *   deletePlayer(playerId)       -> removes player + races + history + feedback (clubs handled by route layer)
 *   saveClub(club) / getClub(id) / getClubByTag(tag) / listClubs(limit) / deleteClub(id)
 *                                -> racing clubs {id, name, tag, leaderId, members:[playerId], createdAt}
 *   close()
 *
 * The HTTP layer (server.js) only ever talks to this interface, so swapping
 * stores — or running several API instances over one PostgreSQL — is config,
 * not code. Matchmaking/lobby sharing lives in queue.js (Redis when REDIS_URL
 * is set, in-memory otherwise).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'data.json');

/* XP/levels: level = floor(sqrt(xp/100))+1 capped at 50 (L2@100, L3@400,
 * L5@1600, L10@8100). Awarded inside recordRace so dedupe counts once. */
function levelForXp(xp) {
  const x = Math.max(0, xp | 0);
  return Math.min(50, Math.floor(Math.sqrt(x / 100)) + 1);
}
function xpForRace(record) {
  let g = 100; // finish bonus
  if (record.playerPosition === 1) g += 50;
  else if (record.playerPosition && record.playerPosition <= 3) g += 25;
  return g;
}

/* Achievements: server-evaluated milestones, unlocked inside recordRace
 * (dedupe-safe) from the player's counters + record history. test(pl, record,
 * {tracks, modes, podiums}) — sets derived from all of the player's records. */
const ACHIEVEMENTS = [
  { id: 'first-win', name: 'First Victory', desc: 'Win a race', test: (p, r) => r.playerPosition === 1 },
  { id: 'ten-wins', name: 'Winner ×10', desc: 'Win 10 races', test: p => p.wins >= 10 },
  { id: 'fifty-races', name: 'Getting Warmed Up', desc: 'Finish 50 races', test: p => p.races >= 50 },
  { id: 'hundred-races', name: 'Seasoned Racer', desc: 'Finish 100 races', test: p => p.races >= 100 },
  { id: 'level-5', name: 'Rising Star', desc: 'Reach level 5', test: p => (p.level || 1) >= 5 },
  { id: 'level-10', name: 'Veteran', desc: 'Reach level 10', test: p => (p.level || 1) >= 10 },
  { id: 'all-tracks', name: 'Grand Tourer', desc: 'Record a result on every track', test: (p, r, ctx) => ctx.tracks.size >= 6 },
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

/* ---------------- JSON file store (default) ---------------- */
class JsonStore {
  /** @param file path to data.json, or null for pure in-memory (tests) */
  constructor(file = DATA_FILE) {
    this.file = file;
    this.data = { players: {}, races: [], history: {}, verified: {}, feedback: [], clubs: {} };
    if (file) {
      try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* start empty */ }
      this.data.players = this.data.players || {};
      this.data.races = this.data.races || [];
      this.data.history = this.data.history || {};
      this.data.verified = this.data.verified || {};
      this.data.feedback = this.data.feedback || [];
      this.data.clubs = this.data.clubs || {};
    }
  }
  save() {
    if (!this.file) return;
    try { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2)); } catch { /* ephemeral ok */ }
  }
  async createPlayer(p) {
    this.data.players[p.playerId] = { ...p, createdAt: p.createdAt || new Date().toISOString(), races: 0, wins: 0, xp: 0, level: 1, achievements: [], car: p.car === 'muscle' ? 'muscle' : 'sport' };
    this.data.history[p.playerId] = this.data.history[p.playerId] || [];
    this.save();
    return this.data.players[p.playerId];
  }
  async getPlayer(playerId) { return this.data.players[playerId] || null; }
  async searchPlayers(q, limit = 10) {
    const needle = String(q || '').toLowerCase();
    if (!needle) return [];
    const lim = Math.max(1, Math.min(50, parseInt(limit, 10) || 10));
    return Object.values(this.data.players)
      .filter(p => (p.displayName || '').toLowerCase().startsWith(needle))
      .slice(0, lim)
      .map(p => ({ playerId: p.playerId, displayName: p.displayName, color: p.color, level: p.level || 1 }));
  }
  async getPlayerByEmail(email) {
    if (!email) return null;
    const needle = String(email).toLowerCase();
    for (const p of Object.values(this.data.players)) if (p.email && p.email.toLowerCase() === needle) return p;
    return null;
  }
  async getPlayerByToken(token) {
    if (!token) return null;
    for (const p of Object.values(this.data.players)) if (p.token === token) return p;
    return null;
  }
  async rotateToken(playerId, token) {
    const p = this.data.players[playerId];
    if (!p) return false;
    p.token = token;
    this.save();
    return true;
  }
  async updateProfile(playerId, fields) {
    const p = this.data.players[playerId];
    if (!p) return null;
    if (fields.displayName !== undefined) p.displayName = fields.displayName;
    if (fields.color !== undefined) p.color = fields.color;
    if (fields.decal !== undefined) p.decal = fields.decal;
    if (fields.accent !== undefined) p.accent = fields.accent;
    if (fields.car !== undefined) p.car = fields.car;
    this.save();
    return p;
  }
  async ping() { return true; }
  async recordRace(record) {
    // Idempotent per (raceId, playerId): server auto-record + client submit
    // of the same verified race must count exactly once.
    if (record.playerId && this.data.races.some(r => r.raceId === record.raceId && r.playerId === record.playerId)) return false;
    this.data.races.push(record);
    if (record.playerId && this.data.players[record.playerId]) {
      const pl = this.data.players[record.playerId];
      pl.races++; if (record.playerPosition === 1) pl.wins++;
      pl.xp = (pl.xp || 0) + xpForRace(record); pl.level = levelForXp(pl.xp);
      const mine = this.data.races.filter(r => r.playerId === pl.playerId);
      pl.achievements = [...new Set([...(pl.achievements || []), ...evaluateAchievements(pl, record, mine)])];
      (this.data.history[pl.playerId] = this.data.history[pl.playerId] || []).unshift(record);
    }
    this.save();
    return true;
  }
  async getHistory(playerId) { return this.data.history[playerId] || []; }
  async getLeaderboard(trackId, limit = 10, offset = 0, mode = null, sinceMs = null) {
    const best = new Map();
    for (const r of this.data.races) {
      if (r.trackId !== trackId || (mode && r.mode !== mode) || !r.playerId || !(r.durationMs > 0)) continue;
      if (sinceMs && !(Date.parse(r.finishedAt) >= sinceMs)) continue;
      const cur = best.get(r.playerId);
      if (!cur || r.durationMs < cur.timeMs) best.set(r.playerId, {
        playerId: r.playerId,
        displayName: (this.data.players[r.playerId] || {}).displayName || 'Racer',
        timeMs: r.durationMs, raceId: r.raceId, finishedAt: r.finishedAt,
      });
    }
    return [...best.values()].sort((a, b) => a.timeMs - b.timeMs).slice(offset, offset + limit);
  }
  async saveVerifiedResult(record) {
    this.data.verified[record.raceId] = record;
    const keys = Object.keys(this.data.verified);
    while (keys.length > 500) delete this.data.verified[keys.shift()]; // evict oldest, like race-server's cache
    this.save();
  }
  async getVerifiedResult(raceId) { return this.data.verified[raceId] || null; }
  async countPlayers() { return Object.keys(this.data.players).length; }
  async countRaces() { return this.data.races.length; }
  async racesByTrack() {
    const out = {};
    for (const r of this.data.races) { const k = r.trackId || 'unknown'; out[k] = (out[k] || 0) + 1; }
    return out;
  }
  async saveFeedback(entry) {
    const stored = { ...entry };
    this.data.feedback.push(stored);
    this.save();
    return stored;
  }
  async listFeedback(limit = 50) {
    const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 50));
    return this.data.feedback.slice(-lim).reverse();
  }
  async saveClub(club) {
    this.data.clubs[club.id] = { ...club, members: [...(club.members || [])] };
    this.save();
    return this.data.clubs[club.id];
  }
  async getClub(id) { return this.data.clubs[id] || null; }
  async getClubByTag(tag) {
    const needle = String(tag || '').toUpperCase();
    return Object.values(this.data.clubs).find(c => c.tag === needle) || null;
  }
  async listClubs(limit = 50) {
    const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    return Object.values(this.data.clubs)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, lim);
  }
  async deleteClub(id) { delete this.data.clubs[id]; this.save(); }
  async deletePlayer(playerId) {
    delete this.data.players[playerId];
    delete this.data.history[playerId];
    this.data.races = this.data.races.filter(r => r.playerId !== playerId);
    this.data.feedback = (this.data.feedback || []).filter(f => f.playerId !== playerId);
    this.save();
  }
  async close() { /* nothing to release */ }
}

/* ---------------- PostgreSQL store ---------------- */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
  player_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  color TEXT NOT NULL,
  token TEXT NOT NULL,
  races INT NOT NULL DEFAULT 0,
  wins INT NOT NULL DEFAULT 0,
  xp INT NOT NULL DEFAULT 0,
  level INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE players ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE players ADD COLUMN IF NOT EXISTS pass_hash TEXT;
ALTER TABLE players ADD COLUMN IF NOT EXISTS xp INT NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS achievements JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE players ADD COLUMN IF NOT EXISTS level INT NOT NULL DEFAULT 1;
ALTER TABLE players ADD COLUMN IF NOT EXISTS decal TEXT NOT NULL DEFAULT 'none';
ALTER TABLE players ADD COLUMN IF NOT EXISTS car TEXT NOT NULL DEFAULT 'sport';
ALTER TABLE players ADD COLUMN IF NOT EXISTS accent TEXT NOT NULL DEFAULT '#ffd23f';
CREATE UNIQUE INDEX IF NOT EXISTS players_email_uidx ON players(email);
CREATE TABLE IF NOT EXISTS races (
  id BIGSERIAL PRIMARY KEY,
  race_id TEXT NOT NULL,
  player_id TEXT,
  player_position INT,
  duration_ms BIGINT NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'circuit',
  laps INT,
  penalty_seconds INT NOT NULL DEFAULT 0,
  stunt_score INT NOT NULL DEFAULT 0,
  verified BOOLEAN NOT NULL DEFAULT false,
  placements JSONB NOT NULL DEFAULT '[]'::jsonb,
  finished_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE races ADD COLUMN IF NOT EXISTS track_id TEXT;
CREATE INDEX IF NOT EXISTS races_player_finished_idx ON races(player_id, finished_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS races_track_duration_idx ON races(track_id, duration_ms);
CREATE INDEX IF NOT EXISTS players_name_lower_idx ON players (lower(display_name));
-- Dedupe any pre-existing double-submits, then enforce (race_id, player_id)
-- uniqueness so auto-record + client submit can never double-count.
DELETE FROM races a USING races b
  WHERE a.id > b.id AND a.race_id = b.race_id AND a.player_id = b.player_id AND a.player_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS races_race_player_uidx ON races(race_id, player_id);
CREATE TABLE IF NOT EXISTS verified_results (
  race_id TEXT PRIMARY KEY,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  player_id TEXT,
  category TEXT NOT NULL DEFAULT 'other',
  message TEXT NOT NULL,
  rating INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feedback_created_idx ON feedback(created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS clubs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tag TEXT NOT NULL UNIQUE,
  leader_id TEXT NOT NULL,
  members JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

function rowToClub(r) {
  return {
    id: r.id, name: r.name, tag: r.tag, leaderId: r.leader_id,
    members: Array.isArray(r.members) ? r.members : [],
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
  };
}
function rowToPlayer(r) {
  return {
    playerId: r.player_id, displayName: r.display_name, color: r.color, token: r.token,
    email: r.email || null, passHash: r.pass_hash || null,
    races: r.races, wins: r.wins, xp: r.xp || 0, level: r.level || levelForXp(r.xp || 0), achievements: r.achievements || [], decal: r.decal || 'none', accent: r.accent || '#ffd23f', car: r.car === 'muscle' ? 'muscle' : 'sport',
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
  };
}
function rowToRecord(r) {
  return {
    raceId: r.race_id, playerId: r.player_id, playerPosition: r.player_position,
    durationMs: Number(r.duration_ms), mode: r.mode, laps: r.laps, trackId: r.track_id || null,
    penaltySeconds: r.penalty_seconds, stuntScore: r.stunt_score, verified: r.verified,
    placements: r.placements,
    finishedAt: r.finished_at instanceof Date ? r.finished_at.toISOString() : r.finished_at,
  };
}

class PgStore {
  /** @param connectionString postgres://... (DATABASE_URL) */
  constructor(connectionString) {
    const { Pool } = require('pg'); // required lazily: JSON mode needs no deps
    this.pool = new Pool({ connectionString });
    // Idempotent schema setup, retried: several instances booting at once can
    // race CREATE TABLE IF NOT EXISTS (duplicate pg_type entry) — a retry settles it.
    const setup = async (attempt = 1) => {
      try { await this.pool.query(SCHEMA); }
      catch (err) {
        if (attempt >= 3) throw err;
        await new Promise(r => setTimeout(r, 300 * attempt));
        return setup(attempt + 1);
      }
    };
    this.ready = setup();
    this.ready.catch(err => console.error('[store] PostgreSQL schema setup failed:', err.message));
  }
  async createPlayer(p) {
    await this.ready;
    const createdAt = p.createdAt || new Date().toISOString();
    await this.pool.query(
      'INSERT INTO players (player_id, display_name, color, token, races, wins, created_at, email, pass_hash) VALUES ($1,$2,$3,$4,0,0,$5,$6,$7)',
      [p.playerId, p.displayName, p.color, p.token, createdAt, p.email || null, p.passHash || null]);
    return this.getPlayer(p.playerId);
  }
  async getPlayer(playerId) {
    await this.ready;
    const { rows } = await this.pool.query('SELECT * FROM players WHERE player_id = $1', [playerId]);
    return rows.length ? rowToPlayer(rows[0]) : null;
  }
  async getPlayerByToken(token) {
    await this.ready;
    if (!token) return null;
    const { rows } = await this.pool.query('SELECT * FROM players WHERE token = $1', [token]);
    return rows.length ? rowToPlayer(rows[0]) : null;
  }
  async getPlayerByEmail(email) {
    await this.ready;
    if (!email) return null;
    const { rows } = await this.pool.query('SELECT * FROM players WHERE lower(email) = lower($1)', [email]);
    return rows.length ? rowToPlayer(rows[0]) : null;
  }
  async searchPlayers(q, limit = 10) {
    await this.ready;
    const needle = String(q || '').toLowerCase().replace(/[%_\\]/g, '\\$&');
    if (!needle) return [];
    const lim = Math.max(1, Math.min(50, parseInt(limit, 10) || 10));
    const { rows } = await this.pool.query(
      `SELECT player_id, display_name, color, level FROM players WHERE lower(display_name) LIKE $1 || '%' ESCAPE '\\' ORDER BY display_name LIMIT $2`,
      [needle, lim]);
    return rows.map(r => ({ playerId: r.player_id, displayName: r.display_name, color: r.color, level: r.level || 1 }));
  }
  async rotateToken(playerId, token) {
    await this.ready;
    const { rowCount } = await this.pool.query('UPDATE players SET token = $2 WHERE player_id = $1', [playerId, token]);
    return rowCount > 0;
  }
  async updateProfile(playerId, fields) {
    await this.ready;
    const { rows } = await this.pool.query(
      `UPDATE players SET display_name = COALESCE($2, display_name), color = COALESCE($3, color),
             decal = COALESCE($4, decal), accent = COALESCE($5, accent), car = COALESCE($6, car)
       WHERE player_id = $1 RETURNING *`,
      [playerId, fields.displayName ?? null, fields.color ?? null, fields.decal ?? null, fields.accent ?? null, fields.car ?? null]);
    return rows.length ? rowToPlayer(rows[0]) : null;
  }
  async ping() {
    await this.ready;
    await this.pool.query('SELECT 1');
    return true;
  }
  async recordRace(record) {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO races (race_id, player_id, player_position, duration_ms, mode, laps,
           penalty_seconds, stunt_score, verified, placements, finished_at, track_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (race_id, player_id) DO NOTHING`,
        [record.raceId, record.playerId || null, record.playerPosition ?? null,
         record.durationMs ?? 0, record.mode || 'circuit', record.laps ?? null,
         record.penaltySeconds ?? 0, record.stuntScore ?? 0, !!record.verified,
         JSON.stringify(record.placements || []), record.finishedAt || new Date().toISOString(),
         record.trackId || null]);
      const inserted = ins.rowCount > 0;
      if (inserted && record.playerId) {
        await client.query(
          `UPDATE players SET races = races + 1, wins = wins + $2, xp = xp + $3,
             level = LEAST(50, FLOOR(SQRT((xp + $3)::float / 100)) + 1)::int
           WHERE player_id = $1`,
          [record.playerId, record.playerPosition === 1 ? 1 : 0, xpForRace(record)]);
        const prow = (await client.query('SELECT races, wins, level, achievements FROM players WHERE player_id = $1 FOR UPDATE', [record.playerId])).rows[0];
        if (prow) {
          const hrows = (await client.query('SELECT mode, track_id, player_position, stunt_score FROM races WHERE player_id = $1', [record.playerId])).rows;
          const mine = hrows.map(r => ({ mode: r.mode, trackId: r.track_id, playerPosition: r.player_position, stuntScore: r.stunt_score }));
          const pl = { races: prow.races, wins: prow.wins, level: prow.level, achievements: prow.achievements || [] };
          const unlocked = evaluateAchievements(pl, record, mine);
          if (unlocked.length) {
            await client.query('UPDATE players SET achievements = $2 WHERE player_id = $1',
              [record.playerId, JSON.stringify([...pl.achievements, ...unlocked])]);
          }
        }
      }
      await client.query('COMMIT');
      return inserted;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { client.release(); }
  }
  async getHistory(playerId) {
    await this.ready;
    const { rows } = await this.pool.query(
      'SELECT * FROM races WHERE player_id = $1 ORDER BY finished_at DESC, id DESC LIMIT 100', [playerId]);
    return rows.map(rowToRecord);
  }
  async getLeaderboard(trackId, limit = 10, offset = 0, mode = null, sinceMs = null) {
    await this.ready;
    const { rows } = await this.pool.query(
      `SELECT player_id, display_name, time_ms, race_id, finished_at FROM (
         SELECT DISTINCT ON (r.player_id) r.player_id, p.display_name,
                r.duration_ms AS time_ms, r.race_id, r.finished_at
         FROM races r LEFT JOIN players p ON p.player_id = r.player_id
         WHERE r.track_id = $1 AND ($4::text IS NULL OR r.mode = $4) AND r.duration_ms > 0 AND r.player_id IS NOT NULL
           AND ($5::timestamptz IS NULL OR r.finished_at >= $5)
         ORDER BY r.player_id, r.duration_ms ASC
       ) best ORDER BY time_ms ASC, finished_at ASC LIMIT $2 OFFSET $3`,
      [trackId, limit, offset, mode, sinceMs ? new Date(sinceMs).toISOString() : null]);
    return rows.map(r => ({
      playerId: r.player_id, displayName: r.display_name || 'Racer',
      timeMs: Number(r.time_ms), raceId: r.race_id,
      finishedAt: r.finished_at instanceof Date ? r.finished_at.toISOString() : r.finished_at,
    }));
  }
  async saveVerifiedResult(record) {
    await this.ready;
    await this.pool.query(
      `INSERT INTO verified_results (race_id, record) VALUES ($1, $2::jsonb)
       ON CONFLICT (race_id) DO UPDATE SET record = EXCLUDED.record, created_at = now()`,
      [record.raceId, JSON.stringify(record)]);
  }
  async getVerifiedResult(raceId) {
    await this.ready;
    const { rows } = await this.pool.query('SELECT record FROM verified_results WHERE race_id = $1', [raceId]);
    return rows.length ? rows[0].record : null;
  }
  async countPlayers() {
    await this.ready;
    const { rows } = await this.pool.query('SELECT count(*)::int AS n FROM players');
    return rows[0].n;
  }
  async countRaces() {
    await this.ready;
    const { rows } = await this.pool.query('SELECT count(*)::int AS n FROM races');
    return rows[0].n;
  }
  async racesByTrack() {
    await this.ready;
    const { rows } = await this.pool.query('SELECT COALESCE(track_id, $1) AS track_id, count(*)::int AS n FROM races GROUP BY track_id', ['unknown']);
    const out = {};
    for (const r of rows) out[r.track_id] = r.n;
    return out;
  }
  async saveFeedback(entry) {
    await this.ready;
    await this.pool.query(
      'INSERT INTO feedback (id, player_id, category, message, rating, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [entry.id, entry.playerId || null, entry.category || 'other', entry.message, entry.rating ?? null, entry.createdAt || new Date().toISOString()]);
    return entry;
  }
  async listFeedback(limit = 50) {
    await this.ready;
    const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 50));
    const { rows } = await this.pool.query('SELECT * FROM feedback ORDER BY created_at DESC, id DESC LIMIT $1', [lim]);
    return rows.map(r => ({
      id: r.id, playerId: r.player_id, category: r.category, message: r.message, rating: r.rating,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    }));
  }
  async saveClub(club) {
    await this.ready;
    await this.pool.query(
      `INSERT INTO clubs (id, name, tag, leader_id, members, created_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, leader_id = EXCLUDED.leader_id, members = EXCLUDED.members`,
      [club.id, club.name, club.tag, club.leaderId, JSON.stringify(club.members || []), club.createdAt || new Date().toISOString()]);
    return club;
  }
  async getClub(id) {
    await this.ready;
    const { rows } = await this.pool.query('SELECT * FROM clubs WHERE id = $1', [id]);
    return rows.length ? rowToClub(rows[0]) : null;
  }
  async getClubByTag(tag) {
    await this.ready;
    const { rows } = await this.pool.query('SELECT * FROM clubs WHERE upper(tag) = upper($1)', [String(tag || '')]);
    return rows.length ? rowToClub(rows[0]) : null;
  }
  async listClubs(limit = 50) {
    await this.ready;
    const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    const { rows } = await this.pool.query('SELECT * FROM clubs ORDER BY created_at ASC, id ASC LIMIT $1', [lim]);
    return rows.map(rowToClub);
  }
  async deleteClub(id) {
    await this.ready;
    await this.pool.query('DELETE FROM clubs WHERE id = $1', [id]);
  }
  async deletePlayer(playerId) {
    await this.ready;
    await this.pool.query('DELETE FROM races WHERE player_id = $1', [playerId]);
    await this.pool.query('DELETE FROM feedback WHERE player_id = $1', [playerId]);
    await this.pool.query('DELETE FROM players WHERE player_id = $1', [playerId]);
  }
  async close() { await this.pool.end().catch(() => {}); }
}

/** Default factory: PostgreSQL when DATABASE_URL is set, else the JSON file. */
function createStoreFromEnv(env = process.env) {
  if (env.DATABASE_URL) return new PgStore(env.DATABASE_URL);
  return new JsonStore();
}

module.exports = { JsonStore, PgStore, createStoreFromEnv, DATA_FILE, levelForXp, xpForRace, ACHIEVEMENTS, evaluateAchievements };
