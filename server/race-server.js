#!/usr/bin/env node
/**
 * FRF Race — realtime race server (WebSocket, zero dependencies).
 *
 * This is the multiplayer-prototype counterpart of the browser client's local
 * simulation: ONE authoritative simulation per race room, running at a fixed
 * 30 ticks/s. Clients send {type:'input', gas, brake, left, right, drift} and
 * occasional {type:'reset'}; the server simulates every car (humans + bot
 * field), validates progress/pickups/finishes, and broadcasts snapshots.
 * Clients predict their own car locally and reconcile against these.
 *
 * Connect: ws://<api-host>/race  then first message:
 *   {type:'join', raceId, playerId, name, color:'#ff8c1a', mode, laps}
 * Messages from server:
 *   {type:'welcome', id, phase, humans}
 *   {type:'starting'}                       (countdown begins — sync your GO)
 *   {type:'state', tick, simTime, phase, racers:[{id,name,color,x,z,y,yaw,
 *     speedF,vx,vz,progress,place,finished,finishTime,fx:{boost,shield,grip}}],
 *     events:[{type:'pickup'|'finished', ...}]}
 *
 * Room lifecycle: waiting -> countdown (3 s, cars locked) -> racing ->
 * finished (broadcast tails 5 s, then sockets close). A room starts when
 * 2 humans are in, or 5 s after the first human. Field rules: a solo human
 * gets 5 bots (6 total); multiplayer rooms contain ONLY connected humans.
 */
'use strict';
const crypto = require('crypto');
const { createTrack, validateTrackPoints, TRACK_DEFS } = require('./track');
const BUILTIN_TRACK_IDS = new Set(TRACK_DEFS.map(t => t.id)); // coast/canyon/forest/harbor/ice/city — single source of truth

const TICK_HZ = 30;
const DT = 1 / TICK_HZ;
const DRIFT_HEAT_S = 90; // Drift King: heats last 90 s, placements by score
const PURSUIT_HEAT_S = 90; // Pursuit: 90 s hunt; the slot-0 racer tags runners by proximity
const TAG_RADIUS_M = 5; // hunter tags a runner within this 2D distance
const MAX_HUMANS_PER_ROOM = 8; // matches the lobby field cap (server.js RACE_SIZE)
const COUNTDOWN_S = 3.0; // matches the client's 3-2-1-GO (its timer shows GO at 3.0 s)
// Latency hardening: a human's last input is trusted for at most this many
// ticks (~0.73 s at 30 Hz) after receipt. Legit clients send at ~20 Hz (plus
// on-change), so delayed-but-continuous inputs never hit the limit; a stalled
// or half-open connection instead coasts to a stop rather than driving blind.
const INPUT_STALE_TICKS = 22;
const EMPTY_INPUT = Object.freeze({ gas: false, brake: false, left: false, right: false, drift: false });
// Quick-chat presets are indices into the client's preset list (server only
// validates range + relays the index — never free text).
const CHAT_PRESET_COUNT = 8;
const CHAT_COOLDOWN_MS = 700;
// Weather grip factors — keep in sync with WEATHERS in game.js (identical
// lateral-grip formula on client prediction and here).
const WEATHER_GRIP = { clear: 1, rain: 0.7, dusk: 0.92, night: 0.95 };
// Largest single WebSocket frame / assembled fragmented message we accept —
// client messages are a few hundred bytes; anything far bigger is abuse.
const MAX_PAYLOAD_BYTES = 16384;
const MAX_FRAG_BYTES = 65536;
const ROAD_HALF = 10, RUNOFF_MAX = 19; // keep in sync with game.js
const BOT_NAMES = ['Vex', 'Nova', 'Blaze', 'Riko', 'Talon', 'Mira', 'Juno'];
const BOT_COLORS = [0x2e7bff, 0xff2e4d, 0x2ee66b, 0xb44dff, 0x22d3ee, 0xf5f5f5, 0xff6ec7];
const BOT_LANES = [-3.4, 3.2, -1.2, 4.2, 0.4, -4.4, 1.8];
const PICKUP_DEFS = [
  { frac: 0.16, type: 'boost' }, { frac: 0.31, type: 'shield' }, { frac: 0.39, type: 'handling' },
  { frac: 0.56, type: 'boost' }, { frac: 0.64, type: 'shield' }, { frac: 0.83, type: 'handling' },
  { frac: 0.93, type: 'boost' },
];

/* ---------------- Minimal RFC 6455 implementation ---------------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WSConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragBytes = 0;
    this.msgTimes = [];      // timestamps of recent messages (rate limiting)
    this.msgRateLimit = 0;   // max messages/sec; 0 = unlimited (set by attach)
    this.closed = false;
    this.onmessage = null;
    this.onclose = null;
    socket.on('data', d => this.feed(d));
    socket.on('close', () => this.emitClose());
    socket.on('error', () => this.emitClose());
  }
  emitClose() { if (!this.closed) { this.closed = true; this.onclose && this.onclose(); } }
  feed(data) {
    this.buf = Buffer.concat([this.buf, data]);
    for (;;) {
      const frame = this.nextFrame();
      if (!frame) break;
      this.handle(frame);
      if (this.closed) break;
    }
  }
  nextFrame() {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const op = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < off + 2) return null; len = b.readUInt16BE(off); off += 2; }
    else if (len === 127) { if (b.length < off + 8) return null; len = Number(b.readBigUInt64BE(off)); off += 8; }
    if (len > MAX_PAYLOAD_BYTES) { this.buf = Buffer.alloc(0); this.close(); return null; }
    let mask = null;
    if (masked) { if (b.length < off + 4) return null; mask = b.subarray(off, off + 4); off += 4; }
    if (b.length < off + len) return null;
    let payload = Buffer.from(b.subarray(off, off + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    this.buf = b.subarray(off + len);
    return { fin, op, payload };
  }
  handle({ fin, op, payload }) {
    if (op === 0x9) return this.sendFrame(0xA, payload);       // ping -> pong
    if (op === 0xA) return;                                     // pong
    if (op === 0x8) { this.close(); return; }                   // close
    if (op === 0x0 || op === 0x1 || op === 0x2) {
      this.fragBytes += payload.length;
      if (this.fragBytes > MAX_FRAG_BYTES) { this.close(); return; }
      if (this.msgRateLimit > 0) {
        const now = Date.now();
        this.msgTimes = this.msgTimes.filter(t => now - t < 1000);
        this.msgTimes.push(now);
        if (this.msgTimes.length > this.msgRateLimit) { this.close(); return; }
      }
      this.fragments.push(payload);
      if (!fin) return;
      const full = Buffer.concat(this.fragments).toString('utf8');
      this.fragments = [];
      this.fragBytes = 0;
      this.onmessage && this.onmessage(full);
    }
  }
  sendFrame(op, payloadBuf) {
    if (this.closed || this.socket.destroyed) return;
    // Slow-client backpressure: shed text frames (snapshots) beyond 256KB of
    // socket buffer instead of queueing unboundedly. Control/close frames
    // (op != 0x1) always go through; clients interpolate the gap.
    if (op === 0x1 && this.socket.writableLength > 262144) return;
    const len = payloadBuf.length;
    let header;
    if (len < 126) { header = Buffer.from([0x80 | op, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | op; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    try { this.socket.write(Buffer.concat([header, payloadBuf])); } catch { this.emitClose(); }
  }
  send(obj) { this.sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }
  close() { try { this.sendFrame(0x8, Buffer.alloc(0)); this.socket.end(); } catch { /* noop */ } this.emitClose(); }
}

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/* ---------------- Race simulation (mirrors game.js physics) ---------------- */
function gridSlot(i) {
  return { startS: -14 - Math.floor(i / 2) * 7, lane: i % 2 === 0 ? -2.8 : 2.8 };
}

