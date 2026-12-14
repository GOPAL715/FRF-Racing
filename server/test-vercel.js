#!/usr/bin/env node
/** Vercel serverless handler tests (mock req/res, in-memory store fallback).
 *  Runs opaque-token mode in-process, then re-runs this file as a child with
 *  AUTH_SECRET set to cover JWT mode (the handler reads env at load time,
 *  so JWT mode needs a fresh process). Wired into CI (.github/workflows/ci.yml).
 *  Run: node server/test-vercel.mjs
 */
'use strict';
const { spawnSync } = require('child_process');

function mockRes() {
  return { code: null, body: null, writeHead(c) { this.code = c; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
}

async function main() {
  const h = require('../api/_lib/handler');
  const jwtMode = !!process.env.AUTH_SECRET;
  const assert = (c, m) => { if (!c) throw new Error('ASSERT FAILED: ' + m); console.log('  ok:', m); };
  const call = async (fn, req) => { const res = mockRes(); await fn(req, res); return res; };
  const auth = t => ({ authorization: 'Bearer ' + t });

  console.log(jwtMode ? 'Vercel handler test (JWT mode)' : 'Vercel handler test (opaque mode)');
  const st = await call(h.handleStatus, { method: 'GET', headers: {} });
  assert(st.code === 200 && st.body.status === 'ok' && st.body.service === 'frf-race-api' && typeof st.body.version === 'string', 'public status endpoint responds (no auth)');

  const g = await call(h.handleGuest, { method: 'POST', headers: {}, body: { displayName: 'Vercel', color: '#ffffff' } });
  assert(g.code === 201 && g.body.token, 'guest issued');
  const guestTicket = await call(h.handleCreateTicket, { method: 'POST', headers: auth(g.body.token), body: { playerId: g.body.playerId, mode: 'circuit' } });
  assert(guestTicket.code === 403, 'guest token cannot create multiplayer tickets (403 account required)');
  const acct = await call(h.handleRegister, { method: 'POST', headers: {}, body: { email: 'vercelacct' + Date.now() + '@example.com', password: 'password-123', displayName: 'Vercel', color: '#ffffff' } });
  assert(acct.code === 201 && acct.body.token, 'account registered (multiplayer identity)');
  const pid = acct.body.playerId, tok = acct.body.token;
  if (jwtMode) assert(tok.split('.').length === 3, 'JWT token issued (3-part signed token)');

  const fb = await call(h.handlePostFeedback, { method: 'POST', headers: auth(tok), body: { category: 'feature', message: 'More tracks please', rating: 5 } });
  assert(fb.code === 201 && fb.body.feedback.playerId === pid, 'feedback accepted (201)');
  const fbNo = await call(h.handlePostFeedback, { method: 'POST', headers: {}, body: { message: 'hi' } });
  assert(fbNo.code === 401, 'feedback requires token (401)');
  const fbBad = await call(h.handlePostFeedback, { method: 'POST', headers: auth(tok), body: { message: '' } });
  assert(fbBad.code === 400, 'empty feedback rejected (400)');
  const club = await call(h.handleCreateClub, { method: 'POST', headers: auth(tok), body: { name: 'Cloud Club', tag: 'cld' } });
  assert(club.code === 201 && club.body.club.tag === 'CLD' && club.body.club.leaderId === pid, 'club created (tag uppercased)');
  const clubDup = await call(h.handleCreateClub, { method: 'POST', headers: auth(tok), body: { name: 'Copy', tag: 'CLD' } });
  assert(clubDup.code === 409, 'duplicate club tag rejected (409)');
  const clubGot = await call(h.handleGetClub, { method: 'GET', headers: auth(tok), query: { clubId: club.body.club.id } });
  assert(clubGot.code === 200 && clubGot.body.club.members.length === 1, 'club fetched by id');
  const clubBoard = await call(h.handleClubLeaderboard, { method: 'GET', headers: auth(tok), query: { clubId: club.body.club.id, trackId: 'coast' } });
  assert(clubBoard.code === 200 && Array.isArray(clubBoard.body.entries), 'club leaderboard responds');
  const fastCity = await call(h.handlePostResults, { method: 'POST', headers: auth(tok), query: { raceId: 'race_city_fast' }, body: { playerId: pid, placements: [{ playerId: pid, position: 1, timeMs: 1000 }], playerPosition: 1, durationMs: 1000, mode: 'circuit', laps: 3, trackId: 'city' } });
  assert(fastCity.code === 400, 'implausibly fast city result rejected (400, TRACK_LEN includes city)');
  const lbPost = await call(h.handlePostResults, { method: 'POST', headers: auth(tok), query: { raceId: 'race_lb_rank' }, body: { playerId: pid, placements: [{ playerId: pid, position: 1, timeMs: 90000 }], playerPosition: 1, durationMs: 90000, mode: 'circuit', laps: 3, trackId: 'coast' } });
  assert(lbPost.code === 201, 'valid result recorded for rank leaderboard');
  const lbRes = await call(h.handleLeaderboard, { method: 'GET', headers: auth(tok), query: { trackId: 'coast' } });
  assert(lbRes.code === 200 && lbRes.body.entries.length >= 1 && typeof lbRes.body.entries[0].rank === 'string', 'leaderboard entries carry rank tier');
  const lbFuture = await call(h.handleLeaderboard, { method: 'GET', headers: auth(tok), query: { trackId: 'coast', since: '2999-01-01T00:00:00Z' } });
  assert(lbFuture.code === 200 && lbFuture.body.entries.length === 0, 'leaderboard since=future is empty');
  const stuntAbsurd = await call(h.handlePostResults, { method: 'POST', headers: auth(tok), query: { raceId: 'race_stunt_absurd' }, body: { playerId: pid, placements: [{ playerId: pid, position: 1, timeMs: 90000 }], playerPosition: 1, durationMs: 90000, mode: 'stunt', laps: 3, trackId: 'coast', stuntScore: 10000000 } });
  assert(stuntAbsurd.code === 400, 'implausible stuntScore rejected (400)');

  const prof = await call(h.handleGetProfile, { method: 'GET', headers: auth(tok), query: { playerId: pid } });
  assert(prof.code === 200, 'profile with token 200');
  const profNo = await call(h.handleGetProfile, { method: 'GET', headers: {}, query: { playerId: pid } });
  assert(profNo.code === 401, 'profile without token 401');

  const tick = await call(h.handleCreateTicket, { method: 'POST', headers: auth(tok), body: { playerId: pid, mode: 'circuit' } });
  assert(tick.code === 201 && tick.body.ticketId, 'ticket with token created');
  const tickNo = await call(h.handleCreateTicket, { method: 'POST', headers: {}, body: { playerId: pid, mode: 'circuit' } });
  assert(tickNo.code === 401, 'ticket without token rejected (401)');

  let refreshToken = tok;
  if (jwtMode) {
    const { signToken } = require('../api/_lib/auth');
    const expired = signToken(pid, process.env.AUTH_SECRET, -60);
    const profExp = await call(h.handleGetProfile, { method: 'GET', headers: auth(expired), query: { playerId: pid } });
    assert(profExp.code === 401, 'expired JWT profile 401');
    const rr = await call(h.handleRefresh, { method: 'POST', headers: auth(expired) });
    assert(rr.code === 200 && rr.body.token.split('.').length === 3, 'expired JWT refreshed within grace');
    refreshToken = rr.body.token;
  } else {
    const rr = await call(h.handleRefresh, { method: 'POST', headers: auth(tok) });
    assert(rr.code === 200 && rr.body.token !== tok, 'opaque refresh rotates');
    const old = await call(h.handleGetProfile, { method: 'GET', headers: auth(tok), query: { playerId: pid } });
    assert(old.code === 401, 'pre-rotation token 401');
    refreshToken = rr.body.token;
  }
  const prof2 = await call(h.handleGetProfile, { method: 'GET', headers: auth(refreshToken), query: { playerId: pid } });
  assert(prof2.code === 200, 'profile with refreshed token 200');

  const del = await call(h.handleDeletePlayer, { method: 'DELETE', headers: auth(refreshToken), query: { playerId: pid } });
  assert(del.code === 200 && del.body.ok, 'account deleted (200)');
  const profDel = await call(h.handleGetProfile, { method: 'GET', headers: auth(refreshToken), query: { playerId: pid } });
  assert(profDel.code !== 200, 'deleted player profile no longer readable');
}

main().then(() => {
  if (!process.env.__VJWT_CHILD) {
    console.log('— JWT child run —');
    const r = spawnSync(process.execPath, [__filename], {
      stdio: 'inherit',
      env: { ...process.env, AUTH_SECRET: 'vercel-test-secret', __VJWT_CHILD: '1' },
    });
    if (r.status !== 0) { console.error('JWT child failed'); process.exit(1); }
  }
  console.log('\nVERCEL HANDLER TESTS PASSED');
  process.exit(0);
}).catch(err => { console.error('\nVERCEL TEST FAILED:', err.message); process.exit(1); });
