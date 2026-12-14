#!/usr/bin/env node
/** Cross-instance scale drill (committed version of the manual drill):
 *  TWO API instances in one process sharing one Redis (relay + registry +
 *  matchmaking). Each room: one owner-side client (via A) + one proxied
 *  client (via B). Asserts all cars progress under steering drivers, the
 *  proxied clients receive ~30 Hz authoritative ticks via the relay, and
 *  metrics/registry attribute room ownership correctly.
 *
 *  Requires REDIS_URL (or TEST_REDIS_URL); otherwise SKIPS (exit 0).
 *  Test data goes to Redis DB 15 and is flushed at the end.
 *    docker run -d -p 127.0.0.1:56379:6379 redis:7-alpine
 *    $env:REDIS_URL="redis://localhost:56379"; node server/test-scale.js
 */
'use strict';
const { createServer } = require('./server');
const { JsonStore } = require('./store');
const { RedisBackend } = require('./queue');
const { createTrack } = require('./track');

const ROOMS = parseInt(process.env.SCALE_ROOMS, 10) || 2;
const WINDOW_S = 10;
const track = createTrack('coast');
const wrapPi = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

function testRedisUrl(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.pathname || u.pathname === '/') u.pathname = '/15';
    return u.toString();
  } catch { return url; }
}

async function main() {
  const REDIS_URL = process.env.TEST_REDIS_URL || process.env.REDIS_URL;
  if (!REDIS_URL) {
    console.log('SKIP: set REDIS_URL (see header) to run the cross-instance scale test.');
    return;
  }
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); console.log('  ok:', msg); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const backendA = new RedisBackend(testRedisUrl(REDIS_URL));
  const backendB = new RedisBackend(testRedisUrl(REDIS_URL));
  const srvA = createServer({ store: new JsonStore(null), backend: backendA, region: 'us' });
  const srvB = createServer({ store: new JsonStore(null), backend: backendB, region: 'us' });
  await Promise.all([
    new Promise(r => srvA.listen(0, '127.0.0.1', r)),
    new Promise(r => srvB.listen(0, '127.0.0.1', r)),
  ]);
  const baseA = 'http://127.0.0.1:' + srvA.address().port;
  const baseB = 'http://127.0.0.1:' + srvB.address().port;

  const guest = async (base, name) => {
    const res = await fetch(base + '/api/v1/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'scale_' + name + '_' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '@example.com', password: 'password-123', displayName: name, color: '#ff8c1a' }),
    });
    return res.json();
  };
  const joinWS = (base, raceId, g, slot) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/race');
    const c = { ws, pid: g.playerId, states: [], welcome: null };
    const to = setTimeout(() => reject(new Error('join timeout ' + raceId)), 15000);
    ws.onopen = () => ws.send(JSON.stringify({
      type: 'join', raceId, playerId: g.playerId, token: g.token,
      name: g.profile.displayName, color: '#ff8c1a', mode: 'sprint', laps: 1, trackId: 'coast', slot,
    }));
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'welcome') { c.welcome = m; clearTimeout(to); resolve(c); }
      if (m.type === 'state') c.states.push(m);
    };
    ws.onerror = reject;
  });

  const clients = [];
  try {
    console.log(`Scale drill: ${ROOMS} rooms x (owner via A + proxy via B), sharing Redis`);
    for (let room = 0; room < ROOMS; room++) {
      const gA = await guest(baseA, 'DrillA' + room);
      const gB = await guest(baseB, 'DrillB' + room);
      clients.push(await joinWS(baseA, 'race_drill_' + room, gA, 0));
      clients.push(await joinWS(baseB, 'race_drill_' + room, gB, 1));
    }
    assert(clients.every(c => c.welcome), 'all clients welcomed (owners + proxies)');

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
    let allRacing = false;
    while (Date.now() - t0 < 30000 && !allRacing) {
      await sleep(500);
      allRacing = clients.every(c => { const s = c.states[c.states.length - 1]; return s && s.phase === 'racing'; });
    }
    assert(allRacing, 'all cross-instance rooms reached racing');

    const ticks0 = clients.map(c => c.states.length ? c.states[c.states.length - 1].tick : 0);
    await sleep(WINDOW_S * 1000);
    clearInterval(drive);

    const metA = await (await fetch(baseA + '/api/v1/metrics')).json();
    const metB = await (await fetch(baseB + '/api/v1/metrics')).json();
    assert(metA.raceRooms >= ROOMS, `A owns ${ROOMS} rooms (metrics raceRooms=${metA.raceRooms})`);
    assert(metA.roomsByInstance && metA.roomsByInstance[srvA.instanceId] >= ROOMS, 'registry attributes ownership to A');
    assert(metB.raceRooms === 0, 'B owns no rooms (pure proxy)');

    clients.forEach((c, i) => {
      const last = c.states[c.states.length - 1];
      const me = last && last.racers.find(r => r.id === c.pid);
      const prog = me ? Math.round(me.progress) : -999;
      const hz = last ? (last.tick - ticks0[i]) / WINDOW_S : 0;
      console.log(`  client ${i} (${i % 2 === 0 ? 'owner-side' : 'proxy-side'}): progress=${prog}m tick~${hz.toFixed(1)}Hz`);
      assert(me && prog > 80, `client ${i} progressed (${prog}m > 80m)`);
      assert(hz > 24 && hz < 36, `client ${i} authoritative tick ~30Hz (${hz.toFixed(1)}Hz)`);
    });

    console.log(`\nSCALE TEST PASSED (${ROOMS} cross-instance rooms, relay load healthy)`);
  } finally {
    for (const c of clients) { try { c.ws.close(); } catch { /* noop */ } }
    srvA.close(); srvB.close();
    try { await backendA.redis.flushdb(); } catch { /* noop */ }
    await Promise.allSettled([srvA.closeStores(), srvB.closeStores()]);
  }
}

main().then(() => process.exit(0)).catch(err => { console.error('\nSCALE TEST FAILED:', err.message); process.exit(1); });
