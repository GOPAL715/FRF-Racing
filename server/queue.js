#!/usr/bin/env node
/**
 * FRF Race — matchmaking backend (tickets, queue, lobbies).
 *
 * One async interface, two implementations:
 *   MemoryBackend  Maps in-process (zero-dependency default, as before)
 *   RedisBackend   shared state in Redis via `ioredis` (enabled when REDIS_URL
 *                  is set) — tickets/lobbies are JSON records, the waiting
 *                  queue is a sorted set scored by creation time, and the
 *                  matcher runs under a leader lock so N API instances can
 *                  share one queue without double-matching.
 *
 * Interface (all async):
 *   createTicket(ticket) / getTicket(id) / saveTicket(ticket) / deleteTicket(id)
 *   queuedTickets()              -> tickets with status 'queued'
 *   saveParty(party) / getParty(id) / getPartyByCode(code) / deleteParty(id)
 *   getPartyByPlayer(playerId)   -> party a player belongs to (party queue)
 *   saveLobby(lobby) / getLobby(id)
 *   registerRoom(raceId, info) / unregisterRoom(raceId) / listRooms()
 *                                -> cross-instance race-room registry (which
 *                                   instance hosts which room)
 *   claimRoom(raceId, token)     -> atomic ownership claim (first writer wins,
 *                                   short TTL refreshed by the owner); losers
 *                                   proxy their clients to the owner.
 *                                   refreshClaim/releaseClaim manage the lease
 *   publish(channel, msg) / subscribe(channel, handler)
 *                                -> relay transport (Redis pub/sub) used to
 *                                   proxy inputs/snapshots to the room owner.
 *                                   Memory backend has no publish (relay off)
 *   runAsLeader(fn, scope)       -> runs fn() iff this instance holds the
 *                                   matcher lock for `scope` (a region);
 *                                   memory backend: always. Per-region locks
 *                                   stop one region's leader starving others.
 *   close()
 *
 * Note: a race *room* simulates on exactly one owner instance (first
 * claimRoom wins); clients on other instances are proxied via the relay
 * channels above, so no sticky sessions are needed with Redis.
 */
'use strict';
const crypto = require('crypto');

const TICKET_TTL_S = 600;   // tickets/lobbies expire; polls happen within seconds
const LOBBY_TTL_S = 900;
const LOCK_KEY = 'frf:matcher:leader';
const LOCK_PX = 4000;       // leader lease; refreshed every matcher tick (~200 ms)
const EXTEND_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const ticketKey = id => 'frf:ticket:' + id;
const PARTY_TTL_S = 7200; // parties idle-expire after 2 h
const partyKey = id => 'frf:party:' + id;
const partyCodeKey = code => 'frf:partycode:' + code;
const partyPlayerKey = pid => 'frf:partyplayer:' + pid;
const lobbyKey = id => 'frf:lobby:' + id;
const roomKey = id => 'frf:room:' + id;
const QUEUE_KEY = 'frf:queue';
const ROOM_TTL_S = 3600; // rooms live minutes; the registry entry just needs to outlive them
const CLAIM_TTL_S = 90;  // ownership lease; owner refreshes every ~30 s while the room lives
const claimKey = id => 'frf:roomclaim:' + id;
const REFRESH_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";