class RaceRoom {
  constructor(track, raceId, opts) {
    this.track = track;
    this.raceId = raceId;
    this.mode = opts.mode || 'circuit';
    this.weather = WEATHER_GRIP[opts.weather] !== undefined ? opts.weather : 'clear';
    this.gripFactor = WEATHER_GRIP[this.weather] * (track.grip || 1);
    this.private = !!opts.code; // private-code rooms wait for friends instead of bot-filling quickly
    this.laps = Math.max(1, Math.min(5, parseInt(opts.laps, 10) || 3));
    this.phase = 'waiting';           // waiting | countdown | racing | finished
    this.simTime = 0;
    this.countdownLeft = 0;
    this.tick = 0;
    this.racers = new Map();          // id -> racer
    this.spectators = new Map();      // key (conn or relay connId) -> conn
    this.events = [];
    this.firstJoinAt = Date.now();
    this.twoHumansAt = 0;
    this.finishedAt = 0;
    this.finishCounter = 0;
    this.onResults = typeof opts.onResults === 'function' ? opts.onResults : null;
    this.results = null;
    this.pickups = PICKUP_DEFS.map((d, i) => {
      const lane = i % 2 ? 3.2 : -3.2;
      const { pos } = track.posFromS(track.trackLen * d.frac, lane);
      return { ...d, x: pos.x, z: pos.z, active: true, respawnAt: 0 };
    });
    this.rampsS = [track.trackLen * 0.46, track.trackLen * 0.71];
    this._snapshotEvery = 1; // set by attachRaceServer when shedding under load
    this._nextElimAt = 20;   // elimination mode: first elimination at simTime 20s
    this.hunterId = null;    // pursuit mode: slot-0 racer hunts the others
    this.tags = 0;           // pursuit mode: successful tags this run
    this.run = 0;            // rematch run counter — results ids get ':rN' suffixes
    this.rematchVotes = new Set();
  }

  humans() { return [...this.racers.values()].filter(r => !r.isBot); }

  /** Store a human's latest input and restart its freshness budget. Inputs
   *  older than INPUT_STALE_TICKS are ignored by stepHuman (see constant). */
  setInput(r, input) {
    const i = input || {};
    r.input = { gas: !!i.gas, brake: !!i.brake, left: !!i.left, right: !!i.right, drift: !!i.drift };
    r.inputAgeTicks = 0;
  }

  addHuman(conn, msg) {
    const id = String(msg.playerId || ('p_' + crypto.randomBytes(4).toString('hex')));
    const existing = this.racers.get(id);
    if (existing) { existing.conn = conn; existing.connected = true; return existing; }
    // Admission cap: lobbies hold at most 8 humans, and direct WS joins must
    // not bypass that (grid slots are allocated per human). Reconnects of
    // existing racers above are always allowed.
    if (this.humans().length >= MAX_HUMANS_PER_ROOM) return null;
    // Preferred grid slot comes from the lobby order; fall back to first free slot.
    const usedSlots = new Set([...this.racers.values()].map(x => x.slot));
    let slot = Number.isInteger(msg.slot) ? msg.slot : -1;
    if (slot < 0 || slot > 7 || usedSlots.has(slot)) { slot = 0; while (usedSlots.has(slot)) slot++; }
    const { startS, lane } = gridSlot(slot);
    const r = this.newRacer({
      id, name: (msg.name || 'Racer').toString().slice(0, 20), color: parseInt(String(msg.color || '#ff8c1a').replace('#', ''), 16) || 0xff8c1a, isBot: false, startS, lane, slot,
      decal: ['none', 'stripe', 'twin', 'side', 'spoiler'].includes(msg.decal) ? msg.decal : 'none',
      accent: /^#[0-9a-fA-F]{6}$/.test(msg.accent || '') ? msg.accent : '#ffd23f',
      car: msg.car === 'muscle' ? 'muscle' : 'sport',
    });
    r.conn = conn; r.connected = true; this.setInput(r, EMPTY_INPUT);
    this.racers.set(id, r);
    if (this.humans().length >= 2 && !this.twoHumansAt) this.twoHumansAt = Date.now();
    this.broadcast({ type: 'lobby', humans: this.humans().length, racers: this.roster() });
    return r;
  }

  roster() { return [...this.racers.values()].map(r => ({ id: r.id, name: r.name, color: r.color, isBot: r.isBot, decal: r.decal || 'none', accent: r.accent || '#ffd23f', car: r.car === 'muscle' ? 'muscle' : 'sport' })); }

  newRacer(def) {
    const { pos, tan } = this.track.posFromS(def.startS, def.lane);
    return {
      ...def, x: pos.x, z: pos.z, yaw: this.track.yawOf(tan),
      vx: 0, vz: 0, y: 0, vy: 0, airborne: false, airTime: 0,
      s: def.startS, lane: def.lane, progress: def.startS,
      lastIdx: this.track.idxFromS(def.startS),
      lastCpCount: Math.floor(def.startS / (this.track.trackLen / 8)), lastCpS: def.startS,
      finished: false, finishTime: Infinity, place: 0, speedF: 0, eliminated: false,
      fx: { boostEnd: -1, shieldEnd: -1, handlingEnd: -1 },
      penalty: 0, skill: def.skill || 28, phase: def.phase || 0,
      driftScore: 0, driftChainT: 0, driftIdleT: 0,
      tagged: false, taggedAt: 0, // pursuit mode
      lastRampHit: -10, connected: !!def.isBot, inputAgeTicks: 0,
    };
  }

  fillBots(targetTotal = 6) {
    let bi = 0;
    while (this.racers.size < targetTotal) {
      const usedSlots = new Set([...this.racers.values()].map(x => x.slot));
      let slot = 0; while (usedSlots.has(slot)) slot++;
      const { startS } = gridSlot(slot);
      const lane = BOT_LANES[bi % BOT_LANES.length];
      const r = this.newRacer({
        id: 'bot_' + bi + '_' + crypto.randomBytes(2).toString('hex'),
        name: BOT_NAMES[bi % BOT_NAMES.length], color: BOT_COLORS[bi % BOT_COLORS.length],
        isBot: true, startS, lane, slot,
        skill: 21.5 + (bi % 4) * 1.4 + (bi === 0 ? 1.0 : 0), phase: bi * 1.7,
        car: bi % 2 ? 'muscle' : 'sport',
      });
      this.racers.set(r.id, r);
      bi++;
    }
  }

  broadcast(obj) {
    for (const r of this.humans()) if (r.conn && r.connected) r.conn.send(obj);
    for (const c of this.spectators.values()) { try { c.send(obj); } catch { /* spectator gone */ } }
  }

