#!/usr/bin/env node
/** Persistence integration test: TWO API instances sharing one PostgreSQL
 *  (players/results) and one Redis (matchmaking queue/lobbies) — the
 *  multi-instance wiring from roadmap step ②.
 *
 *  Requires: DATABASE_URL (or TEST_DATABASE_URL) and REDIS_URL (or
 *  TEST_REDIS_URL). Without them the test SKIPS (exit 0). Example with the
 *  repo's docker-compose services:
 *    docker compose up -d postgres redis
 *    $env:DATABASE_URL="postgres://frf:frf_race_dev@localhost:5432/frf_race"
 *    $env:REDIS_URL="redis://localhost:6379"
 *    node server/test-store.js
 *  (If host ports 5432/6379 are taken by a native PostgreSQL/Redis, point the
 *   URLs at throwaway containers instead, e.g. `docker run -p 127.0.0.1:55432:5432`.)
 *
 *  Redis test data goes to DB 15 (keys flushed at the end); the test player
 *  and their races are deleted from PostgreSQL on cleanup.
 */
'use strict';
const { createServer } = require('./server');
const { PgStore } = require('./store');
const { RedisBackend } = require('./queue');
const { signToken } = require('./auth');

const DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const REDIS_URL = process.env.TEST_REDIS_URL || process.env.REDIS_URL;

function testRedisUrl(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.pathname || u.pathname === '/') u.pathname = '/15'; // isolate test keys
    return u.toString();
  } catch { return url; }
}

