#!/usr/bin/env node
/** Load smoke test: N concurrent solo races (N humans + 5N bots) on ONE
 *  server instance. Verifies every car progresses, the authoritative tick
 *  holds ~30 Hz (server tick counter over a measured window — guards the
 *  accumulator scheduler in race-server.js against coarse host timers), and
 *  /api/v1/metrics reports rooms/humans correctly.
 *  Run: node server/test-load.js   (~25 s; override rooms with LOAD_ROOMS=4)
 */
'use strict';
const { createServer } = require('./server');
const { JsonStore } = require('./store');
const { MemoryBackend } = require('./queue');
const { createTrack } = require('./track');

const ROOMS = parseInt(process.env.LOAD_ROOMS, 10) || 8;
const WINDOW_S = 10;
const track = createTrack('coast');
const wrapPi = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

async function main() {
  const server = createServer({ store: new JsonStore(null), backend: new MemoryBackend() });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const wsBase = base.replace('http', 'ws');
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); console.log('  ok:', msg); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  try {
    console.log(`FRF load smoke: ${ROOMS} concurrent solo races against ${base}`);
    const clients = [];
    for (let i = 0; i < ROOMS; i++) {
      const res = await fetch(base + '/api/v1/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'load' + i + '_' + Date.now() + '@example.com', password: 'password-123', displayName: 'Load' + i, color: '#ff8c1a' }),
      });
      const g = await res.json();
      const ws = new WebSocket(wsBase + '/race');
      const c = { ws, pid: g.playerId, states: [], racing: false };
      ws.onopen = () => ws.send(JSON.stringify({
        type: 'join', raceId: 'race_load_' + i, playerId: g.playerId, token: g.token,
        name: 'Load' + i, color: '#ff8c1a', mode: 'sprint', laps: 1, trackId: 'coast',
      }));
      ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.type === 'state') { c.states.push(m); if (m.phase === 'racing') c.racing = true; }
      };
      clients.push(c);
    }

    // Steering driver (mirrors test.js): follow track tangent from snapshots.
    const drive = setInterval(() => {
      for (const c of clients) {
        if (c.ws.readyState !== 1) continue;
        const st = c.states[c.states.length - 1];
        const inp = { type: 'input', gas: true, brake: false, left: false, right: false, drift: false };
        const me = st && st.racers.find(r => r.id === c.pid);
        if (me && st.phase === 'racing') {
          const idx = track.nearestIdx(me.x, me.z, track.idxFromS(me.progress));
          const tan = track.tangents[idx], n = track.normalOf(tan), ctr = track.samples[idx];
          const lat = (me.x - ctr.x) * n.x + (me.z - ctr.z) * n.z;
          const err = wrapPi(track.yawOf(tan) + Math.max(-0.5, Math.min(0.5, lat * 0.055)) - me.yaw);
          inp.left = err > 0.05; inp.right = err < -0.05;
          inp.gas = Math.abs(err) < 0.7;
          inp.brake = Math.abs(err) > 0.55 && me.speedF > 15;
        }
        c.ws.send(JSON.stringify(inp));
      }
    }, 50);

    const t0 = Date.now();
    while (Date.now() - t0 < 25000 && !clients.every(c => c.racing)) await sleep(500);
    assert(clients.every(c => c.racing), `all ${ROOMS} rooms reached racing`);

    const counts0 = clients.map(c => c.states.length);
    const ticks0 = clients.map(c => c.states.length ? c.states[c.states.length - 1].tick : 0);
    await sleep(WINDOW_S * 1000);
    clearInterval(drive);

    const met = await (await fetch(base + '/api/v1/metrics')).json();
    assert(met.raceRooms >= ROOMS, `metrics raceRooms=${met.raceRooms} (expected >= ${ROOMS})`);
    assert(met.humansOnline === ROOMS, `metrics humansOnline=${met.humansOnline} (expected ${ROOMS})`);
    assert(met.registeredRooms >= ROOMS, `metrics registeredRooms=${met.registeredRooms} (registry sees all rooms)`);

    clients.forEach((c, i) => {
      const last = c.states[c.states.length - 1];
      const me = last && last.racers.find(r => r.id === c.pid);
      const delivered = c.states.length - counts0[i];
      const srvTicks = last ? last.tick - ticks0[i] : 0;
      const hz = srvTicks / WINDOW_S;
      const prog = me ? Math.round(me.progress) : -999;
      console.log(`  room ${i}: progress=${prog}m delivered=${delivered} serverTicks=${srvTicks} (~${hz.toFixed(1)}Hz) field=${last ? last.racers.length : 0}`);
      assert(me && prog > 80, `room ${i} car progressed (${prog}m > 80m)`);
      assert(hz > 24 && hz < 36, `room ${i} authoritative tick held ~30Hz (${hz.toFixed(1)}Hz)`);
      assert(last && last.racers.length === 6, `room ${i} solo field = 1 human + 5 bots`);
      try { c.ws.close(); } catch { /* noop */ }
    });

    console.log(`\nLOAD SMOKE PASSED (${ROOMS} concurrent solo races, 30Hz tick held, metrics correct)`);
  } finally {
    server.close();
    await server.closeStores();
  }
}

main().then(() => process.exit(0)).catch(err => { console.error('\nLOAD TEST FAILED:', err.message); process.exit(1); });