  /** Quick-chat: relay a preset index (validated, cooldown-limited). */
  relayChat(fromId, fromName, preset) {
    if (!Number.isInteger(preset) || preset < 0 || preset >= CHAT_PRESET_COUNT) return;
    if (!this._chatLast) this._chatLast = new Map();
    const key = fromId || ('spec:' + fromName);
    const now = Date.now();
    if (now - (this._chatLast.get(key) || 0) < CHAT_COOLDOWN_MS) return;
    this._chatLast.set(key, now);
    this.broadcast({ type: 'chat', from: fromId || null, name: String(fromName || 'Racer').slice(0, 24), preset });
  }

  /** Effective results id for the current run (rematches get ':rN'). */
  resultRaceId() { return this.run > 0 ? this.raceId + ':r' + this.run : this.raceId; }

  /** Rematch voting: finished humans vote; all-yes restarts the same room. */
  castRematchVote(racer) {
    if (this.phase !== 'racing' || !racer || !racer.finished || racer.isBot) return;
    this.rematchVotes.add(racer.id);
    this.broadcastRematch();
    this.checkRematch();
  }
  broadcastRematch() {
    const hs = this.humans().filter(r => r.connected);
    this.broadcast({
      type: 'rematch',
      votes: hs.filter(r => this.rematchVotes.has(r.id)).length,
      needed: Math.max(1, hs.length),
      voters: hs.filter(r => this.rematchVotes.has(r.id)).map(r => r.name),
    });
  }
  checkRematch() {
    if (this.phase !== 'racing') return;
    const hs = this.humans().filter(r => r.connected);
    if (hs.length && hs.every(r => r.finished && this.rematchVotes.has(r.id))) this.restartForRematch();
  }
  restartForRematch() {
    this.run++;
    this.rematchVotes.clear();
    this.finishedAt = 0;
    this.finishCounter = 0;
    this._nextElimAt = 20;
    this.simTime = 0;
    this.events = [];
    for (const p of this.pickups) { p.active = true; p.respawnAt = 0; }
    for (const r of this.racers.values()) {
      const { pos, tan } = this.track.posFromS(r.startS, r.lane);
      r.x = pos.x; r.z = pos.z; r.yaw = this.track.yawOf(tan);
      r.vx = 0; r.vz = 0; r.y = 0; r.vy = 0; r.airborne = false; r.airTime = 0;
      r.s = r.startS; r.progress = r.startS; r.lastIdx = this.track.idxFromS(r.startS);
      r.lastCpCount = Math.floor(r.startS / (this.track.trackLen / 8)); r.lastCpS = r.startS;
      r.finished = false; r.finishTime = Infinity; r.place = 0; r.speedF = 0; r.eliminated = false;
      r.fx = { boostEnd: -1, shieldEnd: -1, handlingEnd: -1 };
      r.penalty = 0; r.inputAgeTicks = 0;
      r.driftScore = 0; r.driftChainT = 0; r.driftIdleT = 0;
      r.tagged = false; r.taggedAt = 0;
      this.setInput(r, EMPTY_INPUT);
    }
    this.phase = 'countdown';
    this.countdownLeft = COUNTDOWN_S;
    this.broadcast({ type: 'starting', countdown: COUNTDOWN_S, raceId: this.resultRaceId(), rematch: true });
  }

  addSpectator(conn, key) { this.spectators.set(key, conn); }
  removeSpectator(key) { this.spectators.delete(key); }

  step(now) {
    this.tick++;
    if (this.phase === 'waiting') {
      const twoIn = this.humans().length >= 2;
      if (twoIn && !this.twoHumansAt) this.twoHumansAt = now;
      const readyAt = this.twoHumansAt ? this.twoHumansAt + 800 : 0;
      const soloTimeoutMs = this.private ? 600000 : 5000; // private: wait up to 10 min for a friend
      if ((twoIn && now >= readyAt) || now - this.firstJoinAt > soloTimeoutMs) {
        this.phase = 'countdown'; this.countdownLeft = COUNTDOWN_S;
        // Field rules: solo player gets 5 bots (6 total). Multiplayer races
        // contain ONLY the connected humans — never bots.
        if (this.humans().length < 2) this.fillBots(6);
        this.broadcast({ type: 'starting', countdown: COUNTDOWN_S });
      }
    } else if (this.phase === 'countdown') {
      this.countdownLeft -= DT;
      if (this.countdownLeft <= 0) {
        this.phase = 'racing'; this.simTime = 0;
        if (this.mode === 'pursuit') {
          const h = [...this.racers.values()].find(r => r.slot === 0) || this.humans()[0] || null;
          this.hunterId = h ? h.id : null;
          this.tags = 0;
        }
        this.broadcast({ type: 'go' });
      }
    } else if (this.phase === 'racing') {
      this.simTime += DT;
      for (const r of this.racers.values()) {
        if (r.isBot) this.stepBot(r); else this.stepHuman(r);
      }
      this.checkPickups();
      if (this.mode === 'elimination') this.stepElimination();
      if (this.mode === 'pursuit') this.stepPursuit();
      if (this.mode === 'drift' && this.simTime >= DRIFT_HEAT_S) {
        const ordered = [...this.racers.values()].sort((a, b) => (b.driftScore || 0) - (a.driftScore || 0));
        ordered.forEach((r, i) => {
          if (!r.finished) {
            r.finished = true;
            r.finishTime = this.simTime + r.penalty;
            r.place = i + 1;
            this.events.push({ type: 'finished', id: r.id, position: r.place, time: +r.finishTime.toFixed(3) });
          }
        });
        this.finishCounter = ordered.length;
      }
      // Race ends 5 s after the last connected human finishes (or is eliminated)
      const hs = this.humans().filter(r => r.connected);
      if (hs.length && hs.every(r => r.finished || r.eliminated)) {
        if (!this.finishedAt) this.finishedAt = now;
        else if (now - this.finishedAt > (this.rematchVotes.size ? 30000 : 5000)) {
          this.phase = 'finished';
          this.results = this.collectResults(); // authoritative record for the results API
          if (this.onResults) this.onResults(this.resultRaceId(), this.results);
          for (const r of hs) r.conn && r.conn.close();
        }
      }
    }
    if ((this.phase === 'countdown' || this.phase === 'racing') && this.tick % this._snapshotEvery === 0) this.broadcastSnapshot();
  }

