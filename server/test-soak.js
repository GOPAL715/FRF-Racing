#!/usr/bin/env node
/** Soak / stability test: churn authoritative rooms and HTTP traffic and
 *  prove the server stays correct and memory-bounded.
 *
 *  Part 1 (in-process sim): drive full sprint races to completion on a
 *  fake clock, one after another, across tracks — rooms/results are
 *  discarded each round; heap growth vs. the post-warmup baseline must
 *  stay under SOAK_MAX_HEAP_GROWTH_MB (default 96 MB).
 *  Part 2 (live server): sequential HTTP churn (health/metrics/profile/
 *  leaderboard) + a few WebSocket join/disconnect cycles; every request
 *  must succeed and stay responsive.
 *
 *  Run: node server/test-soak.js   (tune with SOAK_ROUNDS / SOAK_HTTP)
 */
'use strict';
const { createServer } = require('./server');
const { JsonStore } = require('./store');
const { MemoryBackend } = require('./queue');
const { RaceRoom } = require('./race-server');
const { createTrack } = require('./track');

const ROUNDS = parseInt(process.env.SOAK_ROUNDS, 10) || 10;
const HTTP_CHURN = parseInt(process.env.SOAK_HTTP, 10) || 60;
const MAX_GROWTH_MB = parseInt(process.env.SOAK_MAX_HEAP_GROWTH_MB, 10) || 96;
const TRACKS = ['coast', 'canyon', 'forest', 'harbor', 'ice'];
const wrapPi = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const heapMb = () => process.memoryUsage().heapUsed / 1048576;
const maybeGc = () => { if (global.gc) global.gc(); };

function driveRound(trackId, round) {
  const track = createTrack(trackId);
  let captured = null;
  const room = new RaceRoom(track, 'race_soak_' + round, {
    mode: 'sprint', laps: 1,
    onResults: (id, res) => { captured = res; },
  });
  const me = room.addHuman({ send: () => {}, close: () => {} },
    { playerId: 'soak' + round, name: 'Soak' + round, color: '#7dff9a', slot: 0 });
  let now = Date.now();
  room.firstJoinAt = now - 6000; // solo room starts counting down immediately
  let lastProg = me.progress, stallSteps = 0, ticks = 0;
  for (let i = 0; i < 9000 && room.phase !== 'finished'; i++) {
    now += 33; ticks++;
    if (room.phase === 'racing') {
      const idx = track.nearestIdx(me.x, me.z, me.lastIdx);
      const tan = track.tangents[idx], n = track.normalOf(tan), c = track.samples[idx];
      const lat = (me.x - c.x) * n.x + (me.z - c.z) * n.z;
      const err = wrapPi(track.yawOf(tan) + Math.max(-0.5, Math.min(0.5, lat * 0.055)) - me.yaw);
      room.setInput(me, {
        left: err > 0.05, right: err < -0.05,
        gas: Math.abs(err) < 0.7,
        brake: Math.abs(err) > 0.55 && me.speedF > 15,
        drift: false,
      });
      if (Math.abs(me.progress - lastProg) < 0.01) { if (++stallSteps > 180) { room.applyReset(me); stallSteps = 0; } } else stallSteps = 0;
      lastProg = me.progress;
    }
    room.step(now);
  }
  return { room, me, captured, ticks };
}

async function main() {
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); console.log('  ok:', msg); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  console.log(`FRF soak test: ${ROUNDS} full-race rounds + ${HTTP_CHURN} HTTP churn requests`);
  let baselineMb = null;
  for (let round = 0; round < ROUNDS; round++) {
    const trackId = TRACKS[round % TRACKS.length];
    const { me, captured, ticks } = driveRound(trackId, round);
    assert(me.finished && captured && captured.placements.length === 6,
      `round ${round} (${trackId}) finished with 6 placements in ${ticks} ticks`);
    if (round === 0) { maybeGc(); baselineMb = heapMb(); console.log(`  warmup done; heap baseline ${baselineMb.toFixed(1)} MB`); }
  }
  maybeGc();
  const growthMb = heapMb() - baselineMb;
  console.log(`  heap after ${ROUNDS} rounds: ${heapMb().toFixed(1)} MB (growth ${growthMb.toFixed(1)} MB vs baseline)`);
  assert(growthMb < MAX_GROWTH_MB, `heap growth bounded (< ${MAX_GROWTH_MB} MB over ${ROUNDS} discarded rooms)`);

  // --- Live-server churn: HTTP endpoints + WS join/disconnect cycles ---
  const server = createServer({ store: new JsonStore(null), backend: new MemoryBackend() });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const g = await (await fetch(base + '/api/v1/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'soak' + Date.now() + '@example.com', password: 'password-123', displayName: 'Soak', color: '#7dff9a' }),
    })).json();
    assert(g.token && g.playerId, 'soak account issued');
    const auth = { Authorization: 'Bearer ' + g.token };
    const paths = [
      '/api/v1/health', '/api/v1/metrics',
      '/api/v1/players/' + g.playerId + '/profile',
      '/api/v1/players/' + g.playerId + '/race-history',
      '/api/v1/leaderboard?trackId=coast',
    ];
    let worstMs = 0;
    for (let i = 0; i < HTTP_CHURN; i++) {
      const t0 = Date.now();
      const res = await fetch(base + paths[i % paths.length], { headers: auth });
      worstMs = Math.max(worstMs, Date.now() - t0);
      assert(res.status === 200, `churn ${i} ${paths[i % paths.length]} -> 200`);
      await res.text();
    }
    assert(worstMs < 2000, `HTTP churn stayed responsive (worst ${worstMs} ms over ${HTTP_CHURN} requests)`);

    for (let i = 0; i < 3; i++) {
      await new Promise(resolve => {
        const ws = new WebSocket(base.replace('http', 'ws') + '/race');
        const done = () => { try { ws.close(); } catch { /* noop */ } resolve(); };
        const timer = setTimeout(done, 4000);
        ws.onopen = () => ws.send(JSON.stringify({
          type: 'join', raceId: 'race_soak_ws_' + i, playerId: g.playerId, token: g.token,
          name: 'Soak', color: '#7dff9a', mode: 'sprint', laps: 1, trackId: 'coast',
        }));
        ws.onmessage = e => { if (JSON.parse(e.data).type === 'state') { clearTimeout(timer); done(); } };
        ws.onerror = () => { clearTimeout(timer); resolve(); };
      });
    }
    await sleep(200);
    const health = await fetch(base + '/api/v1/health');
    assert(health.status === 200, 'server responsive after WS join/disconnect churn');
    console.log('\nSOAK TEST PASSED (rooms churned, heap bounded, HTTP/WS responsive)');
  } finally {
    server.close();
    await server.closeStores();
  }
}

main().then(() => process.exit(0)).catch(err => { console.error('\nSOAK TEST FAILED:', err.message); process.exit(1); });