async function main() {
  if (!DATABASE_URL || !REDIS_URL) {
    console.log('SKIP: set DATABASE_URL and REDIS_URL (see header) to run the PostgreSQL/Redis test.');
    return;
  }
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); console.log('  ok:', msg); };

  const storeA = new PgStore(DATABASE_URL), storeB = new PgStore(DATABASE_URL);
  const backendA = new RedisBackend(testRedisUrl(REDIS_URL)), backendB = new RedisBackend(testRedisUrl(REDIS_URL));
  const srvA = createServer({ store: storeA, backend: backendA, region: 'us' });
  const srvB = createServer({ store: storeB, backend: backendB, region: 'us' });
  await Promise.all([
    new Promise(r => srvA.listen(0, '127.0.0.1', r)),
    new Promise(r => srvB.listen(0, '127.0.0.1', r)),
  ]);
  const baseA = 'http://127.0.0.1:' + srvA.address().port;
  const baseB = 'http://127.0.0.1:' + srvB.address().port;
  const call = async (base, method, path, body, token) => {
    const res = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  let pid = null, tok = null, pidD = null, pid2 = null, pid3 = null;
  try {
    console.log(`PostgreSQL/Redis test: A=${baseA} B=${baseB} (shared PG + Redis)`);

    const guest = await call(baseA, 'POST', '/api/v1/auth/register', { email: 'pg' + Date.now() + '@example.com', password: 'password-123', displayName: 'PgTester', color: '#2e7bff' });
    assert(guest.status === 201 && guest.json.playerId, 'account registered via instance A (PostgreSQL insert)');
    pid = guest.json.playerId;
    tok = guest.json.token;

    const viaB = await call(baseB, 'GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
    assert(viaB.status === 200 && viaB.json.displayName === 'PgTester' && !viaB.json.token,
      'profile readable via instance B (shared PostgreSQL, token not leaked)');

    // Beta feedback persists in PostgreSQL and is visible cross-instance.
    const fbEntry = { id: 'fb_' + Math.random().toString(16).slice(2, 14), playerId: pid, category: 'balance', message: 'Ice grip feels fair', rating: 4, createdAt: new Date().toISOString() };
    await storeA.saveFeedback(fbEntry);
    const fbList = await storeB.listFeedback(10);
    assert(fbList.some(f => f.id === fbEntry.id && f.category === 'balance' && f.rating === 4),
      'feedback saved via A is listed via B (PostgreSQL feedback table)');
    // Racing clubs persist in PostgreSQL and are visible cross-instance.
    const clubPg = { id: 'club_' + Math.random().toString(16).slice(2, 14), name: 'Pg Club', tag: 'PGC', leaderId: pid, members: [pid], createdAt: new Date().toISOString() };
    await storeA.saveClub(clubPg);
    const clubViaB = await storeB.getClubByTag('pgc');
    assert(clubViaB && clubViaB.id === clubPg.id && clubViaB.members.includes(pid),
      'club saved via A is found by tag via B (PostgreSQL clubs table)');

    const ticket = await call(baseA, 'POST', '/api/v1/matchmaking/tickets', { playerId: pid, mode: 'circuit', trackId: 'coast' }, tok);
    assert(ticket.status === 201 && ticket.json.ticketId, 'ticket created via A (Redis queue)');

    let matched = null;
    for (let i = 0; i < 80 && !matched; i++) {
      await new Promise(r => setTimeout(r, 300));
      const t = await call(baseB, 'GET', '/api/v1/matchmaking/tickets/' + ticket.json.ticketId, undefined, tok);
      if (t.json.status === 'matched') matched = t.json;
    }
    assert(matched, 'ticket matched by the shared matcher, polled via B');

    const lobby = await call(baseB, 'GET', '/api/v1/lobbies/' + matched.lobbyId, undefined, tok);
    assert(lobby.status === 200 && lobby.json.racers.length === 6 && lobby.json.racers.some(r => r.playerId === pid),
      'lobby fetched via B (shared Redis), solo field = player + 5 bots');

    const placements = lobby.json.racers.map((r, i) => ({ playerName: r.displayName, position: i + 1, timeMs: 90000 + i * 1000 }));
    const result = await call(baseB, 'POST', '/api/v1/races/' + matched.raceId + '/results', {
      playerId: pid, placements, playerPosition: 1, durationMs: 90000, mode: 'circuit', laps: 3, trackId: 'coast',
    }, tok);
    assert(result.status === 201 && result.json.ok, 'results recorded via B (PostgreSQL insert)');

    const profile = await call(baseA, 'GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
    assert(profile.json.races === 1 && profile.json.wins === 1, 'profile via A shows races=1 wins=1 (shared counters)');
    const history = await call(baseA, 'GET', '/api/v1/players/' + pid + '/race-history', undefined, tok);
    assert(history.json.history.length === 1 && history.json.history[0].mode === 'circuit' && history.json.history[0].verified === false,
      'race history via A has the PG record');
    const lb = await call(baseB, 'GET', '/api/v1/leaderboard?trackId=coast');
    assert(lb.status === 200 && lb.json.entries.some(e => e.playerId === pid && e.timeMs === 90000), 'leaderboard via B shows PG best time (trackId persisted)');

    // Verified results: a record produced by instance A's race server must
    // verify a results POST that lands on instance B (shared store).
    const fakeVerified = {
      raceId: 'race_shared', mode: 'sprint', laps: 1, verifiedAt: new Date().toISOString(),
      placements: [
        { playerId: pid, playerName: 'PgTester', position: 1, timeMs: 424242, projected: false },
        { playerId: 'bot_shared', playerName: 'Vex', position: 2, timeMs: 434343, projected: false },
      ],
    };
    srvA.raceServer.recordResults('race_shared', fakeVerified);
    let shared = null;
    for (let i = 0; i < 20 && !shared; i++) {
      await new Promise(r => setTimeout(r, 250));
      shared = await storeB.getVerifiedResult('race_shared');
    }
    assert(shared && shared.placements[0].timeMs === 424242, 'verified record persisted by A is visible via B (shared store)');
    const sharedResult = await call(baseB, 'POST', '/api/v1/races/race_shared/results', {
      playerId: pid, playerPosition: 2, durationMs: 1,
      placements: fakeVerified.placements.map(x => ({ playerName: x.playerName, position: x.position, timeMs: 1 })),
    }, tok);
    assert(sharedResult.status === 201 && sharedResult.json.verified === true && sharedResult.json.playerPosition === 1,
      'results POST to B verifies against A authoritative record (client claim ignored)');
    const profShared = await call(baseA, 'GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
    assert(profShared.json.races === 2, 'shared verified race auto-recorded exactly once (races=2, client dup ignored)');

    const t2 = await call(baseB, 'POST', '/api/v1/matchmaking/tickets', { playerId: pid, mode: 'sprint' }, tok);
    const del = await call(baseA, 'DELETE', '/api/v1/matchmaking/tickets/' + t2.json.ticketId, undefined, tok);
    const gone = await call(baseB, 'GET', '/api/v1/matchmaking/tickets/' + t2.json.ticketId, undefined, tok);
    assert(del.status === 200 && gone.status === 404, 'ticket cancelled via A is gone when polled via B');

    // Room registry: a room created on A is discoverable via B's backend,
    // and B's metrics can see A's room (cross-instance visibility).
    {
      const ws = new WebSocket(baseA.replace('http', 'ws') + '/race');
      await new Promise((resolve, reject) => {
        const to = setTimeout(() => reject(new Error('ws registry welcome timeout')), 9000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId: 'race_registry', playerId: pid, token: tok, name: 'PgTester', mode: 'sprint', laps: 1 }));
        ws.onmessage = e => { try { if (JSON.parse(e.data).type === 'welcome') { clearTimeout(to); resolve(); } } catch { /* ignore */ } };
        ws.onerror = reject;
      });
      let reg = null;
      for (let i = 0; i < 20 && !reg; i++) {
        await new Promise(r => setTimeout(r, 250));
        const list = await backendB.listRooms();
        reg = list.find(r => r.raceId === 'race_registry') || null;
      }
      assert(reg && reg.instanceId === srvA.instanceId, 'room registered by A is discoverable via B (shared Redis registry)');
      const mB = await call(baseB, 'GET', '/api/v1/metrics');
      assert(mB.json.roomsByInstance && mB.json.roomsByInstance[srvA.instanceId] >= 1, 'metrics via B count A rooms by instance');
      ws.close();
    }

    const metrics = await call(baseB, 'GET', '/api/v1/metrics');
    assert(metrics.status === 200 && metrics.json.players >= 1 && metrics.json.racesRecorded >= 1, 'metrics via B see shared PG counts');
    assert(metrics.json.utilization >= 0 && metrics.json.maxHumansPerInstance > 0, 'metrics expose autoscaling signals (utilization/capacity)');

    // Regional routing: instance C (region eu, advertised EU race host).
    // An 'auto' ticket adopts C's region and gets the EU host advertised.
    const srvC = createServer({ store: storeB, backend: backendB, region: 'eu', regionHosts: { eu: 'wss://race-eu.example.invalid/race' } });
    await new Promise(r => srvC.listen(0, '127.0.0.1', r));
    const baseC = 'http://127.0.0.1:' + srvC.address().port;
    const tC = await call(baseC, 'POST', '/api/v1/matchmaking/tickets', { playerId: pid, region: 'auto', mode: 'circuit', trackId: 'forest' }, tok);
    assert(tC.status === 201, 'regional ticket created via C');
    let mC = null;
    for (let i = 0; i < 80 && !mC; i++) {
      await new Promise(r => setTimeout(r, 300));
      const t = await call(baseC, 'GET', '/api/v1/matchmaking/tickets/' + tC.json.ticketId, undefined, tok);
      if (t.json.status === 'matched') mC = t.json;
    }
    assert(mC && mC.server && mC.server.host === 'wss://race-eu.example.invalid/race',
      'auto ticket adopted eu region and got advertised EU race host');
    const lobbyC = await call(baseC, 'GET', '/api/v1/lobbies/' + mC.lobbyId, undefined, tok);
    assert(lobbyC.status === 200 && lobbyC.json.region === 'eu' && lobbyC.json.trackId === 'forest', 'regional lobby carries eu region + requested track');
    srvC.close(); // http only — store/backend are shared with B (closed in finally)

    // JWT mode: instance D signs tokens with AUTH_SECRET (shared PG store);
    // a token signed with the wrong secret is rejected.
    {
      const srvD = createServer({ store: storeB, backend: backendB, region: 'us', authSecret: 'test-secret-store' });
      await new Promise(r => srvD.listen(0, '127.0.0.1', r));
      const baseD = 'http://127.0.0.1:' + srvD.address().port;
      const gd = await call(baseD, 'POST', '/api/v1/auth/register', { email: 'jwt' + Date.now() + '@example.com', password: 'password-123', displayName: 'JwtStore', color: '#b44dff' });
      assert(gd.status === 201 && gd.json.token.split('.').length === 3, 'JWT account via D (PostgreSQL-backed instance)');
      pidD = gd.json.playerId;
      const td = await call(baseD, 'POST', '/api/v1/matchmaking/tickets', { playerId: pidD, mode: 'sprint' }, gd.json.token);
      assert(td.status === 201, 'ticket accepted with JWT via D');
      const bad = signToken(pidD, 'wrong-secret', 3600);
      const tb = await call(baseD, 'POST', '/api/v1/matchmaking/tickets', { playerId: pidD, mode: 'sprint' }, bad);
      assert(tb.status === 401, 'wrong-secret JWT rejected via D (401)');
      srvD.close();
    }

    // Cross-instance live room: A owns the sim (claims race_xinst), B proxies
    // its client over Redis pub/sub — B's inputs drive its car on A, and A/B
    // both receive snapshots with both racers.
    {
      const g2 = await call(baseA, 'POST', '/api/v1/auth/register', { email: 'relay' + Date.now() + '@example.com', password: 'password-123', displayName: 'RelayRacer', color: '#22d3ee' });
      assert(g2.status === 201 && g2.json.playerId, 'second account for cross-instance race');
      pid2 = g2.json.playerId;
      const tok2 = g2.json.token;
      const joinWS = (baseHttp, playerId, token, name, slot) => new Promise((resolve, reject) => {
        const ws = new WebSocket(baseHttp.replace('http', 'ws') + '/race');
        const c = { ws, playerId, welcome: null, states: [] };
        const to = setTimeout(() => reject(new Error('cross-instance join timeout')), 15000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId: 'race_xinst', playerId, token, name, color: '#22d3ee', mode: 'sprint', laps: 1, trackId: 'coast', slot }));
        ws.onmessage = e => {
          const m = JSON.parse(e.data);
          if (m.type === 'welcome') { c.welcome = m; clearTimeout(to); resolve(c); }
          if (m.type === 'state') c.states.push(m);
        };
        ws.onerror = reject;
      });
      const cA = await joinWS(baseA, pid, tok, 'PgTester', 0);
      const cB = await joinWS(baseB, pid2, tok2, 'RelayRacer', 1);
      assert(cA.welcome && cB.welcome, 'both clients welcomed into shared room (owner A + proxy B)');
      const drive = setInterval(() => {
        for (const c of [cA, cB]) if (c.ws.readyState === 1)
          c.ws.send(JSON.stringify({ type: 'input', gas: true, brake: false, left: false, right: false, drift: false }));
      }, 100);
      let relayOk = false;
      const t0 = Date.now();
      while (Date.now() - t0 < 25000 && !relayOk) {
        await new Promise(r => setTimeout(r, 500));
        const stB = cB.states[cB.states.length - 1];
        const stA = cA.states[cA.states.length - 1];
        const meB = stB && stB.phase === 'racing' ? stB.racers.find(r => r.id === pid2) : null;
        const seenByA = !!(stA && stA.racers.find(r => r.id === pid2));
        if (meB && meB.progress > 15 && seenByA) relayOk = true;
      }
      clearInterval(drive);
      assert(relayOk, 'proxied client (via B) races on owner A: inputs relayed in, snapshots relayed back');
      cA.ws.close(); cB.ws.close();
    }

    // Owner death: kill instance A mid-race; B's proxied client must detect
    // relay silence (watchdog ~6 s) and disconnect instead of hanging.
    {
      const g3 = await call(baseA, 'POST', '/api/v1/auth/register', { email: 'doom' + Date.now() + '@example.com', password: 'password-123', displayName: 'Doomed', color: '#ff5252' });
      pid3 = g3.json.playerId;
      const tok3 = g3.json.token;
      const join2 = (baseHttp, playerId, token, name) => new Promise((resolve, reject) => {
        const ws = new WebSocket(baseHttp.replace('http', 'ws') + '/race');
        const c = { ws, playerId, welcome: null, states: [], closed: false, errorMsg: null };
        const to = setTimeout(() => reject(new Error('owner-death join timeout')), 15000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId: 'race_xdeath', playerId, token, name, color: '#ff5252', mode: 'sprint', laps: 1, trackId: 'coast' }));
        ws.onmessage = e => {
          const m = JSON.parse(e.data);
          if (m.type === 'welcome') { c.welcome = m; clearTimeout(to); resolve(c); }
          if (m.type === 'state') c.states.push(m);
          if (m.type === 'error') c.errorMsg = m.error || 'error';
        };
        ws.onclose = () => { c.closed = true; };
        ws.onerror = reject;
      });
      const dA = await join2(baseA, pid, tok, 'PgTester');
      const dB = await join2(baseB, pid3, tok3, 'Doomed');
      const driveD = setInterval(() => {
        for (const c of [dA, dB]) if (c.ws.readyState === 1)
          c.ws.send(JSON.stringify({ type: 'input', gas: true, brake: false, left: false, right: false, drift: false }));
      }, 100);
      let racing = false;
      const t0 = Date.now();
      while (Date.now() - t0 < 20000 && !racing) {
        await new Promise(r => setTimeout(r, 500));
        const st = dB.states[dB.states.length - 1];
        racing = !!(st && st.phase === 'racing');
      }
      assert(racing, 'doomed room reached racing via B proxy before owner kill');
      srvA.close();
      srvA.raceServer.close();
      await backendA.close();
      let detected = false;
      const t1 = Date.now();
      while (Date.now() - t1 < 12000 && !detected) {
        await new Promise(r => setTimeout(r, 500));
        detected = dB.closed || !!dB.errorMsg;
      }
      clearInterval(driveD);
      assert(detected, 'proxied client detects owner death promptly (watchdog close, no hang)');
      try { dB.ws.close(); } catch { /* noop */ }
      try { dA.ws.close(); } catch { /* noop */ }
    }

    // Opaque rotation against PostgreSQL (tok is the original opaque token)
    const rr = await call(baseB, 'POST', '/api/v1/auth/refresh', undefined, tok);
    assert(rr.status === 200 && rr.json.token && rr.json.token !== tok, 'opaque refresh rotates token in PostgreSQL');
    const oldP = await call(baseB, 'GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
    assert(oldP.status === 401, 'pre-rotation token rejected after PG refresh (401)');
    const newP = await call(baseB, 'GET', '/api/v1/players/' + pid + '/profile', undefined, rr.json.token);
    assert(newP.status === 200 && newP.json.races >= 1, 'profile readable with rotated PG token');
    const patchedPG = await call(baseB, 'PATCH', '/api/v1/players/' + pid + '/profile', { color: '#654321' }, rr.json.token);
    assert(patchedPG.status === 200 && patchedPG.json.color === '#654321', 'profile PATCH persists via PostgreSQL');

    console.log('\nPOSTGRESQL/REDIS MULTI-INSTANCE TEST PASSED');
  } finally {
    srvA.close(); srvB.close();
    await Promise.allSettled([srvA.closeStores(), srvB.closeStores()]);
    // cleanup: test player + races, and the isolated test Redis DB
    try {
      const { Pool } = require('pg');
      const pool = new Pool({ connectionString: DATABASE_URL });
      if (pid) {
        await pool.query('DELETE FROM races WHERE player_id = $1', [pid]);
        await pool.query('DELETE FROM feedback WHERE player_id = $1', [pid]);
        await pool.query('DELETE FROM clubs WHERE leader_id = $1', [pid]);
        await pool.query('DELETE FROM players WHERE player_id = $1', [pid]);
      }
      if (pidD) {
        await pool.query('DELETE FROM races WHERE player_id = $1', [pidD]);
        await pool.query('DELETE FROM players WHERE player_id = $1', [pidD]);
      }
      if (pid2) {
        await pool.query('DELETE FROM races WHERE player_id = $1', [pid2]);
        await pool.query('DELETE FROM players WHERE player_id = $1', [pid2]);
      }
      if (pid3) {
        await pool.query('DELETE FROM races WHERE player_id = $1', [pid3]);
        await pool.query('DELETE FROM players WHERE player_id = $1', [pid3]);
      }
      await pool.query("DELETE FROM verified_results WHERE race_id = 'race_shared'");
      await pool.end();
      const Redis = require('ioredis');
      const r = new Redis(testRedisUrl(REDIS_URL));
      await r.flushdb();
      r.disconnect();
    } catch (e) { console.error('cleanup warning:', e.message); }
  }
}

main().then(() => process.exit(0)).catch(err => { console.error('\nSTORE TEST FAILED:', err.message); process.exit(1); });