  stepBot(r) {
    if (r.eliminated) { r.speedF = 0; return; }
    const leader = Math.max(...[...this.racers.values()].map(x => x.progress));
    let target = r.skill;
    const diff = leader - r.progress;
    if (diff > 90) target += 2.4; else if (diff < -90) target -= 2.0;
    const idx = this.track.idxFromS(r.s);
    target *= (1 - 0.28 * (this.track.curveFactor[idx] || 0));
    if (this.mode === 'pursuit' && r.id !== this.hunterId) {
      if (r.tagged) target *= 0.55; // caught runners limp
      else {
        const hunter = this.hunterId ? this.racers.get(this.hunterId) : null;
        if (hunter && Math.hypot(hunter.x - r.x, hunter.z - r.z) < 30) target += 2; // flee burst
      }
    }
    target = Math.max(17, Math.min(34, target));
    // Bot spacing: ease off instead of overlapping the car ahead on this lane.
    if (this.mode !== 'pursuit') {
      for (const o of this.racers.values()) {
        if (o === r || Math.abs((o.lane || 0) - (r.lane || 0)) > 2) continue;
        const ahead = this.track.wrapDelta(o.s - r.s, this.track.trackLen);
        if (ahead > 0 && ahead < 9) { target = Math.min(target, (o.speedF || o.skill || target) * 0.98); break; }
      }
    }
    const prev = r.s;
    r.s += target * DT; r.progress = r.s; r.speedF = target;
    const lane = Math.max(-5, Math.min(5, r.lane + Math.sin(r.s * 0.015 + r.phase) * 1.7));
    const { pos, tan } = this.track.posFromS(r.s, lane);
    let y = 0;
    for (const rs of this.rampsS) {
      const rel = this.track.wrapDelta(r.s - rs, this.track.trackLen);
      if (rel > -2 && rel < 15) y = Math.sin(((rel + 2) / 17) * Math.PI) * 2.6;
    }
    r.x = pos.x; r.z = pos.z; r.y = y; r.yaw = this.track.yawOf(tan);
    r.vx = Math.sin(r.yaw) * target; r.vz = Math.cos(r.yaw) * target;
    r.lastIdx = this.track.idxFromS(r.s);
    if (this.mode === 'drift') r.driftScore += DT * (r.skill * 0.32) * (0.75 + 0.25 * Math.sin(this.simTime * 0.6 + r.phase * 3));
    this.checkFinish(r, prev);
  }

  stepHuman(r) {
    r.inputAgeTicks = (r.inputAgeTicks || 0) + 1;
    const inp = r.eliminated ? EMPTY_INPUT : (r.inputAgeTicks > INPUT_STALE_TICKS ? EMPTY_INPUT : (r.input || EMPTY_INPUT));
    const t = this.track, now = this.simTime;
    const boosting = now < r.fx.boostEnd, shielded = now < r.fx.shieldEnd, grippy = now < r.fx.handlingEnd;
    let fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
    let speedF = r.vx * fx + r.vz * fz;

    if (!r.airborne) {
      if (inp.gas) { const a = (boosting ? 34 : 21) * DT; r.vx += fx * a; r.vz += fz * a; }
      if (inp.brake) { const a = (speedF > 1 ? -30 : -13) * DT; r.vx += fx * a; r.vz += fz * a; }
      const steer = (inp.left ? 1 : 0) - (inp.right ? 1 : 0);
      const drift = inp.drift && Math.abs(speedF) > 8;
      const sf = Math.max(-1, Math.min(1, Math.abs(speedF) / 9)) * (speedF < -0.5 ? -1 : 1);
      const turn = (drift ? 2.9 : 1.95) * (grippy ? 1.12 : 1);
      r.yaw += steer * turn * sf * DT;
      fx = Math.sin(r.yaw); fz = Math.cos(r.yaw);
      speedF = r.vx * fx + r.vz * fz;
      let latx = r.vx - fx * speedF, latz = r.vz - fz * speedF;
      const gripK = Math.exp(-(drift ? 2.0 : grippy ? 11 : 7) * this.gripFactor * DT);
      if (this.mode === 'drift') {
        const latSpeed = Math.hypot(latx, latz);
        if (drift && latSpeed > 2) {
          r.driftChainT += DT; r.driftIdleT = 0;
          const mult = 1 + Math.min(4, Math.floor(r.driftChainT / 2));
          r.driftScore += latSpeed * 2 * mult * DT;
        } else {
          r.driftIdleT += DT;
          if (r.driftIdleT > 1.5) r.driftChainT = 0;
        }
      }
      latx *= gripK; latz *= gripK;
      r.vx = fx * speedF + latx; r.vz = fz * speedF + latz;
      const dragK = Math.exp(-0.28 * DT);
      r.vx *= dragK; r.vz *= dragK;
      speedF = r.vx * fx + r.vz * fz;
      const maxF = (boosting ? 49 : 34) * (this.mode === 'pursuit' && r.tagged ? 0.55 : 1);
      if (speedF > maxF) { const over = (speedF - maxF) * Math.min(1, DT * 3); r.vx -= fx * over; r.vz -= fz * over; }
      if (speedF < -11) { const over = (-11 - speedF) * Math.min(1, DT * 3); r.vx -= fx * over; r.vz -= fz * over; }
      if (!inp.gas && !inp.brake) { const k = Math.exp(-0.35 * DT); r.vx *= k; r.vz *= k; }
    } else {
      r.vy -= 26 * DT; r.y += r.vy * DT; r.airTime += DT;
      if (r.y <= 0) { r.y = 0; r.airborne = false; r.vy = 0; r.airTime = 0; }
    }

    r.x += r.vx * DT; r.z += r.vz * DT;
    r.speedF = r.vx * Math.sin(r.yaw) + r.vz * Math.cos(r.yaw);

    const prevProgress = r.progress;
    const idx = t.nearestIdx(r.x, r.z, r.lastIdx);
    r.progress += t.wrapDelta(idx - r.lastIdx, t.SAMPLES) * (t.trackLen / t.SAMPLES);
    r.lastIdx = idx;

    const c = t.samples[idx], n = t.normalOf(t.tangents[idx]);
    const latDist = (r.x - c.x) * n.x + (r.z - c.z) * n.z;
    // Anti-cheat: impossible per-tick progress jumps (max legit ≈ 49 m/s × DT,
    // even with sample quantization a >6 m tick can't happen) get clamped.
    const dProg = r.progress - prevProgress;
    if (Math.abs(dProg) > 6) {
      r._teleportStrikes = (r._teleportStrikes || 0) + 1;
      r.progress = prevProgress + Math.sign(dProg) * 6;
      const clamped = t.posFromS(r.progress, latDist);
      r.x = clamped.pos.x; r.z = clamped.pos.z;
      r.vx *= 0.25; r.vz *= 0.25;
      this.events.push({ type: 'anticheat', id: r.id, strikes: r._teleportStrikes });
    }
    if (!r.airborne) {
      if (Math.abs(latDist) > ROAD_HALF + 0.4 && Math.abs(latDist) < RUNOFF_MAX && !shielded) {
        const k = Math.exp(-1.1 * DT); r.vx *= k; r.vz *= k;
      }
      if (Math.abs(latDist) > RUNOFF_MAX) {
        const sign = Math.sign(latDist);
        r.x = c.x + n.x * sign * RUNOFF_MAX; r.z = c.z + n.z * sign * RUNOFF_MAX;
        const outward = (r.vx * n.x + r.vz * n.z) * sign;
        if (outward > 0) { r.vx -= n.x * outward * sign * 1.4; r.vz -= n.z * outward * sign * 1.4; }
      }
    }
    const cpLen = t.trackLen / 8;
    const cpCount = Math.floor(r.progress / cpLen);
    if (cpCount > r.lastCpCount) { r.lastCpCount = cpCount; r.lastCpS = Math.max(r.s, cpCount * cpLen); }
    this.checkFinish(r, prevProgress);

    if (!r.airborne && r.y <= 0.01) {
      for (const rs of this.rampsS) {
        const rel = t.wrapDelta(r.progress - rs, t.trackLen);
        if (Math.abs(rel) < 3.2 && Math.abs(latDist) < 4.6 && this.simTime - r.lastRampHit > 1.2) {
          r.lastRampHit = this.simTime; r.airborne = true; r.airTime = 0;
          r.vy = 6.5 + Math.max(0, r.speedF) * 0.24;
          break;
        }
      }
    }
  }