/* ---------------- In-memory backend (default) ---------------- */
class MemoryBackend {
  constructor() {
    this.tickets = new Map();
    this.lobbies = new Map();
    this.rooms = new Map();
    this.claims = new Map();
    this.parties = new Map();
  }
  async createTicket(t) { this.tickets.set(t.ticketId, t); }
  async getTicket(id) { return this.tickets.get(id) || null; }
  async saveTicket(t) { this.tickets.set(t.ticketId, t); }
  async deleteTicket(id) { this.tickets.delete(id); }
  async queuedTickets() { return [...this.tickets.values()].filter(t => t.status === 'queued'); }
  async saveParty(p) { this.parties.set(p.partyId, p); }
  async getParty(id) { return this.parties.get(id) || null; }
  async getPartyByCode(code) { return [...this.parties.values()].find(p => p.code === code) || null; }
  async deleteParty(id) { this.parties.delete(id); }
  async getPartyByPlayer(playerId) { return [...this.parties.values()].find(p => p.members.includes(playerId)) || null; }
  async saveLobby(l) { this.lobbies.set(l.lobbyId, l); }
  async getLobby(id) { return this.lobbies.get(id) || null; }
  async registerRoom(id, info) { this.rooms.set(id, info); }
  async unregisterRoom(id) { this.rooms.delete(id); }
  async listRooms() { return [...this.rooms.values()]; }
  async getRoom(id) { return this.rooms.get(id) || null; }
  async claimRoom(id, token) {
    if (this.claims.has(id)) return false;
    this.claims.set(id, token);
    return true;
  }
  async refreshClaim(id, token) { return this.claims.get(id) === token; }
  async releaseClaim(id, token) {
    if (this.claims.get(id) === token) { this.claims.delete(id); return true; }
    return false;
  }
  async ping() { return true; }
  /** Drop stale tickets (>10 min) and lobbies (>1 h) so a long-running
   *  single instance doesn't accumulate them forever. Redis has native TTLs. */
  async prune(nowMs = Date.now()) {
    let removed = 0;
    for (const [id, t] of this.tickets) {
      if (nowMs - (t.createdAt || 0) > 600000) { this.tickets.delete(id); removed++; }
    }
    for (const [id, l] of this.lobbies) {
      const ts = Date.parse(l.createdAt || '');
      if (Number.isFinite(ts) && nowMs - ts > 3600000) { this.lobbies.delete(id); removed++; }
    }
    for (const [id, p] of this.parties) {
      if (nowMs - (p.createdAtMs || 0) > PARTY_TTL_S * 1000) { this.parties.delete(id); removed++; }
    }
    return removed;
  }
  async runAsLeader(fn, _scope) { await fn(); return true; }
  async close() { /* nothing to release */ }
}