  /** Elimination mode: every 20 s the lowest-progress active racer is out;
   *  when one remains, they win immediately (last-standing finish). */
  stepElimination() {
    if (this.simTime < this._nextElimAt) return;
    this._nextElimAt += 20;
    const alive = [...this.racers.values()].filter(r => !r.finished && !r.eliminated);
    if (alive.length <= 1) return;
    alive.sort((a, b) => a.progress - b.progress);
    const victim = alive[0];
    victim.eliminated = true;
    this.events.push({ type: 'eliminated', id: victim.id });
    if (alive.length === 2) {
      const w = alive[1];
      w.finished = true;
      w.finishTime = this.simTime + w.penalty;
      w.place = ++this.finishCounter;
      this.events.push({ type: 'finished', id: w.id, position: w.place, time: +w.finishTime.toFixed(3) });
    }
  }

  /** Pursuit survival score (higher = better placement): untagged runners
   *  outscore everyone; the hunter sits between the free and the caught;
   *  tagged runners score by how long they survived. If the hunter tags
   *  everyone, the bonus (200000 band) puts the hunter first. */
  pursuitScore(r) {
    if (r.id === this.hunterId) {
      const allTagged = [...this.racers.values()].every(x => x.id === this.hunterId || x.tagged);
      return (allTagged ? 200000 : 150000) + this.tags * 100;
    }
    if (r.tagged) return Math.round((r.taggedAt || 0) * 1000);
    return 200000 + r.progress;
  }
  pursuitOrder() {
    return [...this.racers.values()].sort((a, b) => this.pursuitScore(b) - this.pursuitScore(a));
  }

  /** Pursuit mode: the hunter tags runners by proximity (tagged runners run
   *  at reduced speed); the heat ends when everyone is tagged or at 90 s. */
  stepPursuit() {
    const hunter = this.hunterId ? this.racers.get(this.hunterId) : null;
    if (!hunter) return;
    for (const r of this.racers.values()) {
      if (r === hunter || r.tagged || r.finished) continue;
      const dx = r.x - hunter.x, dz = r.z - hunter.z;
      if (dx * dx + dz * dz < TAG_RADIUS_M * TAG_RADIUS_M) {
        r.tagged = true; r.taggedAt = this.simTime; this.tags++;
        this.events.push({ type: 'tagged', id: r.id, by: hunter.id, tags: this.tags });
      }
    }
    const allTagged = [...this.racers.values()].every(x => x === hunter || x.tagged);
    if (allTagged || this.simTime >= PURSUIT_HEAT_S) {
      const ordered = this.pursuitOrder();
      ordered.forEach((r, i) => {
        if (!r.finished) {
          r.finished = true;
          r.finishTime = this.simTime + r.penalty;
          r.place = i + 1;
          this.events.push({ type: 'finished', id: r.id, position: r.place, time: +r.finishTime.toFixed(3) });
        }
      });
      this.finishCounter = ordered.length;
    }
  }

  checkFinish(r, prevProgress) {
    if (this.mode === 'drift' || this.mode === 'pursuit') return; // heats end on hunt/timer, placements by score
    if (!r.finished && !r.eliminated && r.progress >= this.laps * this.track.trackLen) {
      r.finished = true;
      r.finishTime = this.simTime + r.penalty;
      r.place = ++this.finishCounter;
      this.events.push({ type: 'finished', id: r.id, position: r.place, time: +r.finishTime.toFixed(3) });
    }
  }

  checkPickups() {
    for (const p of this.pickups) {
      if (!p.active && this.simTime >= p.respawnAt) p.active = true;
      if (!p.active) continue;
      for (const r of this.racers.values()) {
        if (r.isBot || r.y > 2.5) continue;
        const dx = r.x - p.x, dz = r.z - p.z;
        if (dx * dx + dz * dz < 2.5 * 2.5) {
          p.active = false; p.respawnAt = this.simTime + 8;
          if (p.type === 'boost') r.fx.boostEnd = this.simTime + 3;
          if (p.type === 'shield') r.fx.shieldEnd = this.simTime + 6;
          if (p.type === 'handling') r.fx.handlingEnd = this.simTime + 6;
          this.events.push({ type: 'pickup', id: r.id, kind: p.type });
          break;
        }
      }
    }
  }

  applyReset(r) {
    if (this.phase !== 'racing') return;
    const { pos, tan } = this.track.posFromS(r.lastCpS, 0);
    r.x = pos.x; r.z = pos.z; r.yaw = this.track.yawOf(tan);
    r.vx = 0; r.vz = 0; r.y = 0; r.vy = 0; r.airborne = false;
    r.progress = r.lastCpS; r.lastIdx = this.track.idxFromS(r.lastCpS);
    r.penalty += 2;
    this.events.push({ type: 'reset', id: r.id, penalty: r.penalty });
  }

  /** Authoritative placements from the simulation — the results API stores
   *  these instead of trusting client-submitted times for online races. */
  collectResults() {
    if (this.mode === 'pursuit') {
      const ordered = this.pursuitOrder();
      return {
        raceId: this.resultRaceId(), mode: this.mode, laps: this.laps, trackId: this.track.id,
        verifiedAt: new Date().toISOString(),
        placements: ordered.map((r, i) => ({
          playerId: r.id, playerName: r.name, position: i + 1,
          timeMs: Math.max(1000, Math.round(290000 - this.pursuitScore(r))),
          projected: false, score: Math.round(this.pursuitScore(r)),
        })),
      };
    }
    if (this.mode === 'drift') {
      const ordered = [...this.racers.values()].sort((a, b) => (b.driftScore || 0) - (a.driftScore || 0));
      return {
        raceId: this.resultRaceId(), mode: this.mode, laps: this.laps, trackId: this.track.id,
        verifiedAt: new Date().toISOString(),
        placements: ordered.map((r, i) => ({
          playerId: r.id, playerName: r.name, position: i + 1,
          timeMs: Math.max(1000, Math.round(DRIFT_HEAT_S * 1000 - (r.driftScore || 0))),
          projected: false, score: Math.round(r.driftScore || 0),
        })),
      };
    }
    const ordered = this.standings();
    return {
      raceId: this.resultRaceId(), mode: this.mode, laps: this.laps, trackId: this.track.id,
      verifiedAt: new Date().toISOString(),
      placements: ordered.map((r, i) => {
        const projected = !r.finished;
        const remain = Math.max(0, this.laps * this.track.trackLen - r.progress);
        const time = r.finished ? r.finishTime : this.simTime + remain / Math.max(8, r.speedF || r.skill || 25);
        return { playerId: r.id, playerName: r.name, position: i + 1, timeMs: Math.round(time * 1000), projected };
      }),
    };
  }

  standings() {
    const arr = [...this.racers.values()];
    if (this.mode === 'pursuit') {
      arr.sort((a, b) => this.pursuitScore(b) - this.pursuitScore(a));
      arr.forEach((r, i) => r.place = i + 1);
      return arr;
    }
    if (this.mode === 'drift') {
      arr.sort((a, b) => (b.driftScore || 0) - (a.driftScore || 0));
      arr.forEach((r, i) => r.place = i + 1);
      return arr;
    }
    arr.sort((a, b) => {
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      if (a.finished) return -1; if (b.finished) return 1;
      return b.progress - a.progress;
    });
    arr.forEach((r, i) => r.place = i + 1);
    return arr;
  }

  broadcastSnapshot() {
    const ordered = this.standings();
    const state = {
      type: 'state', tick: this.tick, simTime: +this.simTime.toFixed(2), phase: this.phase,
      events: this.events,
      racers: ordered.map(r => ({
        id: r.id, name: r.name, color: r.color, isBot: r.isBot, connected: r.isBot || r.connected,
        decal: r.decal || 'none', accent: r.accent || '#ffd23f', car: r.car === 'muscle' ? 'muscle' : 'sport',
        x: +r.x.toFixed(2), z: +r.z.toFixed(2), y: +r.y.toFixed(2),
        yaw: +r.yaw.toFixed(3), speedF: +r.speedF.toFixed(1),
        vx: +r.vx.toFixed(2), vz: +r.vz.toFixed(2),
        progress: +r.progress.toFixed(1), place: r.place, driftScore: Math.round(r.driftScore || 0), strikes: r._teleportStrikes || 0,
        hunter: r.id === this.hunterId, tagged: !!r.tagged, tags: this.tags,
        finished: r.finished, eliminated: !!r.eliminated, finishTime: r.finished ? +r.finishTime.toFixed(3) : null,
        fx: {
          boost: Math.max(0, +(r.fx.boostEnd - this.simTime).toFixed(2)),
          shield: Math.max(0, +(r.fx.shieldEnd - this.simTime).toFixed(2)),
          grip: Math.max(0, +(r.fx.handlingEnd - this.simTime).toFixed(2)),
        },
      })),
    };
    this.events = [];
    this.broadcast(state);
  }
}