/* ---------------- Redis backend ---------------- */
class RedisBackend {
  /** @param urlOrClient redis:// connection string, or a connected ioredis client */
  constructor(urlOrClient) {
    if (typeof urlOrClient === 'string') {
      const Redis = require('ioredis'); // lazy: memory mode needs no deps
      this.redis = new Redis(urlOrClient);
    } else {
      this.redis = urlOrClient;
    }
    this.lockToken = crypto.randomBytes(8).toString('hex');
    this._lockScopes = new Set();
    // ioredis surfaces connection problems as 'error' events — log, never crash
    this.redis.on('error', err => console.error('[queue] redis:', err.message));
  }
  async createTicket(t) {
    const p = this.redis.multi();
    p.set(ticketKey(t.ticketId), JSON.stringify(t), 'EX', TICKET_TTL_S);
    p.zadd(QUEUE_KEY, t.createdAt, t.ticketId);
    await p.exec();
  }
  async getTicket(id) {
    const raw = await this.redis.get(ticketKey(id));
    return raw ? JSON.parse(raw) : null;
  }
  async saveTicket(t) {
    const p = this.redis.multi();
    p.set(ticketKey(t.ticketId), JSON.stringify(t), 'EX', TICKET_TTL_S);
    if (t.status === 'queued') p.zadd(QUEUE_KEY, t.createdAt, t.ticketId);
    else p.zrem(QUEUE_KEY, t.ticketId);
    await p.exec();
  }
  async deleteTicket(id) {
    await this.redis.multi().del(ticketKey(id)).zrem(QUEUE_KEY, id).exec();
  }
  async queuedTickets() {
    const ids = await this.redis.zrange(QUEUE_KEY, 0, -1);
    if (!ids.length) return [];
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.get(ticketKey(id));
    const results = await pipe.exec();
    const out = [];
    results.forEach(([err, raw], i) => {
      if (err || !raw) return;
      const t = JSON.parse(raw);
      if (t.status === 'queued') out.push(t);
    });
    return out;
  }
  async saveParty(p) {
    const m = this.redis.multi();
    m.set(partyKey(p.partyId), JSON.stringify(p), 'EX', PARTY_TTL_S);
    m.set(partyCodeKey(p.code), p.partyId, 'EX', PARTY_TTL_S);
    for (const pid of p.members) m.set(partyPlayerKey(pid), p.partyId, 'EX', PARTY_TTL_S);
    await m.exec();
  }
  async getParty(id) {
    const raw = await this.redis.get(partyKey(id));
    return raw ? JSON.parse(raw) : null;
  }
  async getPartyByCode(code) {
    const id = await this.redis.get(partyCodeKey(code));
    return id ? this.getParty(id) : null;
  }
  async getPartyByPlayer(playerId) {
    const id = await this.redis.get(partyPlayerKey(playerId));
    return id ? this.getParty(id) : null;
  }
  async deleteParty(id) {
    const p = await this.getParty(id);
    const m = this.redis.multi();
    m.del(partyKey(id));
    if (p) {
      m.del(partyCodeKey(p.code));
      for (const pid of p.members) m.del(partyPlayerKey(pid));
    }
    await m.exec();
  }
  async saveLobby(l) { await this.redis.set(lobbyKey(l.lobbyId), JSON.stringify(l), 'EX', LOBBY_TTL_S); }
  async getLobby(id) {
    const raw = await this.redis.get(lobbyKey(id));
    return raw ? JSON.parse(raw) : null;
  }
  async getRoom(id) {
    const raw = await this.redis.get(roomKey(id));
    return raw ? JSON.parse(raw) : null;
  }
  async claimRoom(id, token) {
    const r = await this.redis.set(claimKey(id), token, 'EX', CLAIM_TTL_S, 'NX');
    return r === 'OK';
  }
  async refreshClaim(id, token) {
    return (await this.redis.eval(REFRESH_LUA, 1, claimKey(id), token, CLAIM_TTL_S)) === 1;
  }
  async releaseClaim(id, token) {
    return (await this.redis.eval(RELEASE_LUA, 1, claimKey(id), token)) === 1;
  }
  async publish(channel, msg) { await this.redis.publish(channel, JSON.stringify(msg)); }
  async subscribe(channel, handler) {
    const sub = this.redis.duplicate();
    sub.on('error', err => console.error('[queue] redis sub:', err.message));
    await sub.subscribe(channel);
    sub.on('message', (_ch, raw) => { try { handler(JSON.parse(raw)); } catch { /* ignore bad packet */ } });
    return async () => { try { await sub.unsubscribe(channel); sub.disconnect(); } catch { /* noop */ } };
  }
  async registerRoom(id, info) { await this.redis.set(roomKey(id), JSON.stringify(info), 'EX', ROOM_TTL_S); }
  async unregisterRoom(id) { await this.redis.del(roomKey(id)); }
  async listRooms() {
    const keys = await this.redis.keys(roomKey('*'));
    if (!keys.length) return [];
    const pipe = this.redis.pipeline();
    for (const k of keys) pipe.get(k);
    const results = await pipe.exec();
    const out = [];
    for (const [err, raw] of results) { if (!err && raw) { try { out.push(JSON.parse(raw)); } catch { /* skip bad entry */ } } }
    return out;
  }
  async ping() { return (await this.redis.ping()) === 'PONG'; }
  async prune() { return 0; } // Redis TTLs already bound ticket/lobby lifetime
  async runAsLeader(fn, scope) {
    const key = scope ? LOCK_KEY + ':' + scope : LOCK_KEY;
    let hold = 0;
    try { hold = await this.redis.eval(EXTEND_LUA, 1, key, this.lockToken, LOCK_PX); } catch { hold = 0; }
    if (!hold) {
      const got = await this.redis.set(key, this.lockToken, 'NX', 'PX', LOCK_PX);
      hold = got === 'OK' ? 1 : 0;
    }
    if (!hold) return false;
    this._lockScopes.add(key);
    await fn();
    return true;
  }
  async close() {
    for (const key of this._lockScopes) {
      try { await this.redis.eval(RELEASE_LUA, 1, key, this.lockToken); } catch { /* noop */ }
    }
    try { this.redis.disconnect(); } catch { /* noop */ }
  }
}

/** Default factory: Redis when REDIS_URL is set, else in-memory. */
function createBackendFromEnv(env = process.env) {
  if (env.REDIS_URL) return new RedisBackend(env.REDIS_URL);
  return new MemoryBackend();
}

module.exports = { MemoryBackend, RedisBackend, createBackendFromEnv };