/* ---------------- Attachment ---------------- */
function attachRaceServer(httpServer, opts = {}) {
  const trackCache = new Map();
  const getTrack = (id, customPoints) => {
    if (id === 'custom' && validateTrackPoints(customPoints) === null) return createTrack('custom', customPoints); // not cached (unbounded variety)
    const key = BUILTIN_TRACK_IDS.has(id) ? id : 'coast';
    if (!trackCache.has(key)) trackCache.set(key, createTrack(key));
    return trackCache.get(key);
  };
  const track = getTrack('coast');
  const rooms = new Map();
  /* Cross-instance relay (Redis pub/sub, only when opts.relay is wired by
     server.js): the first instance to claim a raceId owns the simulation;
     other instances proxy their WS clients — inputs/resets/join/leave go to
     the owner via `frf:relay:<raceId>:in`, and every server message for a
     proxied connId comes back via `frf:relay:<raceId>:state`. */
  const relay = opts.relay || null;
  let draining = false; // set on SIGTERM drain: no NEW rooms/claims, live rooms keep simulating
  const relayUnsubs = new Map(); // raceId -> unsubscribe (owner input subs)
  const proxyState = new Map();  // conn -> {raceId, playerId, connId, unsub, retry, watchdog, lastSeen, sawActive}
  const claimTokens = new Map(); // raceId -> ownership lease token (owned rooms)
  const roomInfos = new Map();   // raceId -> registry info (for heartbeat refresh)
  let lastClaimRefreshAt = Date.now();
  const inChannel = raceId => 'frf:relay:' + raceId + ':in';
  const stateChannel = raceId => 'frf:relay:' + raceId + ':state';
  function relayConnFor(raceId, connId) {
    return {
      _relayId: connId,
      send(obj) { Promise.resolve(relay.publish(stateChannel(raceId), { connId, msg: obj })).catch(() => {}); },
      close() { Promise.resolve(relay.publish(stateChannel(raceId), { connId, msg: { type: 'closed' } })).catch(() => {}); },
    };
  }
  function refreshRoomInfo(room) {
    const info = roomInfos.get(room.raceId);
    if (!info || typeof opts.onRoomCreated !== 'function') return;
    info.phase = room.phase;
    info.humans = room.humans().length;
    info.spectators = room.spectators.size;
    Promise.resolve(opts.onRoomCreated(room.raceId, info)).catch(() => {});
  }
  async function ensureOwnerRelay(raceId) {
    if (!relay || relayUnsubs.has(raceId)) return;
    const unsub = await relay.subscribe(inChannel(raceId), pkt => {
      const rm = rooms.get(raceId);
      if (!rm || !pkt) return;
      if (pkt.kind === 'join') {
        const rc = relayConnFor(raceId, pkt.connId);
        const existingRacer = pkt.msg && pkt.msg.playerId ? rm.racers.get(String(pkt.msg.playerId)) : null;
        if (pkt.msg && pkt.msg.spectate && !(existingRacer && existingRacer.connected)) {
          rm.addSpectator(rc, pkt.connId);
          rc.send({ type: 'welcome', spectator: true, id: null, raceId: rm.resultRaceId(), weather: rm.weather, trackId: rm.track.id, phase: rm.phase, humans: rm.humans().length, countdown: rm.phase === 'countdown' ? +rm.countdownLeft.toFixed(2) : null });
          if (rm.phase === 'countdown' || rm.phase === 'racing') rm.broadcastSnapshot();
          refreshRoomInfo(rm);
          return;
        }
        const r = rm.addHuman(rc, pkt.msg || {});
        if (!r) { rc.send({ type: 'error', error: 'room full' }); rc.close(); return; }
        rc.send({ type: 'welcome', id: r.id, raceId: rm.resultRaceId(), weather: rm.weather, trackId: rm.track.id, phase: rm.phase, humans: rm.humans().length, countdown: rm.phase === 'countdown' ? +rm.countdownLeft.toFixed(2) : null });
        if (rm.phase === 'countdown' || rm.phase === 'racing') rm.broadcastSnapshot();
        refreshRoomInfo(rm);
      } else if (pkt.kind === 'input') {
        const r = rm.racers.get(pkt.playerId); if (r) rm.setInput(r, pkt.input || {});
      } else if (pkt.kind === 'reset') {
        const r = rm.racers.get(pkt.playerId); if (r) rm.applyReset(r);
      } else if (pkt.kind === 'chat') {
        const r = pkt.playerId ? rm.racers.get(pkt.playerId) : null;
        rm.relayChat(r ? r.id : null, r ? r.name : 'Spectator', pkt.preset);
      } else if (pkt.kind === 'rematch') {
        const r = pkt.playerId ? rm.racers.get(pkt.playerId) : null; if (r) rm.castRematchVote(r);
      } else if (pkt.kind === 'leave') {
        const r = rm.racers.get(pkt.playerId);
        if (r) { r.connected = false; rm.setInput(r, EMPTY_INPUT); }
        if (pkt.connId) rm.removeSpectator(pkt.connId);
      }
    });
    relayUnsubs.set(raceId, unsub);
  }
  async function startProxy(conn, raceId, joinMsg) {
    const connId = crypto.randomBytes(6).toString('hex');
    const px = {
      raceId, playerId: String(joinMsg.playerId || ''), connId,
      unsub: null, retry: null, watchdog: null, lastSeen: Date.now(), sawActive: false,
    };
    let welcomed = false;
    px.unsub = await relay.subscribe(stateChannel(raceId), pkt => {
      if (!pkt || (pkt.connId !== connId && pkt.connId !== null)) return;
      px.lastSeen = Date.now();
      if (pkt.msg && pkt.msg.type === 'state') px.sawActive = true;
      if (pkt.msg && pkt.msg.type === 'welcome') welcomed = true;
      try { conn.send(pkt.msg); } catch { /* socket gone */ }
      if (pkt.msg && (pkt.msg.type === 'closed' || pkt.msg.type === 'error')) { try { conn.close(); } catch { /* noop */ } }
    });
    // Owner-death detection: once racing, silence >6 s means the owner is
    // gone — close so the client starts its normal reconnect/fallback path
    // instead of hanging on a dead room. (Not armed while merely waiting.)
    px.watchdog = setInterval(() => {
      if (px.sawActive && Date.now() - px.lastSeen > 6000) {
        clearInterval(px.watchdog);
        try { conn.send({ type: 'error', error: 'owner unreachable' }); } catch { /* noop */ }
        try { conn.close(); } catch { /* noop */ }
      }
    }, 1000);
    px.watchdog.unref && px.watchdog.unref();
    const sendJoin = () => Promise.resolve(relay.publish(inChannel(raceId), { kind: 'join', connId, msg: joinMsg })).catch(() => {});
    px.retry = setInterval(() => { if (!welcomed) sendJoin(); else clearInterval(px.retry); }, 500);
    px.retry.unref && px.retry.unref();
    proxyState.set(conn, px);
    await sendJoin();
  }
  const resultsStore = new Map(); // raceId -> verified results (kept after the room closes)
  function recordResults(raceId, record) {
    resultsStore.set(raceId, record);
    while (resultsStore.size > 500) resultsStore.delete(resultsStore.keys().next().value);
    // Persist to the shared store too (when wired by server.js) so a results
    // POST landing on ANOTHER instance can still be verified against this.
    if (typeof opts.onResultsPersist === 'function') {
      Promise.resolve(opts.onResultsPersist(record)).catch(err => console.error('[race-server] persist verified results failed:', err.message));
    }
    // Auto-record the authoritative placements immediately (when wired):
    // results survive even if every client crashes before submitting.
    // Inserts are deduped by (raceId, playerId) in the stores, so the later
    // client submission harmlessly no-ops.
    if (typeof opts.onResultsRecord === 'function') {
      Promise.resolve(opts.onResultsRecord(record)).catch(err => console.error('[race-server] auto-record results failed:', err.message));
    }
  }
  const tickMs = Math.round(1000 / TICK_HZ);
  const maxRooms = opts.maxRooms || 256; // admission cap per instance (DoS/limit guard)
  let snapshotEvery = 1; // adaptive shedding: 2 = snapshots at 15Hz while sim stays 30Hz
  const joinLimitPerMinute = opts.joinLimitPerMinute || 30;
  const joinHits = new Map(); // ip -> [join timestamps in the last minute]
  let tickMsEma = 0; // EWMA of stepAllRooms duration — saturation signal for metrics
  let disconnects = 0; // WS connection closes since boot (churn signal for metrics)

  httpServer.on('upgrade', (req, socket) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return socket.destroy(); }
    if (url.pathname !== '/race') return socket.destroy();
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
    );
    const conn = new WSConn(socket);
    conn.msgRateLimit = opts.maxMessagesPerSecond || 240; // legit clients send <= ~65/s
    let room = null, me = null;

    conn.onmessage = async text => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.type === 'join') {
        // Per-IP join rate limit (checked synchronously before any await, so
        // concurrent join bursts on one socket are counted correctly).
        const ip = socket.remoteAddress || 'unknown';
        const nowMs = Date.now();
        if (joinHits.size > 4096) joinHits.clear();
        const hits = (joinHits.get(ip) || []).filter(t => nowMs - t < 60000);
        hits.push(nowMs); joinHits.set(ip, hits);
        if (hits.length > joinLimitPerMinute) { conn.send({ type: 'error', error: 'rate limited' }); conn.close(); return; }
        // Optional auth hook (wired by server.js): a join claiming a playerId
        // must present that player's guest token — no racing as someone else.
        if (typeof opts.validatePlayer === 'function' && msg.playerId) {
          let ok = false;
          try { ok = await opts.validatePlayer(String(msg.playerId), String(msg.token || '')); } catch { ok = false; }
          if (!ok) { conn.send({ type: 'error', error: 'unauthorized' }); conn.close(); return; }
        }
        const raceId = String(msg.raceId || 'room-' + crypto.randomBytes(3).toString('hex'));
        room = rooms.get(raceId);
        if (!room && draining) { conn.send({ type: 'error', error: 'server draining' }); conn.close(); return; }
        if (!room && rooms.size >= maxRooms) { conn.send({ type: 'error', error: 'server full' }); conn.close(); return; }
        if (!room && relay) {
          // Not ours: claim ownership (short lease, refreshed while alive),
          // or proxy this client to the instance that owns the race.
          const claimToken = crypto.randomBytes(8).toString('hex');
          const claimed = await relay.claimRoom(raceId, claimToken).catch(() => false);
          if (!claimed) { await startProxy(conn, raceId, msg); return; }
          claimTokens.set(raceId, claimToken);
        }
        if (!room) {
          const trackId = (msg.trackId === 'custom' && validateTrackPoints(msg.trackPoints) === null)
            ? 'custom'
            : (BUILTIN_TRACK_IDS.has(msg.trackId) ? msg.trackId : 'coast');
          room = new RaceRoom(getTrack(trackId, msg.trackPoints), raceId, { ...msg, trackId, onResults: recordResults });
          room._snapshotEvery = snapshotEvery;
          rooms.set(raceId, room);
          const info = {
            raceId, trackId: room.track.id, mode: room.mode, laps: room.laps,
            createdAt: new Date().toISOString(), phase: 'waiting', humans: 0, spectators: 0,
          };
          roomInfos.set(raceId, info);
          if (typeof opts.onRoomCreated === 'function') {
            Promise.resolve(opts.onRoomCreated(raceId, info)).catch(err => console.error('[race-server] room register failed:', err.message));
          }
          if (relay) ensureOwnerRelay(raceId).catch(err => console.error('[race-server] relay subscribe failed:', err.message));
        }
        // Explicit spectate joins spectate (unless reclaiming a *connected*
        // racer slot); otherwise normal admission (8-human cap).
        const existingRacer = msg.playerId ? room.racers.get(String(msg.playerId)) : null;
        if (msg.spectate && !(existingRacer && existingRacer.connected)) {
          room.addSpectator(conn, conn);
          conn.send({ type: 'welcome', spectator: true, id: null, raceId: room.resultRaceId(), weather: room.weather, trackId: room.track.id, phase: room.phase, humans: room.humans().length, countdown: room.phase === 'countdown' ? +room.countdownLeft.toFixed(2) : null });
          if (room.phase === 'countdown' || room.phase === 'racing') room.broadcastSnapshot();
          refreshRoomInfo(room);
          return;
        }
        me = room.addHuman(conn, msg);
        if (!me) { conn.send({ type: 'error', error: 'room full' }); conn.close(); return; }
        conn.send({ type: 'welcome', id: me.id, raceId: room.resultRaceId(), weather: room.weather, trackId: room.track.id, phase: room.phase, humans: room.humans().length, countdown: room.phase === 'countdown' ? +room.countdownLeft.toFixed(2) : null });
        if (room.phase === 'countdown' || room.phase === 'racing') room.broadcastSnapshot();
        refreshRoomInfo(room);
        return;
      }
      if (proxyState.has(conn)) {
        const px = proxyState.get(conn);
        if (msg.type === 'input') {
          Promise.resolve(relay.publish(inChannel(px.raceId), {
            kind: 'input', playerId: px.playerId,
            input: { gas: !!msg.gas, brake: !!msg.brake, left: !!msg.left, right: !!msg.right, drift: !!msg.drift },
          })).catch(() => {});
        } else if (msg.type === 'reset') {
          Promise.resolve(relay.publish(inChannel(px.raceId), { kind: 'reset', playerId: px.playerId })).catch(() => {});
        } else if (msg.type === 'chat') {
          Promise.resolve(relay.publish(inChannel(px.raceId), { kind: 'chat', playerId: px.playerId || null, preset: msg.preset })).catch(() => {});
        } else if (msg.type === 'rematch') {
          Promise.resolve(relay.publish(inChannel(px.raceId), { kind: 'rematch', playerId: px.playerId })).catch(() => {});
        }
        return;
      }
      if (!room) return;
      if (msg.type === 'chat') {
        if (me) room.relayChat(me.id, me.name, msg.preset);
        else if (room.spectators.has(conn)) room.relayChat(null, 'Spectator', msg.preset);
        return;
      }
      if (!me) return;
      if (msg.type === 'input') {
        room.setInput(me, msg);
      } else if (msg.type === 'reset') {
        room.applyReset(me);
      } else if (msg.type === 'rematch') {
        room.castRematchVote(me);
      }
    };
    conn.onclose = () => {
      disconnects++;
      if (room) room.removeSpectator(conn);
      if (proxyState.has(conn)) {
        const px = proxyState.get(conn);
        proxyState.delete(conn);
        clearInterval(px.retry);
        if (px.watchdog) clearInterval(px.watchdog);
        Promise.resolve(relay.publish(inChannel(px.raceId), { kind: 'leave', playerId: px.playerId, connId: px.connId })).catch(() => {});
        if (px.unsub) Promise.resolve(px.unsub()).catch(() => {});
        return;
      }
      if (me) {
        me.connected = false;
        // Clear stale inputs so the car coasts to a stop instead of driving on blind;
        // the racer keeps its slot/progress and can rejoin with the same playerId.
        room.setInput(me, EMPTY_INPUT);
        room.checkRematch(); // a disconnect may complete the vote (remaining humans all voted)
      }
    };
  });

  // Accumulator scheduler: run floor(elapsed/DT) fixed steps per callback so
  // the sim holds a true 30 Hz even when the host timer is coarse (Windows
  // timers quantize 33 ms -> ~46 ms, which would otherwise run the race in
  // slow motion). Catch-up is bounded; after a long stall we resync clocks.
  let lastTickAt = Date.now();
  function stepAllRooms() {
    const now = Date.now();
    for (const [id, room] of [...rooms.entries()]) {
      room.step(now);
      const anyConn = room.humans().some(r => r.connected) || room.spectators.size > 0;
      if (!anyConn && !room._noConnSince) room._noConnSince = now;
      else if (anyConn) room._noConnSince = 0;
      const abandoned = !anyConn && room._noConnSince && now - room._noConnSince > 60000;
      if ((room.phase === 'finished' && !anyConn) || (room.phase === 'waiting' && !anyConn && now - room.firstJoinAt > 60000) || abandoned) {
        rooms.delete(id);
        if (relay) {
          Promise.resolve(relay.publish(stateChannel(id), { connId: null, msg: { type: 'closed' } })).catch(() => {});
          const unsub = relayUnsubs.get(id);
          if (unsub) { relayUnsubs.delete(id); Promise.resolve(unsub()).catch(() => {}); }
          const tok = claimTokens.get(id);
          if (tok) { claimTokens.delete(id); Promise.resolve(relay.releaseClaim(id, tok)).catch(() => {}); }
          roomInfos.delete(id);
        }
        if (typeof opts.onRoomClosed === 'function') {
          Promise.resolve(opts.onRoomClosed(id)).catch(err => console.error('[race-server] room unregister failed:', err.message));
        }
      }
    }
  }
  const timer = setInterval(() => {
    const now = Date.now();
    let steps = Math.floor((now - lastTickAt) / tickMs);
    if (steps < 1) return;
    if (steps > 3) steps = 3;
    lastTickAt += steps * tickMs;
    if (now - lastTickAt > tickMs * 3) lastTickAt = now;
    const tickStart = performance.now();
    for (let s = 0; s < steps; s++) stepAllRooms();
    const tickDur = performance.now() - tickStart;
    tickMsEma = tickMsEma === 0 ? tickDur : tickMsEma * 0.9 + tickDur * 0.1;
    // Load shedding: if tick batches consistently exceed ~60% of the 33ms
    // budget, halve snapshot frequency (clients interpolate the gap).
    const wantEvery = tickMsEma > 20 ? 2 : 1;
    if (wantEvery !== snapshotEvery) {
      snapshotEvery = wantEvery;
      for (const r of rooms.values()) r._snapshotEvery = wantEvery;
    }
    // Ownership lease + registry heartbeat every ~30 s for owned rooms.
    if (relay && claimTokens.size && now - lastClaimRefreshAt > 30000) {
      lastClaimRefreshAt = now;
      for (const [raceId, token] of claimTokens) {
        Promise.resolve(relay.refreshClaim(raceId, token)).catch(() => {});
        const rm = rooms.get(raceId);
        if (rm) refreshRoomInfo(rm);
      }
    }
  }, tickMs);
  timer.unref && timer.unref();

  return {
    rooms, track,
    get tickMsEma() { return tickMsEma; },
    get disconnects() { return disconnects; },
    get snapshotEvery() { return snapshotEvery; },
    setDraining(v) { draining = !!v; },
    get draining() { return draining; },
    getRoomResults: raceId => resultsStore.get(raceId) || null,
    recordResults,
    close: () => {
      clearInterval(timer);
      for (const unsub of relayUnsubs.values()) Promise.resolve(unsub()).catch(() => {});
      relayUnsubs.clear();
    },
  };
}

module.exports = { attachRaceServer, RaceRoom, createTrack, WSConn };
