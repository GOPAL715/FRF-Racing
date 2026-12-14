#!/usr/bin/env node
/** API smoke test: boots the server on an ephemeral port and exercises the flow
 *  guest -> ticket -> poll -> lobby -> results -> profile/history. Run: node server/test.js */
'use strict';
const { createServer } = require('./server');
const { JsonStore } = require('./store');
const { MemoryBackend } = require('./queue');
const { RaceRoom, createTrack, WSConn } = require('./race-server');

async function main() {
  const server = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), apiRateLimitPerMin: 100000, guestRateLimitPerMin: 100000 }); // suite makes >120 req/min and >10 identities/min by design
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, body, token) => {
    const res = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); console.log('  ok:', msg); };
  // Multiplayer paths require a registered account — helper mirrors the guest
  // call shape ({status, json:{playerId, token}}) for drop-in conversion.
  let acctSeq = 0;
  const mkAccount = (name, caller = call) => caller('POST', '/api/v1/auth/register', {
    email: 'acct' + Date.now() + '_' + (++acctSeq) + '@example.com', password: 'password-123', displayName: name || 'Racer', color: '#22d3ee',
  });

  try {
    console.log('FRF Race API test against', base);
    const health = await call('GET', '/api/v1/health');
    assert(health.status === 200 && health.json.ok, 'health');
    const ver = await call('GET', '/api/v1/version');
    assert(ver.status === 200 && ver.json.version === '3.0.0' && ver.json.runtime === 'node', 'version endpoint reports package version');
    const status = await call('GET', '/api/v1/status');
    assert(status.status === 200 && status.json.status === 'ok' && status.json.service === 'frf-race-api' && status.json.version === '3.0.0' && typeof status.json.uptimeSec === 'number' && typeof status.json.ts === 'string', 'public status endpoint responds (no auth)');

    const guest = await call('POST', '/api/v1/auth/guest', { displayName: 'Tester', color: '#ff2e4d' });
    assert(guest.status === 201 && guest.json.playerId && guest.json.token, 'guest auth issues token');
    const guestTicket = await call('POST', '/api/v1/matchmaking/tickets', { playerId: guest.json.playerId, region: 'auto', mode: 'circuit' }, guest.json.token);
    assert(guestTicket.status === 403, 'guest token cannot create multiplayer tickets (403 account required)');
    const acct = await mkAccount('Tester');
    assert(acct.status === 201 && acct.json.playerId && acct.json.token, 'account register issues token (multiplayer identity)');
    const pid = acct.json.playerId;
    const tok = acct.json.token;

    const bad = await call('POST', '/api/v1/matchmaking/tickets', { playerId: 'nope' });
    assert(bad.status === 401, 'ticket rejected for unknown player');

    const ticket = await call('POST', '/api/v1/matchmaking/tickets', { playerId: pid, region: 'auto', mode: 'circuit' }, tok);
    assert(ticket.status === 201 && ticket.json.ticketId, 'ticket created');
    const tid = ticket.json.ticketId;

    let matched = null;
    for (let i = 0; i < 60 && !matched; i++) {
      await new Promise(r => setTimeout(r, 250));
      const t = await call('GET', '/api/v1/matchmaking/tickets/' + tid, undefined, tok);
      if (t.json.status === 'matched') matched = t.json;
    }
    assert(matched, 'solo ticket matched after bot-fill timeout');
    assert(matched && matched.lobbyId && matched.raceId && matched.server.tickRate >= 30, 'ticket matched with lobby + race server details');

    const lobby = await call('GET', '/api/v1/lobbies/' + matched.lobbyId, undefined, tok);
    assert(lobby.status === 200 && lobby.json.racers.length === 6, 'solo lobby has 6 racers (player + 5 bots)');
    assert(lobby.json.racers.some(r => r.playerId === pid), 'lobby includes the player');
    assert(new Set(lobby.json.racers.map(r => r.color)).size === lobby.json.racers.length, 'all cars have distinct colors');
    assert(lobby.json.racers.every(r => r.skill >= 0), 'racers carry skill/lane data');

    const placements = lobby.json.racers.map((r, i) => ({ playerName: r.displayName, position: i + 1, timeMs: 90000 + i * 1200 }));
    const result = await call('POST', '/api/v1/races/' + matched.raceId + '/results', {
      playerId: pid, placements, playerPosition: placements.findIndex(x => x.playerName === 'Tester') + 1, durationMs: 90000, mode: 'circuit', laps: 3,
    }, tok);
    assert(result.status === 201 && result.json.ok, 'results accepted');

    const invalid = await call('POST', '/api/v1/races/x/results', { playerId: pid, placements: [{ position: 2, timeMs: 1 }, { position: 2, timeMs: 2 }] }, tok);
    assert(invalid.status === 400, 'invalid placements rejected');
    const tooMany = await call('POST', '/api/v1/races/x/results', { playerId: pid, placements: Array.from({ length: 100 }, (_, i) => ({ position: i + 1, timeMs: 1000 + i })) }, tok);
    assert(tooMany.status === 400, 'placements over cap rejected (400)');

    const profile = await call('GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
    assert(profile.status === 200 && profile.json.displayName === 'Tester' && !profile.json.token, 'profile (token not leaked)');

    const history = await call('GET', '/api/v1/players/' + pid + '/race-history', undefined, tok);
    assert(history.status === 200 && history.json.history.length === 1, 'race history has the saved race');

    const lbPost = await call('POST', '/api/v1/races/' + matched.raceId + '_lb/results', {
      playerId: pid, placements, playerPosition: 1, durationMs: 90000, mode: 'circuit', laps: 3, trackId: 'coast',
    }, tok);
    assert(lbPost.status === 201, 'tracked result recorded for leaderboard');
    const fastPost = await call('POST', '/api/v1/races/' + matched.raceId + '_fast/results', {
      playerId: pid, placements, playerPosition: 1, durationMs: 1000, mode: 'circuit', laps: 3, trackId: 'coast',
    }, tok);
    assert(fastPost.status === 400, 'implausibly fast durationMs rejected (400)');
    const fastPlace = await call('POST', '/api/v1/races/' + matched.raceId + '_fast2/results', {
      playerId: pid, placements: placements.map(p => ({ ...p, timeMs: 1000 })), playerPosition: 1, durationMs: 90000, mode: 'circuit', laps: 3, trackId: 'coast',
    }, tok);
    assert(fastPlace.status === 400, 'implausibly fast placement timeMs rejected (400)');
    const stuntAbsurd = await call('POST', '/api/v1/races/' + matched.raceId + '_stunt/results', {
      playerId: pid, placements, playerPosition: 1, durationMs: 90000, mode: 'stunt', laps: 3, trackId: 'coast', stuntScore: 10000000,
    }, tok);
    assert(stuntAbsurd.status === 400, 'implausible stuntScore rejected (400)');
    const lb = await call('GET', '/api/v1/leaderboard?trackId=coast');
    assert(lb.status === 200 && lb.json.entries.length >= 1 && lb.json.entries[0].playerId === pid && lb.json.entries[0].timeMs === 90000, 'leaderboard returns best coast time for the player');
    assert(typeof lb.json.entries[0].rank === 'string' && lb.json.entries[0].rank.includes('Bronze'), 'leaderboard entries carry XP rank tier');
    const lbFuture = await call('GET', '/api/v1/leaderboard?trackId=coast&since=2999-01-01T00:00:00Z', undefined, tok);
    assert(lbFuture.status === 200 && !lbFuture.json.entries.some(e => e.playerId === pid), 'leaderboard since=future excludes old results');
    const lbWeek = await call('GET', '/api/v1/leaderboard?trackId=coast&since=7d', undefined, tok);
    assert(lbWeek.status === 200 && lbWeek.json.entries.some(e => e.playerId === pid), 'leaderboard since=7d includes fresh results');
    const lbBad = await call('GET', '/api/v1/leaderboard?trackId=nope');
    assert(lbBad.status === 400, 'leaderboard rejects unknown trackId (400)');
    const g2nd = await mkAccount('Second');
    const lbPost2 = await call('POST', '/api/v1/races/' + matched.raceId + '_lb2/results', {
      playerId: g2nd.json.playerId, placements, playerPosition: 2, durationMs: 95000, mode: 'circuit', laps: 3, trackId: 'coast',
    }, g2nd.json.token);
    assert(lbPost2.status === 201, 'second leaderboard entry recorded');
    const lbPage0 = await call('GET', '/api/v1/leaderboard?trackId=coast&limit=1&offset=0');
    assert(lbPage0.json.entries.length === 1 && lbPage0.json.entries[0].playerId === pid && lbPage0.json.entries[0].timeMs === 90000, 'leaderboard page 1 (limit=1) returns fastest entry');
    const lbPage1 = await call('GET', '/api/v1/leaderboard?trackId=coast&limit=1&offset=1');
    assert(lbPage1.json.entries.length === 1 && lbPage1.json.entries[0].playerId === g2nd.json.playerId && lbPage1.json.entries[0].timeMs === 95000, 'leaderboard page 2 (offset=1) returns second entry');

    // --- Mode filter: sprint results are separate from circuit results ---
    const g3rd = await mkAccount('Sprinter');
    const lbSprintPost = await call('POST', '/api/v1/races/' + matched.raceId + '_lbs/results', {
      playerId: g3rd.json.playerId, placements, playerPosition: 1, durationMs: 80000, mode: 'sprint', laps: 1, trackId: 'coast',
    }, g3rd.json.token);
    assert(lbSprintPost.status === 201, 'sprint leaderboard entry recorded');
    const lbSprint = await call('GET', '/api/v1/leaderboard?trackId=coast&mode=sprint');
    assert(lbSprint.status === 200 && lbSprint.json.mode === 'sprint' && lbSprint.json.entries.length === 1 && lbSprint.json.entries[0].playerId === g3rd.json.playerId && lbSprint.json.entries[0].timeMs === 80000, 'leaderboard mode=sprint returns only sprint entries');
    const lbCircuit = await call('GET', '/api/v1/leaderboard?trackId=coast&mode=circuit');
    assert(lbCircuit.status === 200 && lbCircuit.json.entries.every(e => e.playerId !== g3rd.json.playerId), 'leaderboard mode=circuit excludes sprint-only player');
    const lbModeBad = await call('GET', '/api/v1/leaderboard?trackId=coast&mode=nope');
    assert(lbModeBad.status === 400, 'leaderboard rejects unknown mode (400)');
    const lbDrift = await call('GET', '/api/v1/leaderboard?trackId=coast&mode=drift');
    assert(lbDrift.status === 200 && lbDrift.json.mode === 'drift', 'leaderboard accepts drift mode filter');

    // --- XP/levels: finish=100, win +50, podium +25; level=floor(sqrt(xp/100))+1 ---
    const gx = await call('POST', '/api/v1/auth/guest', { displayName: 'XpMain', color: '#ffffff' });
    assert(gx.status === 201 && gx.json.profile.xp === 0 && gx.json.profile.level === 1, 'new player starts at xp 0 level 1');
    const xpPost = (suffix, pos) => call('POST', '/api/v1/races/' + suffix + '/results', {
      playerId: gx.json.playerId, placements, playerPosition: pos, durationMs: 90000, mode: 'circuit', laps: 3, trackId: 'coast',
    }, gx.json.token);
    assert((await xpPost('xp_win', 1)).status === 201, 'xp win result recorded');
    let profXp = await call('GET', '/api/v1/players/' + gx.json.playerId + '/profile', undefined, gx.json.token);
    assert(profXp.json.xp === 150 && profXp.json.level === 2, 'win awards 150 xp → level 2 (xp=' + profXp.json.xp + ' level=' + profXp.json.level + ')');
    assert((await xpPost('xp_mid', 5)).status === 201, 'xp mid-pack result recorded');
    profXp = await call('GET', '/api/v1/players/' + gx.json.playerId + '/profile', undefined, gx.json.token);
    assert(profXp.json.xp === 250 && profXp.json.level === 2, 'mid-pack finish adds 100 xp (xp=' + profXp.json.xp + ')');
    assert((await xpPost('xp_win2', 1)).status === 201, 'xp second win recorded');
    profXp = await call('GET', '/api/v1/players/' + gx.json.playerId + '/profile', undefined, gx.json.token);
    assert(profXp.json.xp === 400 && profXp.json.level === 3, 'second win reaches 400 xp → level 3 (xp=' + profXp.json.xp + ' level=' + profXp.json.level + ')');

    // --- Achievements: server-evaluated on recordRace ---
    const ga = await call('POST', '/api/v1/auth/guest', { displayName: 'Achiever', color: '#ffffff' });
    const achPost = (suffix, over) => call('POST', '/api/v1/races/' + suffix + '/results', {
      playerId: ga.json.playerId, placements, playerPosition: 4, durationMs: 90000, mode: 'circuit', laps: 3, trackId: 'coast', ...over,
    }, ga.json.token);
    const achOf = async () => (await call('GET', '/api/v1/players/' + ga.json.playerId + '/profile', undefined, ga.json.token)).json.achievements || [];
    assert((await achPost('ach_win', { playerPosition: 1 })).status === 201, 'ach first-win result recorded');
    assert((await achOf()).includes('first-win'), 'first-win achievement unlocked');
    assert((await achPost('ach_stunt', { mode: 'stunt', stuntScore: 1500 })).status === 201, 'ach stunt result recorded');
    assert((await achOf()).includes('stunt-1000'), 'stunt-1000 achievement unlocked');
    for (const t of ['canyon', 'forest', 'harbor', 'ice', 'city']) assert((await achPost('ach_' + t, { trackId: t })).status === 201, 'ach ' + t + ' result recorded');
    assert((await achOf()).includes('all-tracks'), 'all-tracks achievement unlocked (6 tracks)');
    assert((await achPost('ach_sprint', { mode: 'sprint', laps: 1 })).status === 201, 'ach sprint result recorded');
    assert((await achPost('ach_survival', { mode: 'survival' })).status === 201, 'ach survival result recorded');
    const achAll = await achOf();
    assert(achAll.includes('all-modes'), 'all-modes achievement unlocked (4 modes): ' + achAll.join(','));
    assert(new Set(achAll).size === achAll.length, 'achievements list has no duplicates');

    // --- Weather: validated on tickets, carried into the lobby ---
    const gw = await mkAccount('Weatherman');
    const wt = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gw.json.playerId, mode: 'circuit', trackId: 'forest', weather: 'rain' }, gw.json.token);
    assert(wt.status === 201, 'weather ticket created');
    const wtState = await call('GET', '/api/v1/matchmaking/tickets/' + wt.json.ticketId, undefined, gw.json.token);
    assert(wtState.json.weather === 'rain', 'ticket carries validated weather');
    const wtBad = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gw.json.playerId, mode: 'circuit', trackId: 'canyon', weather: 'bogus' }, gw.json.token);
    const wtBadState = await call('GET', '/api/v1/matchmaking/tickets/' + wtBad.json.ticketId, undefined, gw.json.token);
    assert(wtBadState.json.weather === 'clear', 'invalid weather falls back to clear');
    await call('DELETE', '/api/v1/matchmaking/tickets/' + wtBad.json.ticketId, undefined, gw.json.token);
    let wMatched = null;
    for (let i = 0; i < 40 && !wMatched; i++) {
      await new Promise(r => setTimeout(r, 250));
      const x = await call('GET', '/api/v1/matchmaking/tickets/' + wt.json.ticketId, undefined, gw.json.token);
      if (x.json.status === 'matched') wMatched = x.json;
    }
    assert(wMatched, 'weather ticket matched (solo bot-fill)');
    const wLobby = await call('GET', '/api/v1/lobbies/' + wMatched.lobbyId, undefined, gw.json.token);
    assert(wLobby.json.weather === 'rain', 'lobby carries room weather');

    // --- Custom tracks online: validated points via ticket -> lobby ---
    {
      const gc = await mkAccount('Customizer');
      const square = [[0, 80], [60, 30], [40, -50], [-30, -70], [-70, -10], [-40, 50]];
      const ct = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gc.json.playerId, mode: 'circuit', trackId: 'custom', trackPoints: square, trackName: 'Square GP' }, gc.json.token);
      assert(ct.status === 201, 'custom ticket created');
      const ctState = await call('GET', '/api/v1/matchmaking/tickets/' + ct.json.ticketId, undefined, gc.json.token);
      assert(ctState.json.trackId === 'custom' && Array.isArray(ctState.json.trackPoints) && ctState.json.trackPoints.length === 6, 'ticket carries validated custom points');
      let cm = null;
      for (let i = 0; i < 40 && !cm; i++) {
        await new Promise(r => setTimeout(r, 250));
        const x = await call('GET', '/api/v1/matchmaking/tickets/' + ct.json.ticketId, undefined, gc.json.token);
        if (x.json.status === 'matched') cm = x.json;
      }
      assert(cm, 'custom ticket matched (solo bot-fill)');
      const cLobby = await call('GET', '/api/v1/lobbies/' + cm.lobbyId, undefined, gc.json.token);
      assert(cLobby.json.trackId === 'custom' && cLobby.json.trackPoints.length === 6 && cLobby.json.trackName === 'Square GP', 'lobby carries custom track points + name');
      const badPt = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gc.json.playerId, mode: 'circuit', trackId: 'custom', trackPoints: [[0, 0], [1, 1], [2, 2]] }, gc.json.token);
      const badPtState = await call('GET', '/api/v1/matchmaking/tickets/' + badPt.json.ticketId, undefined, gc.json.token);
      assert(badPtState.json.trackId === 'coast', 'invalid custom points fall back to coast');
      await call('DELETE', '/api/v1/matchmaking/tickets/' + badPt.json.ticketId, undefined, gc.json.token);
    }

    const cancel = await call('POST', '/api/v1/matchmaking/tickets', { playerId: pid }, tok);
    const del = await call('DELETE', '/api/v1/matchmaking/tickets/' + cancel.json.ticketId, undefined, tok);
    assert(del.status === 200, 'ticket can be cancelled');

    // --- Grouping: three queued humans share one lobby/race, with ONLY themselves ---
    const gB = await mkAccount('Bee');
    const gC = await mkAccount('Cee');
    const gD = await mkAccount('Dee');
    const tB = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gB.json.playerId, mode: 'circuit', trackId: 'canyon' }, gB.json.token);
    const tC = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gC.json.playerId, mode: 'circuit', trackId: 'canyon' }, gC.json.token);
    const tD = await call('POST', '/api/v1/matchmaking/tickets', { playerId: gD.json.playerId, mode: 'circuit', trackId: 'canyon' }, gD.json.token);
    let mB = null, mC = null, mD = null;
    for (let i = 0; i < 24 && !(mB && mC && mD); i++) {
      await new Promise(r => setTimeout(r, 250));
      if (!mB) { const x = await call('GET', '/api/v1/matchmaking/tickets/' + tB.json.ticketId, undefined, gB.json.token); if (x.json.status === 'matched') mB = x.json; }
      if (!mC) { const x = await call('GET', '/api/v1/matchmaking/tickets/' + tC.json.ticketId, undefined, gC.json.token); if (x.json.status === 'matched') mC = x.json; }
      if (!mD) { const x = await call('GET', '/api/v1/matchmaking/tickets/' + tD.json.ticketId, undefined, gD.json.token); if (x.json.status === 'matched') mD = x.json; }
    }
    assert(mB && mC && mD && mB.raceId === mC.raceId && mC.raceId === mD.raceId && mB.lobbyId === mD.lobbyId, 'three humans grouped into the same race');
    assert(mB.trackId === 'canyon', 'group agreed on the Canyon track');
    const groupLobby = await call('GET', '/api/v1/lobbies/' + mB.lobbyId, undefined, gB.json.token);
    assert(groupLobby.json.racers.length === 3 && groupLobby.json.racers.every(r => !r.isBot), 'multiplayer lobby = only the 3 humans (never bots)');

    // --- Auth enforcement: missing token 401, someone else's token 403 ---
    const noTokTicket = await call('POST', '/api/v1/matchmaking/tickets', { playerId: pid });
    assert(noTokTicket.status === 401, 'ticket without bearer token rejected (401)');
    const wrongTokTicket = await call('POST', '/api/v1/matchmaking/tickets', { playerId: pid }, gB.json.token);
    assert(wrongTokTicket.status === 403, 'ticket with another player token rejected (403)');
    const profNoTok = await call('GET', '/api/v1/players/' + pid + '/profile');
    assert(profNoTok.status === 401, 'profile without token rejected (401)');
    const profWrongTok = await call('GET', '/api/v1/players/' + pid + '/profile', undefined, gB.json.token);
    assert(profWrongTok.status === 403, 'profile with another player token rejected (403)');
    const patched = await call('PATCH', '/api/v1/players/' + pid + '/profile', { displayName: 'TesterTwo', color: '#123456' }, tok);
    assert(patched.status === 200 && patched.json.displayName === 'TesterTwo' && patched.json.color === '#123456' && !patched.json.token, 'profile PATCH updates own name/color (token not leaked)');

    // --- Garage cosmetics: decal/accent PATCH whitelist ---
    const patchGarage = await call('PATCH', '/api/v1/players/' + pid + '/profile', { decal: 'stripe', accent: '#22d3ee' }, tok);
    assert(patchGarage.status === 200 && patchGarage.json.decal === 'stripe' && patchGarage.json.accent === '#22d3ee', 'profile PATCH applies garage decal/accent');
    const patchBadGarage = await call('PATCH', '/api/v1/players/' + pid + '/profile', { decal: 'bogus', accent: 'red' }, tok);
    assert(patchBadGarage.status === 200 && patchBadGarage.json.decal === 'stripe' && patchBadGarage.json.accent === '#22d3ee', 'profile PATCH ignores invalid decal/accent values');
    const patchCar = await call('PATCH', '/api/v1/players/' + pid + '/profile', { car: 'muscle' }, tok);
    assert(patchCar.status === 200 && patchCar.json.car === 'muscle', 'profile PATCH sets car body (muscle)');
    const patchCarBad = await call('PATCH', '/api/v1/players/' + pid + '/profile', { car: 'rocket' }, tok);
    assert(patchCarBad.status === 200 && patchCarBad.json.car === 'muscle', 'profile PATCH ignores invalid car body');

    // --- Racing clubs: create/join/board/leave with leadership passing ---
    {
      const mate = ga; // reuse the Achiever guest (suite is near the per-IP guest cap here)
      assert(mate.json.token, 'club mate guest available');
      const clubBadTag = await call('POST', '/api/v1/clubs', { name: 'Bad', tag: 'toolong1' }, tok);
      assert(clubBadTag.status === 400, 'invalid club tag rejected (400)');
      const clubNoTok = await call('POST', '/api/v1/clubs', { name: 'Nope', tag: 'NOPE' });
      assert(clubNoTok.status === 401, 'club create requires token (401)');
      const club = await call('POST', '/api/v1/clubs', { name: 'Night Owls', tag: 'owl' }, tok);
      assert(club.status === 201 && club.json.club.tag === 'OWL' && club.json.club.leaderId === pid && club.json.club.members.length === 1, 'club created (tag uppercased, creator leads)');
      const clubDup = await call('POST', '/api/v1/clubs', { name: 'Copy', tag: 'OWL' }, mate.json.token);
      assert(clubDup.status === 409, 'duplicate club tag rejected (409)');
      const joined = await call('POST', '/api/v1/clubs/' + club.json.club.id + '/join', {}, mate.json.token);
      assert(joined.status === 200 && joined.json.club.members.length === 2 && joined.json.club.members.some(m => m.displayName === 'Achiever'), 'second player joins club by id (enriched members)');
      const byTag = await call('GET', '/api/v1/clubs?tag=owl', undefined, mate.json.token);
      assert(byTag.status === 200 && byTag.json.club.id === club.json.club.id, 'club findable by tag');
      const board = await call('GET', '/api/v1/clubs/' + club.json.club.id + '/leaderboard?trackId=coast', undefined, mate.json.token);
      assert(board.status === 200 && board.json.entries.some(e => e.playerId === pid), 'club leaderboard includes member best time');
      const leftLead = await call('POST', '/api/v1/clubs/' + club.json.club.id + '/leave', {}, tok);
      assert(leftLead.status === 200 && leftLead.json.club.leaderId === mate.json.playerId && leftLead.json.club.members.length === 1, 'leader leave passes leadership to next member');
      const leftLast = await call('POST', '/api/v1/clubs/' + club.json.club.id + '/leave', {}, mate.json.token);
      assert(leftLast.status === 200 && leftLast.json.club === null, 'last member leaving deletes the club');
      const gone = await call('GET', '/api/v1/clubs/' + club.json.club.id, undefined, mate.json.token);
      assert(gone.status === 404, 'deleted club 404s');
    }

    // --- Account deletion: self-service, club cleanup, token dies ---
    {
      const gxClub = await call('POST', '/api/v1/clubs', { name: 'Doomed Club', tag: 'DOOM' }, gx.json.token);
      assert(gxClub.status === 201, 'deletion-test club created');
      const delWrong = await call('DELETE', '/api/v1/players/' + gx.json.playerId, undefined, tok);
      assert(delWrong.status === 403, 'delete another player rejected (403)');
      const delNoTok = await call('DELETE', '/api/v1/players/' + gx.json.playerId);
      assert(delNoTok.status === 401, 'delete without token rejected (401)');
      const del = await call('DELETE', '/api/v1/players/' + gx.json.playerId, undefined, gx.json.token);
      assert(del.status === 200 && del.json.ok, 'account deleted (200)');
      const profAfterDel = await call('GET', '/api/v1/players/' + gx.json.playerId + '/profile', undefined, gx.json.token);
      assert(profAfterDel.status === 401, 'deleted player token no longer authenticates (401)');
      const clubAfterDel = await call('GET', '/api/v1/clubs/' + gxClub.json.club.id, undefined, tok);
      assert(clubAfterDel.status === 404, 'deleted sole-leader club removed');
    }
    const patchWrong = await call('PATCH', '/api/v1/players/' + pid + '/profile', { displayName: 'Hax' }, gB.json.token);
    assert(patchWrong.status === 403, 'profile PATCH with another player token rejected (403)');
    const patchNoTok = await call('PATCH', '/api/v1/players/' + pid + '/profile', { displayName: 'Hax' });
    assert(patchNoTok.status === 401, 'profile PATCH without token rejected (401)');
    const pubProf = await call('GET', '/api/v1/players/' + pid + '/public', undefined, tok);
    assert(pubProf.status === 200 && pubProf.json.playerId === pid && !('email' in pubProf.json) && !('token' in pubProf.json), 'public profile sanitized (no email/token)');
    const pub404 = await call('GET', '/api/v1/players/p_nope123/public', undefined, tok);
    assert(pub404.status === 404, 'public profile unknown player 404');

    // --- Player search: name-prefix match, auth required (finds the PATCHed TesterTwo) ---
    const srch = await call('GET', '/api/v1/players/search?q=tester', undefined, tok);
    assert(srch.status === 200 && srch.json.players.some(p => p.playerId === pid && p.displayName === 'TesterTwo'), 'player search finds by name prefix');
    const srchEmpty = await call('GET', '/api/v1/players/search?q=', undefined, tok);
    assert(srchEmpty.status === 200 && srchEmpty.json.players.length === 0, 'empty search returns no players');
    const srchNoTok = await call('GET', '/api/v1/players/search?q=search');
    assert(srchNoTok.status === 401, 'player search requires token (401)');
    const fbOk = await call('POST', '/api/v1/feedback', { category: 'bug', message: 'Ice track feels slippery (good)', rating: 4 }, tok);
    assert(fbOk.status === 201 && fbOk.json.feedback.id.startsWith('fb_') && fbOk.json.feedback.playerId === pid && fbOk.json.feedback.category === 'bug', 'feedback accepted and stored (201)');
    const fbEmpty = await call('POST', '/api/v1/feedback', { category: 'bug', message: '   ' }, tok);
    assert(fbEmpty.status === 400, 'empty feedback message rejected (400)');
    const fbBadCat = await call('POST', '/api/v1/feedback', { category: 'spam', message: 'hi' }, tok);
    assert(fbBadCat.status === 400, 'invalid feedback category rejected (400)');
    const fbBadRating = await call('POST', '/api/v1/feedback', { message: 'hi', rating: 9 }, tok);
    assert(fbBadRating.status === 400, 'out-of-range feedback rating rejected (400)');
    const fbNoTok = await call('POST', '/api/v1/feedback', { message: 'hi' });
    assert(fbNoTok.status === 401, 'feedback requires token (401)');

    // --- JWT mode: AUTH_SECRET signs expiring tokens; wrong-secret/expired rejected ---
    {
      const { signToken } = require('./auth');
      const jwtSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), authSecret: 'test-secret-1' });
      await new Promise(r => jwtSrv.listen(0, '127.0.0.1', r));
      const jb = 'http://127.0.0.1:' + jwtSrv.address().port;
      const jcall = async (method, path, body, token) => {
        const res = await fetch(jb + path, {
          method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => ({})) };
      };
      const jg = await mkAccount('Jwt', jcall);
      assert(jg.status === 201 && typeof jg.json.token === 'string' && jg.json.token.split('.').length === 3, 'JWT guest token issued (signed 3-part token)');
      const jt = await jcall('POST', '/api/v1/matchmaking/tickets', { playerId: jg.json.playerId }, jg.json.token);
      assert(jt.status === 201, 'ticket accepted with valid JWT');
      const wrongSecret = signToken(jg.json.playerId, 'wrong-secret', 3600);
      const jt2 = await jcall('POST', '/api/v1/matchmaking/tickets', { playerId: jg.json.playerId }, wrongSecret);
      assert(jt2.status === 401, 'ticket with wrong-secret JWT rejected (401)');
      const expired = signToken(jg.json.playerId, 'test-secret-1', -60);
      const jt3 = await jcall('POST', '/api/v1/matchmaking/tickets', { playerId: jg.json.playerId }, expired);
      assert(jt3.status === 401, 'ticket with expired JWT rejected (401)');
      const refreshed = await jcall('POST', '/api/v1/auth/refresh', undefined, expired);
      assert(refreshed.status === 200 && refreshed.json.token.split('.').length === 3, 'expired JWT refreshed within grace window');
      const jt4 = await jcall('POST', '/api/v1/matchmaking/tickets', { playerId: jg.json.playerId }, refreshed.json.token);
      assert(jt4.status === 201, 'ticket accepted with refreshed JWT');

      // --- Named accounts: register/login, duplicate, wrong password ---
      const reg = await jcall('POST', '/api/v1/auth/register', { email: 'Tester@Example.com', password: 'correct-horse-1', displayName: 'AcctTester', color: '#123456' });
      assert(reg.status === 201 && reg.json.token, 'account register issues token');
      const dup = await jcall('POST', '/api/v1/auth/register', { email: 'tester@example.com', password: 'correct-horse-1' });
      assert(dup.status === 409, 'duplicate register rejected (409, case-insensitive email)');
      const badPw = await jcall('POST', '/api/v1/auth/login', { email: 'tester@example.com', password: 'wrong-password' });
      assert(badPw.status === 401, 'login with wrong password rejected (401)');
      const login = await jcall('POST', '/api/v1/auth/login', { email: 'TESTER@example.com', password: 'correct-horse-1' });
      assert(login.status === 200 && login.json.token, 'login with correct password issues token');
      // --- Login throttle: >8 attempts/min per email → 429 ---
      let throttleStatus = 0;
      for (let i = 0; i < 10; i++) {
        const bad = await call('POST', '/api/v1/auth/login', { email: 'throttle@x.com', password: 'wrong-password' });
        throttleStatus = bad.status;
      }
      assert(throttleStatus === 429, 'login attempts throttled per email (429 after >8/min)');
      const loginProf = await fetch(jb + '/api/v1/players/' + reg.json.playerId + '/profile', { headers: { Authorization: 'Bearer ' + login.json.token } });
      const loginProfJson = await loginProf.json();
      assert(loginProf.status === 200 && loginProfJson.email === 'tester@example.com' && !loginProfJson.passHash, 'account profile via login token (email present, hash hidden)');
      const shortPw = await jcall('POST', '/api/v1/auth/register', { email: 'x@y.com', password: 'short' });
      assert(shortPw.status === 400, 'register with short password rejected (400)');
      jwtSrv.close();
      await jwtSrv.closeStores();
    }

    // --- JWT key rotation: previous-secret tokens verify via kid during rollover ---
    {
      const { signToken } = require('./auth');
      const rotSrv = createServer({
        store: new JsonStore(null), backend: new MemoryBackend(),
        authSecret: 'new-secret', authKid: 'v2', authSecretPrevious: 'test-secret-1', authKidPrevious: 'v1',
      });
      await new Promise(r => rotSrv.listen(0, '127.0.0.1', r));
      const rb = 'http://127.0.0.1:' + rotSrv.address().port;
      const rcall = async (method, path, body, token) => {
        const res = await fetch(rb + path, {
          method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => ({})) };
      };
      const rg = await rcall('POST', '/api/v1/auth/register', { email: 'rot' + Date.now() + '@example.com', password: 'password-123', displayName: 'Rot', color: '#ffffff' });
      const kidOf = t => JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString()).kid;
      assert(kidOf(rg.json.token) === 'v2', 'new tokens signed with current kid v2');
      const oldTok = signToken(rg.json.playerId, 'test-secret-1', 3600, 'v1', { acc: 1 });
      const rtOld = await rcall('POST', '/api/v1/matchmaking/tickets', { playerId: rg.json.playerId }, oldTok);
      assert(rtOld.status === 201, 'previous-secret (v1) token still verifies during rotation');
      const rtNew = await rcall('POST', '/api/v1/matchmaking/tickets', { playerId: rg.json.playerId }, rg.json.token);
      assert(rtNew.status === 201, 'current-secret (v2) token verifies');
      rotSrv.close();
      await rotSrv.closeStores();
    }
    assert(mB.server && mB.server.protocol === 'websocket' && mB.server.tickRate >= 30, 'matched ticket carries race-server details (30 Hz)');

    // --- Track definitions: all three layouts build sane sampled circuits ---
    for (const [tid, sx, sz] of [['coast', 0, 120], ['canyon', 0, 120], ['forest', 0, 125], ['harbor', 0, 125], ['ice', 0, 120], ['city', 0, 125]]) {
      const tr = createTrack(tid);
      assert(tr.trackLen > 500 && tr.samples.length === 600 && Math.abs(tr.samples[0].x - sx) < 1 && Math.abs(tr.samples[0].z - sz) < 1, 'track ' + tid + ' sampled correctly (' + Math.round(tr.trackLen) + ' m)');
    }

    // --- Verified results: drive an authoritative room to completion in-process,
    //     then prove the API stores the SERVER's placements, not the client's claims ---
    {
      const track = createTrack();
      let captured = null;
      const room = new RaceRoom(track, 'race_unit', { mode: 'sprint', laps: 1, onResults: (id, res) => { captured = res; } });
      const me = room.addHuman({ send: () => {}, close: () => {} }, { playerId: pid, name: 'Tester', color: '#ff2e4d', slot: 0 });
      room.setInput(me, { gas: true, brake: false, left: false, right: false, drift: false });
      let now = Date.now(); room.firstJoinAt = now - 6000;
      const wrapPi = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
      let lastProg = me.progress, stallSteps = 0;
      for (let i = 0; i < 9000 && room.phase !== 'finished'; i++) {
        now += 33;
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
      assert(me.finished && captured, 'in-process room finished with captured results');
      assert(captured.placements.length === 6 && captured.placements.every((x, i) => x.position === i + 1), 'verified placements are a 1..6 permutation (solo field)');
      const myServerPlacement = captured.placements.find(x => x.playerId === pid);
      assert(myServerPlacement && captured.placements[0].timeMs <= myServerPlacement.timeMs, 'verified winner time <= our time');
      server.raceServer.recordResults('race_unit', captured);
      const bogus = await call('POST', '/api/v1/races/race_unit/results', {
        playerId: pid, playerPosition: 1, durationMs: 1,
        placements: captured.placements.map(x => ({ playerName: x.playerName, position: x.position, timeMs: 1 })),
      }, tok);
      assert(bogus.status === 201 && bogus.json.verified === true && bogus.json.playerPosition === myServerPlacement.position,
        'API stores SERVER placements, ignoring client claims (verified)');
      const profAfter = await call('GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
      assert(profAfter.json.races === 3, 'verified race auto-recorded once; client submit deduped (races=3: main + leaderboard + verified)');
      const metrics = await call('GET', '/api/v1/metrics');
      assert(metrics.status === 200 && metrics.json.service === 'frf-race-api' && typeof metrics.json.uptimeSec === 'number', 'metrics endpoint responds');
      const promRes = await fetch(base + '/api/v1/metrics/prometheus');
      const promText = await promRes.text();
      assert(promRes.status === 200 && (promRes.headers.get('content-type') || '').includes('text/plain') && promText.includes('frf_players{instance="') && promText.includes('# TYPE frf_rooms_by_instance gauge') && promText.includes('frf_tick_ms{'), 'prometheus metrics exposed (text exposition)');
      assert(promText.includes('# HELP frf_rooms_by_track') && promText.includes('# HELP frf_races_by_track'), 'prometheus exposes by-track series');
      assert(metrics.json.racesByTrack && typeof metrics.json.racesByTrack === 'object' && metrics.json.roomsByTrack && typeof metrics.json.roomsByTrack === 'object', 'metrics JSON includes by-track counts');
      assert(typeof metrics.json.heapUsedMb === 'number' && metrics.json.heapUsedMb > 0 && typeof metrics.json.rssMb === 'number' && metrics.json.rssMb >= metrics.json.heapUsedMb, 'metrics JSON includes heap/RSS (MB)');
      assert(promText.includes('frf_heap_used_bytes{') && promText.includes('frf_rss_bytes{'), 'prometheus exposes heap/RSS byte gauges');
      assert(typeof metrics.json.wsDisconnects === 'number' && promText.includes('frf_ws_disconnects{'), 'metrics expose WS disconnect counter');
      const ready = await call('GET', '/api/v1/ready');
      assert(ready.status === 200 && ready.json.ok === true && ready.json.checks.store === true && ready.json.checks.matchmaking === true, 'readiness probe ok (store + matchmaking)');
      const origLog = console.log; const capturedLogs = [];
      console.log = (...a) => { capturedLogs.push(a.join(' ')); };
      try { await call('GET', '/api/v1/health'); await new Promise(r => setTimeout(r, 300)); } finally { console.log = origLog; }
      assert(capturedLogs.some(l => l.includes('"reqId"') && l.includes('/api/v1/health') && l.includes('"status":200')), 'api requests logged as JSON lines with reqId/status/ms');

      // --- LOG_LEVEL=error suppresses info access logs on a fresh instance ---
      {
        const quiet = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), logLevel: 'error', apiRateLimitPerMin: 100000 });
        await new Promise(r => quiet.listen(0, '127.0.0.1', r));
        const quietBase = 'http://127.0.0.1:' + quiet.address().port;
        const quietLogs = [];
        const origLog2 = console.log; console.log = (...a) => { quietLogs.push(a.join(' ')); };
        try {
          await fetch(quietBase + '/api/v1/health');
          await fetch(quietBase + '/api/v1/status');
          await new Promise(r => setTimeout(r, 300));
        } finally { console.log = origLog2; }
        assert(!quietLogs.some(l => l.includes('"reqId"')), 'LOG_LEVEL=error suppresses info access logs');
        quiet.close();
      }
    }

    // --- Latency hardening: stale inputs expire; oversized WS frames refused ---
    {
      const mkRoom = () => {
        const room = new RaceRoom(createTrack(), 'race_stale', { mode: 'sprint', laps: 1 });
        const r = room.addHuman({ send: () => {}, close: () => {} }, { playerId: pid, name: 'Stale', color: '#ffffff', slot: 0 });
        room.firstJoinAt = Date.now() - 6000; // solo room starts counting down immediately
        let now = Date.now();
        for (let i = 0; i < 400 && room.phase !== 'racing'; i++) { now += 33; room.step(now); }
        assert(room.phase === 'racing', 'stale-input fixture reached racing');
        return { room, r, tick: (n, input) => { for (let i = 0; i < n; i++) { if (input) room.setInput(r, input); now += 33; room.step(now); } } };
      };
      const GAS = { gas: true, brake: false, left: false, right: false, drift: false };
      const fresh = mkRoom();
      fresh.tick(30, GAS); // refreshed every tick, like a healthy client
      const stale = mkRoom();
      stale.tick(1, GAS); stale.tick(89, null); // one input, then silence (stalled client)
      assert(fresh.r.speedF > 8, 'continuously-refreshed input accelerates the car');
      assert(stale.r.inputAgeTicks > 22, 'unrefreshed input ages past the stale threshold');
      assert(stale.r.speedF < fresh.r.speedF * 0.6, 'stale gas is ignored — car coasts down instead of driving blind');
      stale.room.setInput(stale.r, GAS);
      assert(stale.r.inputAgeTicks === 0, 'fresh input resets the staleness budget');

      // --- Anti-cheat: impossible progress jumps clamped + strike recorded ---
      {
        const tp = mkRoom();
        tp.tick(10, GAS);
        const beforeP = tp.r.progress;
        tp.r.x += 60; // teleport jump
        tp.tick(1, null);
        assert((tp.r._teleportStrikes || 0) >= 1, 'teleport jump flagged with a strike');
        assert(tp.r.progress - beforeP < 60, 'teleport progress clamped (delta=' + (tp.r.progress - beforeP).toFixed(1) + 'm)');
      }
      const custTrack = createTrack('custom', [[0, 80], [60, 30], [40, -50], [-30, -70], [-70, -10], [-40, 50]]);
      assert(custTrack.id === 'custom' && custTrack.trackLen > 300, 'server samples custom track (len ' + Math.round(custTrack.trackLen) + 'm)');

      // --- Rematch: all finished humans voting restarts the room (run :r1) ---
      {
        const room = new RaceRoom(createTrack(), 'race_rematch', { mode: 'circuit', laps: 1 });
        const connA = { send: () => {}, close: () => {} };
        const connB = { send: m => { if (m.type === 'starting') connB.sawStarting = m; }, close: () => {} };
        const ra = room.addHuman(connA, { playerId: 'pa', name: 'A', color: '#ffffff', slot: 0 });
        const rb = room.addHuman(connB, { playerId: 'pb', name: 'B', color: '#eeeeee', slot: 1 });
        room.phase = 'racing'; room.simTime = 42;
        ra.finished = rb.finished = true; ra.progress = rb.progress = room.track.trackLen;
        room.castRematchVote(ra);
        assert(room.phase === 'racing' && room.run === 0, 'rematch waits for all humans to vote');
        room.castRematchVote(rb);
        assert(room.phase === 'countdown' && room.run === 1, 'all-yes vote restarts room into countdown (run 1)');
        assert(room.resultRaceId() === 'race_rematch:r1', 'rematch results id carries run suffix');
        assert(!ra.finished && !rb.finished && ra.progress === ra.startS, 'rematch reset racers to the grid');
        assert(connB.sawStarting && connB.sawStarting.rematch === true && connB.sawStarting.raceId === 'race_rematch:r1', 'rematch starting broadcast carries new raceId');
        room.phase = 'racing'; ra.finished = true; rb.finished = false;
        room.castRematchVote(rb); // unfinished: must be ignored
        room.castRematchVote(ra);
        assert(room.run === 1, 'vote does not restart while a human is still racing');
      }

      // --- Weather grip factors on the authoritative room ---
      const gripRoom = new RaceRoom(createTrack(), 'race_grip', { mode: 'circuit', laps: 1, weather: 'rain' });
      assert(gripRoom.weather === 'rain' && gripRoom.gripFactor === 0.7, 'rain room grip factor 0.7');
      const clearRoom = new RaceRoom(createTrack(), 'race_grip2', { mode: 'circuit', laps: 1 });
      assert(clearRoom.weather === 'clear' && clearRoom.gripFactor === 1, 'default room weather clear, grip 1');
      const iceRoom = new RaceRoom(createTrack('ice'), 'race_ice', { mode: 'circuit', laps: 1 });
      assert(Math.abs(iceRoom.gripFactor - 0.62) < 1e-9, 'ice track grip factor 0.62 (clear)');
      const iceRain = new RaceRoom(createTrack('ice'), 'race_ice2', { mode: 'circuit', laps: 1, weather: 'rain' });
      assert(Math.abs(iceRain.gripFactor - 0.434) < 1e-9, 'ice+rain grip factors multiply (0.434)');

      // --- Drift King: 90 s heat ends the race, placements by score ---
      {
        const room = new RaceRoom(createTrack(), 'race_drift', { mode: 'drift', laps: 3 });
        const rd = room.addHuman({ send: () => {}, close: () => {} }, { playerId: 'pd', name: 'Drifter', color: '#ffffff', slot: 0 });
        room.fillBots(4);
        room.phase = 'racing';
        rd.driftScore = 500; // parked player: score frozen, bots accumulate theirs
        let now = Date.now();
        for (let i = 0; i < 4000 && room.phase !== 'finished'; i++) { now += 33; room.step(now); }
        assert(room.phase === 'finished', 'drift heat ended at the timer');
        assert(room.results && room.results.placements.length === 4, 'drift results recorded for the field');
        const scores = room.results.placements.map(p => p.score);
        assert(scores.every((s, i) => i === 0 || scores[i - 1] >= s), 'drift placements ordered by score desc');
        const mine = room.results.placements.find(p => p.playerId === 'pd');
        assert(mine && mine.timeMs === 89500 && mine.score === 500, 'drift timeMs encodes score (90000-score)');
      }

      // --- Pursuit: slot-0 hunter tags every runner; hunter wins ---
      {
        const room = new RaceRoom(createTrack('city'), 'race_pursuit', { mode: 'pursuit', laps: 3 });
        const hunter = room.addHuman({ send: () => {}, close: () => {} }, { playerId: 'ph', name: 'Hunter', color: '#ffffff', slot: 0 });
        room.fillBots(6);
        room.phase = 'racing';
        room.hunterId = hunter.id;
        let now = Date.now();
        for (let i = 0; i < 6000 && room.phase !== 'finished'; i++) {
          now += 33;
          const target = [...room.racers.values()].find(r => r.isBot && !r.tagged);
          if (target) { hunter.x = target.x; hunter.z = target.z; } // drive-by tag positioning
          room.step(now);
        }
        assert(room.tags === 5, 'pursuit hunter tagged all 5 runners (tags=5)');
        assert(room.phase === 'finished', 'pursuit heat ended when all runners tagged');
        assert(room.results && room.results.trackId === 'city' && room.results.placements.length === 6, 'pursuit results recorded for the city field');
        const winner = room.results.placements.find(p => p.position === 1);
        assert(winner && winner.playerId === 'ph', 'pursuit hunter wins when everyone is tagged');
        assert(room.results.placements.every(p => p.timeMs >= 1000), 'pursuit timeMs values positive');
      }

      // --- Bot spacing: a fast bot eases off behind a slower one on its lane ---
      {
        const room = new RaceRoom(createTrack(), 'race_spacing', { mode: 'circuit', laps: 3 });
        room.fillBots(3);
        const bots = [...room.racers.values()].filter(r => r.isBot);
        const lead = bots[0], tail = bots[1];
        lead.skill = 20; tail.skill = 34;
        lead.lane = tail.lane = 0;
        lead.s = lead.progress = 100;
        tail.s = tail.progress = 94; // 6 m behind, same lane
        room.phase = 'racing';
        let now = Date.now();
        for (let i = 0; i < 60; i++) { now += 33; room.step(now); }
        const gap = room.track.wrapDelta(lead.s - tail.s, room.track.trackLen);
        assert(gap > 3 && gap < 9, `bot spacing holds follower behind leader (gap=${gap.toFixed(1)}m)`);
        assert(tail.speedF < 34, 'spacing slowed the follower below its skill target');
      }

      const fakeSocket = { ended: false, destroyed: false, on: () => {}, write: () => {}, end: function () { this.ended = true; } };
      const conn = new WSConn(fakeSocket);
      let serverClosed = false; conn.onclose = () => { serverClosed = true; };
      conn.feed(Buffer.from([0x81, 126, 0x4e, 0x20])); // text frame declaring 20000 bytes (> 16 KiB cap)
      assert(serverClosed && fakeSocket.ended, 'oversized WS frame refused (payload cap)');
      const slowSocket = { ended: false, destroyed: false, writableLength: 999999, on: () => {}, write: function () { this.wrote = (this.wrote || 0) + 1; }, end: function () { this.ended = true; } };
      const sc = new WSConn(slowSocket);
      sc.send({ type: 'state' });
      assert(!slowSocket.wrote, 'frame shed for slow client (backpressure)');
      slowSocket.writableLength = 0;
      sc.send({ type: 'state' });
      assert(slowSocket.wrote === 1, 'frame sent once socket drains');
    }

    // --- WebSocket race: two clients join, server simulates, both see each other ---
    const wsJoin = (joinMsg) => new Promise((resolve, reject) => {
      const ws = new WebSocket(base.replace('http', 'ws') + '/race');
      const c = { ws, states: [], welcome: null, starting: false };
      const to = setTimeout(() => reject(new Error('ws welcome timeout')), 9000);
      ws.onopen = () => ws.send(JSON.stringify(joinMsg));
      ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.type === 'welcome') { c.welcome = m; clearTimeout(to); resolve(c); }
        if (m.type === 'starting') c.starting = true;
        if (m.type === 'state') c.states.push(m);
      };
      ws.onerror = reject;
    });
    const alice = await wsJoin({ type: 'join', raceId: mB.raceId, playerId: gB.json.playerId, token: gB.json.token, name: 'Bee', color: '#2e7bff', mode: 'circuit', laps: 3, slot: 0 });
    const bob = await wsJoin({ type: 'join', raceId: mB.raceId, playerId: gC.json.playerId, token: gC.json.token, name: 'Cee', color: '#2ee66b', mode: 'circuit', laps: 3, slot: 1 });
    assert(alice.welcome && bob.welcome, 'both WS clients welcomed into the race room');

    // --- Quick-chat: preset indices relayed room-wide; invalid dropped ---
    {
      const aliceChats = [], bobChats = [];
      alice.ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.type === 'chat') aliceChats.push(m); });
      bob.ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.type === 'chat') bobChats.push(m); });
      alice.ws.send(JSON.stringify({ type: 'chat', preset: 2 }));
      await new Promise(r => setTimeout(r, 800));
      assert(bobChats.some(m => m.preset === 2 && m.name === 'Bee'), 'quick-chat preset relayed to roommate');
      assert(aliceChats.some(m => m.preset === 2), 'quick-chat echoed to sender');
      const beforeChats = bobChats.length;
      alice.ws.send(JSON.stringify({ type: 'chat', preset: 99 }));
      alice.ws.send(JSON.stringify({ type: 'chat', preset: 'hi' }));
      await new Promise(r => setTimeout(r, 800));
      assert(bobChats.length === beforeChats, 'invalid quick-chat presets dropped by server');
    }
    const drive = setInterval(() => {
      for (const c of [alice, bob]) if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ type: 'input', gas: true, left: false, right: false, brake: false, drift: false }));
    }, 100);
    let sawRacing = null, aliceMoved = false;
    const wsStart = Date.now();
    while (Date.now() - wsStart < 20000 && !aliceMoved) {
      await new Promise(r => setTimeout(r, 300));
      const st = alice.states[alice.states.length - 1];
      if (st && st.phase === 'racing') {
        sawRacing = st;
        const me = st.racers.find(r => r.id === gB.json.playerId);
        if (me && me.progress > 15) aliceMoved = true;
      }
    }
    clearInterval(drive);
    assert(alice.starting && sawRacing, 'server ran countdown then racing');
    assert(sawRacing.racers.length === 2 && sawRacing.racers.filter(r => r.isBot).length === 0, 'multiplayer field = only the 2 connected humans (never bots)');
    assert(aliceMoved, 'authoritative sim moved the human car from inputs');
    const bobSeen = bob.states.length && bob.states[bob.states.length - 1].racers.some(r => r.id === gB.json.playerId);
    assert(bobSeen, 'second client receives the first client in snapshots');
    const late = await wsJoin({ type: 'join', raceId: mB.raceId, playerId: gD.json.playerId, token: gD.json.token, name: 'Dee', color: '#b44dff', mode: 'circuit', laps: 3, slot: 2 });
    assert(late.welcome && late.welcome.phase === 'racing', 'late joiner welcomed mid-race (phase=racing)');
    late.ws.close();
    const roomsList = await call('GET', '/api/v1/rooms', undefined, tok);
    const roomsEntry = roomsList.json.rooms.find(r => r.raceId === mB.raceId);
    assert(roomsList.status === 200 && roomsEntry, 'rooms endpoint lists the live race (spectator picker source)');
    assert(typeof roomsEntry.phase === 'string' && roomsEntry.humans >= 2, `rooms entry enriched with phase/humans (phase=${roomsEntry.phase}, humans=${roomsEntry.humans})`);
    const roomsNoTok = await call('GET', '/api/v1/rooms');
    assert(roomsNoTok.status === 401, 'rooms endpoint requires a token (401)');
    alice.ws.close(); bob.ws.close();

    // --- Solo WS: one human alone -> bots fill after the wait window ---
    const solo = await wsJoin({ type: 'join', raceId: 'race_solo_ws', playerId: pid, token: tok, name: 'Solo', color: '#ff2e4d', mode: 'sprint', laps: 1 });
    const soloStart = Date.now();
    while (Date.now() - soloStart < 12000 && !solo.starting) await new Promise(r => setTimeout(r, 250));
    assert(solo.starting, 'solo WS room starts (bot fill on the realtime side too)');
    const soloState = solo.states[solo.states.length - 1];
    assert(soloState && soloState.racers.length === 6 && soloState.racers.filter(r => r.isBot).length === 5, 'solo field = 1 human + 5 bots');
    solo.ws.close();

    // --- Regression: ice/city WS joins build rooms on their own geometry (not coast fallback) ---
    for (const tid of ['ice', 'city']) {
      const jr = await wsJoin({ type: 'join', raceId: 'race_' + tid + '_ws', playerId: pid, token: tok, name: 'Geo', color: '#ff2e4d', mode: 'sprint', laps: 1, trackId: tid });
      const geoRoom = server.raceServer.rooms.get('race_' + tid + '_ws');
      assert(geoRoom && geoRoom.track.id === tid, `WS join on ${tid} builds a ${tid} room (track=${geoRoom && geoRoom.track.id})`);
      jr.ws.close();
    }

    // --- Simulated latency: inputs delayed 250 ms still drive (no false staleness) ---
    const laggy = await wsJoin({ type: 'join', raceId: 'race_lag_ws', playerId: pid, token: tok, name: 'Laggy', color: '#22d3ee', mode: 'sprint', laps: 1 });
    const lagTimer = setInterval(() => {
      setTimeout(() => { if (laggy.ws.readyState === 1) laggy.ws.send(JSON.stringify({ type: 'input', gas: true, left: false, right: false, brake: false, drift: false })); }, 250);
    }, 100);
    let lagMoved = false;
    const lagStart = Date.now();
    while (Date.now() - lagStart < 20000 && !lagMoved) {
      await new Promise(r => setTimeout(r, 300));
      const st = laggy.states[laggy.states.length - 1];
      const me = st && st.phase === 'racing' ? st.racers.find(r => r.id === pid) : null;
      if (me && me.progress > 20 && Number.isFinite(me.vx)) lagMoved = true;
    }
    clearInterval(lagTimer);
    assert(lagMoved, 'car progresses with 250 ms-delayed inputs; snapshots carry velocity for dead reckoning');
    laggy.ws.close();

    // --- Token refresh (opaque rotation): old token dies, new token works ---
    {
      const rr = await call('POST', '/api/v1/auth/refresh', undefined, tok);
      assert(rr.status === 200 && rr.json.token && rr.json.token !== tok, 'opaque token refresh rotates credentials');
      const oldProf = await call('GET', '/api/v1/players/' + pid + '/profile', undefined, tok);
      assert(oldProf.status === 401, 'pre-rotation token rejected after refresh (401)');
      const newProf = await call('GET', '/api/v1/players/' + pid + '/profile', undefined, rr.json.token);
      assert(newProf.status === 200, 'profile readable with rotated token');
    }

    // --- Admission limits: 8 humans per room, bounded rooms per instance ---
    {
      const fakeConn = { send: () => {}, close: () => {} };
      const capRoom = new RaceRoom(createTrack(), 'race_cap', { mode: 'sprint', laps: 1 });
      for (let i = 0; i < 8; i++) capRoom.addHuman(fakeConn, { playerId: 'cap_' + i, name: 'C' + i, slot: i });
      const ninth = capRoom.addHuman(fakeConn, { playerId: 'cap_9', name: 'Ninth', slot: 0 });
      assert(ninth === null && capRoom.humans().length === 8, 'room admits at most 8 humans (9th rejected)');
      const again = capRoom.addHuman(fakeConn, { playerId: 'cap_0', name: 'C0', slot: 0 });
      assert(again && again.id === 'cap_0', 'existing player can rejoin a full room (reconnect)');

      const capSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), maxRoomsPerInstance: 1, instanceId: 'cap1' });
      await new Promise(r => capSrv.listen(0, '127.0.0.1', r));
      const capBase = 'http://127.0.0.1:' + capSrv.address().port;
      const cg = await (await fetch(capBase + '/api/v1/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'cap' + Date.now() + '@example.com', password: 'password-123', displayName: 'Cap', color: '#ffffff' }),
      })).json();
      const tryJoin = raceId => new Promise(resolve => {
        const ws = new WebSocket(capBase.replace('http', 'ws') + '/race');
        let settled = false;
        const done = v => { if (!settled) { settled = true; clearTimeout(to); try { ws.close(); } catch { /* noop */ } resolve(v); } };
        const to = setTimeout(() => done('timeout'), 6000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId, playerId: cg.playerId, token: cg.token, name: 'Cap', mode: 'sprint', laps: 1 }));
        ws.onmessage = e => {
          const m = JSON.parse(e.data);
          if (m.type === 'welcome') done('welcome');
          if (m.type === 'error') done('error:' + m.error);
        };
        ws.onerror = () => done('ws-error');
      });
      assert(await tryJoin('race_cap1') === 'welcome', 'first room admitted under instance room cap');
      assert(await tryJoin('race_cap2') === 'error:server full', 'second room rejected at instance room cap (server full)');
      capSrv.close();
      await capSrv.closeStores();
    }

    // --- WS join rate limit: bursts beyond the per-IP cap get an error + close ---
    {
      const rlSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), joinLimitPerMinute: 3, instanceId: 'rl1' });
      await new Promise(r => rlSrv.listen(0, '127.0.0.1', r));
      const rlBase = 'http://127.0.0.1:' + rlSrv.address().port;
      const rg = await (await fetch(rlBase + '/api/v1/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'rl' + Date.now() + '@example.com', password: 'password-123', displayName: 'RateLimit', color: '#ffffff' }),
      })).json();
      const burst = await new Promise(resolve => {
        const ws = new WebSocket(rlBase.replace('http', 'ws') + '/race');
        const seen = { welcomes: 0, rateLimited: false };
        const to = setTimeout(() => { try { ws.close(); } catch { /* noop */ } resolve(seen); }, 6000);
        ws.onopen = () => {
          for (let i = 0; i < 5; i++) ws.send(JSON.stringify({ type: 'join', raceId: 'race_rl_' + i, playerId: rg.playerId, token: rg.token, name: 'RateLimit', mode: 'sprint', laps: 1 }));
        };
        ws.onmessage = e => {
          const m = JSON.parse(e.data);
          if (m.type === 'welcome') seen.welcomes++;
          if (m.type === 'error' && m.error === 'rate limited') { seen.rateLimited = true; clearTimeout(to); try { ws.close(); } catch { /* noop */ } resolve(seen); }
        };
        ws.onerror = () => { /* close follows; timeout resolves */ };
      });
      assert(burst.rateLimited && burst.welcomes <= 3, `join burst rate-limited after cap (welcomes=${burst.welcomes} <= 3, error received)`);
      rlSrv.close();
      await rlSrv.closeStores();
    }

    // --- WS message flood: per-connection rate limit closes the socket ---
    {
      const floodSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), maxMessagesPerSecond: 50, instanceId: 'flood1' });
      await new Promise(r => floodSrv.listen(0, '127.0.0.1', r));
      const floodBase = 'http://127.0.0.1:' + floodSrv.address().port;
      const fg = await (await fetch(floodBase + '/api/v1/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'flood' + Date.now() + '@example.com', password: 'password-123', displayName: 'Flood', color: '#ffffff' }),
      })).json();
      const closed = await new Promise(resolve => {
        const ws = new WebSocket(floodBase.replace('http', 'ws') + '/race');
        const to = setTimeout(() => { try { ws.close(); } catch { /* noop */ } resolve(false); }, 8000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId: 'race_flood', playerId: fg.playerId, token: fg.token, name: 'Flood', mode: 'sprint', laps: 1 }));
        ws.onmessage = e => {
          const m = JSON.parse(e.data);
          if (m.type === 'welcome') {
            const iv = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'input', gas: true, brake: false, left: false, right: false, drift: false })); }, 5);
            ws.onclose = () => { clearInterval(iv); clearTimeout(to); resolve(true); };
          }
        };
        ws.onerror = () => {};
      });
      assert(closed, 'message-flooding connection closed by per-connection rate limit');
      floodSrv.close();
      await floodSrv.closeStores();
    }

    // --- Adaptive snapshot shedding: _snapshotEvery divides state broadcasts ---
    {
      const shedRoom = new RaceRoom(createTrack(), 'race_shed', { mode: 'sprint', laps: 1 });
      let sent = 0;
      const fake = { send: m => { if (m.type === 'state') sent++; }, close: () => {} };
      shedRoom.addHuman(fake, { playerId: 'shed_1', name: 'Shed', mode: 'sprint', laps: 1 });
      shedRoom.phase = 'countdown'; shedRoom.countdownLeft = 3;
      let nowS = Date.now();
      shedRoom._snapshotEvery = 1;
      for (let i = 0; i < 10; i++) { nowS += 33; shedRoom.step(nowS); }
      const everyOne = sent;
      sent = 0;
      shedRoom._snapshotEvery = 2;
      for (let i = 0; i < 10; i++) { nowS += 33; shedRoom.step(nowS); }
      assert(everyOne >= 9, `snapshot broadcast every tick at rate 1 (${everyOne}/10)`);
      assert(sent >= 3 && sent <= 6, `snapshot broadcast halved at rate 2 (${sent}/10)`);
    }

    // --- Memory pruning: stale tickets/lobbies expire, fresh ones kept ---
    {
      const mb = new MemoryBackend();
      const now0 = Date.now();
      await mb.createTicket({ ticketId: 't_old', playerId: 'x', status: 'matched', createdAt: now0 - 700000 });
      await mb.createTicket({ ticketId: 't_oldq', playerId: 'x', status: 'queued', createdAt: now0 - 700000 });
      await mb.createTicket({ ticketId: 't_new', playerId: 'x', status: 'queued', createdAt: now0 });
      await mb.saveLobby({ lobbyId: 'l_old', createdAt: new Date(now0 - 7200000).toISOString() });
      await mb.saveLobby({ lobbyId: 'l_new', createdAt: new Date(now0).toISOString() });
      await mb.prune(now0);
      assert((await mb.getTicket('t_old')) === null && (await mb.getTicket('t_oldq')) === null, 'memory prune drops stale tickets (matched + queued)');
      assert((await mb.getTicket('t_new')) !== null, 'memory prune keeps fresh tickets');
      assert((await mb.getLobby('l_old')) === null && (await mb.getLobby('l_new')) !== null, 'memory prune drops stale lobbies, keeps fresh');
    }

    // --- Spectator joins: full room admits spectators with live snapshots ---
    {
      const specSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), instanceId: 'spec1' });
      await new Promise(r => specSrv.listen(0, '127.0.0.1', r));
      const specBase = 'http://127.0.0.1:' + specSrv.address().port;
      const specGuest = async name => (await fetch(specBase + '/api/v1/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'spec' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '@example.com', password: 'password-123', displayName: name, color: '#ffffff' }),
      })).json();
      const joinRaw = (g, extra = {}) => new Promise(resolve => {
        const ws = new WebSocket(specBase.replace('http', 'ws') + '/race');
        const c = { ws, welcome: null, error: null, states: 0 };
        const to = setTimeout(() => resolve(c), 6000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId: 'race_spec', playerId: g.playerId, token: g.token, name: g.profile.displayName, mode: 'sprint', laps: 1, ...extra }));
        ws.onmessage = e => {
          const m = JSON.parse(e.data);
          if (m.type === 'welcome') { c.welcome = m; clearTimeout(to); resolve(c); }
          if (m.type === 'error') { c.error = m.error; clearTimeout(to); resolve(c); }
          if (m.type === 'state') c.states++;
        };
        ws.onerror = () => { clearTimeout(to); resolve(c); };
      });
      const racers = [];
      for (let i = 0; i < 8; i++) racers.push(await joinRaw(await specGuest('Racer' + i)));
      assert(racers.every(c => c.welcome), '8 racers welcomed into spectator-test room');
      const ninth = await joinRaw(await specGuest('Ninth'));
      assert(ninth.error === 'room full', '9th racer rejected (room full)');
      const spectator = await joinRaw(await specGuest('Watcher'), { spectate: true });
      assert(spectator.welcome && spectator.welcome.spectator === true, 'spectator welcomed into full room');
      await new Promise(r => setTimeout(r, 2500));
      assert(spectator.states >= 2, `spectator receives live snapshots (${spectator.states} states)`);
      for (const c of racers) { try { c.ws.close(); } catch { /* noop */ } }
      try { spectator.ws.close(); } catch { /* noop */ }
      specSrv.close();
      await specSrv.closeStores();
    }

    // --- Guest creation cap: burst of sign-ins from one IP gets 429 ---
    // (isolated instance: the main suite server runs with a raised cap)
    {
      const capTestSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), instanceId: 'captest1' });
      await new Promise(r => capTestSrv.listen(0, '127.0.0.1', r));
      const capTestBase = 'http://127.0.0.1:' + capTestSrv.address().port;
      let saw429 = false;
      for (let i = 0; i < 15 && !saw429; i++) {
        const r = await fetch(capTestBase + '/api/v1/auth/guest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName: 'Spam' + i, color: '#ffffff' }) });
        if (r.status === 429) saw429 = true;
      }
      assert(saw429, 'guest creation capped per IP (429 after burst)');
      capTestSrv.close();
      await capTestSrv.closeStores();
    }

    // --- Elimination mode: lowest out every 20s, last-standing wins ---
    {
      const elimRoom = new RaceRoom(createTrack(), 'race_elim', { mode: 'elimination', laps: 3 });
      const sentMsgs = [];
      const fake = { send: m => { if (m.type === 'state') sentMsgs.push(m); }, close: () => {} };
      const h1 = elimRoom.addHuman(fake, { playerId: 'el_1', name: 'ElimOne' });
      elimRoom.addHuman(fake, { playerId: 'el_2', name: 'ElimTwo' });
      elimRoom.phase = 'racing';
      elimRoom.simTime = 0;
      elimRoom.setInput(h1, { gas: true, brake: false, left: false, right: false, drift: false });
      let nowE = Date.now();
      for (let i = 0; i < 700 && !elimRoom.racers.get('el_2').eliminated; i++) { nowE += 33; elimRoom.step(nowE); }
      assert(elimRoom.racers.get('el_2').eliminated === true, 'lowest racer eliminated at 20s mark');
      assert(elimRoom.racers.get('el_1').finished === true, 'last standing racer wins (finished)');
      const elimEvents = () => sentMsgs.flatMap(m => m.events || []).filter(e => e.type === 'eliminated');
      assert(elimEvents().some(e => e.id === 'el_2'), 'eliminated event broadcast in snapshot');
      assert(elimRoom.events.length === 0 || sentMsgs.some(m => (m.events || []).some(e => e.type === 'finished' && e.id === 'el_1')), 'winner finished event broadcast in snapshot');
      elimRoom.setInput(elimRoom.racers.get('el_2'), { gas: true, brake: false, left: false, right: false, drift: false });
      const elimCount0 = elimEvents().length;
      for (let i = 0; i < 30; i++) { nowE += 33; elimRoom.step(nowE); }
      assert(elimEvents().length === elimCount0, 'no further eliminations after winner decided');
    }

    // --- Private rooms: coded tickets match only each other, never bot-fill ---
    {
      const privRoom = new RaceRoom(createTrack(), 'race_priv_unit', { mode: 'circuit', laps: 1, code: 'TEST42' });
      const pfake = { send: () => {}, close: () => {} };
      privRoom.addHuman(pfake, { playerId: 'priv_1', name: 'Priv' });
      const pnow = privRoom.firstJoinAt + 6000;
      privRoom.step(pnow);
      assert(privRoom.phase === 'waiting', 'private room still waiting after 6s (no quick bot-fill countdown)');

      // Isolated instance: the main server's guest budget is exhausted by the cap test above.
      const privSrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend(), instanceId: 'priv1' });
      await new Promise(r => privSrv.listen(0, '127.0.0.1', r));
      const pbase = 'http://127.0.0.1:' + privSrv.address().port;
      const pcall = async (method, path, body, token) => {
        const res = await fetch(pbase + path, {
          method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => ({})) };
      };
      const pv1 = await mkAccount('Priv1', pcall);
      const pv2 = await mkAccount('Priv2', pcall);
      const pv3 = await mkAccount('Priv3', pcall);
      const pt1 = await pcall('POST', '/api/v1/matchmaking/tickets', { playerId: pv1.json.playerId, mode: 'circuit', code: 'test42' }, pv1.json.token);
      const pt2 = await pcall('POST', '/api/v1/matchmaking/tickets', { playerId: pv2.json.playerId, mode: 'circuit', code: 'TEST42' }, pv2.json.token);
      const pt3 = await pcall('POST', '/api/v1/matchmaking/tickets', { playerId: pv3.json.playerId, mode: 'circuit', code: 'OTHER1' }, pv3.json.token);
      assert(pt1.json.ticketId && pt2.json.ticketId && pt3.json.ticketId, 'private tickets created (code normalized)');
      let pm1 = null, pm2 = null;
      for (let i = 0; i < 40 && !(pm1 && pm2); i++) {
        await new Promise(r => setTimeout(r, 250));
        if (!pm1) { const x = await pcall('GET', '/api/v1/matchmaking/tickets/' + pt1.json.ticketId, undefined, pv1.json.token); if (x.json.status === 'matched') pm1 = x.json; }
        if (!pm2) { const x = await pcall('GET', '/api/v1/matchmaking/tickets/' + pt2.json.ticketId, undefined, pv2.json.token); if (x.json.status === 'matched') pm2 = x.json; }
      }
      assert(pm1 && pm2 && pm1.raceId === pm2.raceId, 'coded tickets matched into the same private race');
      const plobby = await pcall('GET', '/api/v1/lobbies/' + pm1.lobbyId, undefined, pv1.json.token);
      assert(plobby.json.racers.length === 2 && plobby.json.racers.every(r => !r.isBot), 'private lobby = only the 2 code holders (humans only)');
      const p3state = await pcall('GET', '/api/v1/matchmaking/tickets/' + pt3.json.ticketId, undefined, pv3.json.token);
      assert(p3state.json.status === 'queued', 'different-code ticket not matched into private race (still queued, no bot-fill)');
      await pcall('DELETE', '/api/v1/matchmaking/tickets/' + pt3.json.ticketId, undefined, pv3.json.token);
      privSrv.close();
      await privSrv.closeStores();
    }

    // --- Party queue: create/join by code, leader queues members into one race ---
    {
      const partySrv = createServer({ store: new JsonStore(null), backend: new MemoryBackend() });
      await new Promise(r => partySrv.listen(0, '127.0.0.1', r));
      const pb2 = 'http://127.0.0.1:' + partySrv.address().port;
      const pcall2 = async (method, path, body, token) => {
        const res = await fetch(pb2 + path, {
          method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => ({})) };
      };
      const pg1 = await mkAccount('Party1', pcall2);
      const pg2 = await mkAccount('Party2', pcall2);
      const pg3 = await mkAccount('Party3', pcall2);
      const created = await pcall2('POST', '/api/v1/parties', { playerId: pg1.json.playerId }, pg1.json.token);
      assert(created.status === 201 && created.json.code && created.json.leaderId === pg1.json.playerId, 'party created with code + leader');
      const joined = await pcall2('POST', '/api/v1/parties/join', { playerId: pg2.json.playerId, code: created.json.code.toLowerCase() }, pg2.json.token);
      assert(joined.status === 200 && joined.json.members.length === 2, 'second player joined party by code (case-insensitive)');
      const peek3 = await pcall2('GET', '/api/v1/parties/' + created.json.partyId, undefined, pg3.json.token);
      assert(peek3.status === 403, 'non-member cannot view party (403)');
      const badQueue = await pcall2('POST', '/api/v1/parties/' + created.json.partyId + '/queue', { playerId: pg2.json.playerId, mode: 'circuit' }, pg2.json.token);
      assert(badQueue.status === 403, 'non-leader cannot queue the party (403)');
      const queued = await pcall2('POST', '/api/v1/parties/' + created.json.partyId + '/queue', { playerId: pg1.json.playerId, mode: 'circuit', trackId: 'forest', laps: 2 }, pg1.json.token);
      assert(queued.status === 201 && queued.json.tickets[pg1.json.playerId] && queued.json.tickets[pg2.json.playerId], 'leader queue creates tickets for all members');
      let tm1 = null, tm2 = null;
      for (let i = 0; i < 40 && !(tm1 && tm2); i++) {
        await new Promise(r => setTimeout(r, 250));
        if (!tm1) { const x = await pcall2('GET', '/api/v1/matchmaking/tickets/' + queued.json.tickets[pg1.json.playerId], undefined, pg1.json.token); if (x.json.status === 'matched') tm1 = x.json; }
        if (!tm2) { const x = await pcall2('GET', '/api/v1/matchmaking/tickets/' + queued.json.tickets[pg2.json.playerId], undefined, pg2.json.token); if (x.json.status === 'matched') tm2 = x.json; }
      }
      assert(tm1 && tm2 && tm1.raceId === tm2.raceId, 'party tickets matched into the same race');
      const plobby2 = await pcall2('GET', '/api/v1/lobbies/' + tm1.lobbyId, undefined, pg1.json.token);
      assert(plobby2.json.racers.length === 2 && plobby2.json.racers.every(r => !r.isBot), 'party lobby = only the 2 party members (humans only)');
      const left = await pcall2('POST', '/api/v1/parties/' + created.json.partyId + '/leave', { playerId: pg2.json.playerId }, pg2.json.token);
      assert(left.status === 200, 'member can leave party');
      const afterLeave = await pcall2('GET', '/api/v1/parties/' + created.json.partyId, undefined, pg1.json.token);
      assert(afterLeave.json.members.length === 1, 'party view reflects leave');
      partySrv.close();
      await partySrv.closeStores();
    }

    const home = await fetch(base + '/');
    const html = await home.text();
    assert(home.status === 200 && html.includes('FRF'), 'static game served at /');

    const jsGz = await fetch(base + '/game.js', { headers: { 'Accept-Encoding': 'gzip' } });
    const jsText = await jsGz.text();
    assert(jsGz.status === 200 && jsGz.headers.get('content-encoding') === 'gzip' && jsText.includes('FRF Race'), 'static game.js served gzip when accepted');
    const etag = jsGz.headers.get('etag');
    assert(!!etag, 'static game.js carries an ETag');
    const js304 = await fetch(base + '/game.js', { headers: { 'If-None-Match': etag } });
    assert(js304.status === 304, 'static revalidation with matching ETag returns 304');
    const jsPlain = await fetch(base + '/game.js', { headers: { 'Accept-Encoding': 'identity' } });
    assert(!jsPlain.headers.get('content-encoding'), 'no gzip when client sends identity encoding');
    const manifestRes = await fetch(base + '/manifest.webmanifest');
    const manifest = await manifestRes.json().catch(() => ({}));
    assert(manifestRes.status === 200 && manifest.name === 'FRF Race' && manifest.display === 'standalone' && manifest.orientation === 'any', 'webmanifest served and valid (any orientation)');
    const swRes = await fetch(base + '/sw.js');
    const swText = await swRes.text();
    assert(swRes.status === 200 && (swRes.headers.get('content-type') || '').includes('javascript') && swText.includes('frf-shell'), 'service worker served');
    const iconRes = await fetch(base + '/icon.svg');
    assert(iconRes.status === 200 && (iconRes.headers.get('content-type') || '').includes('image/svg+xml'), 'svg icon served');

    console.log('\nALL API TESTS PASSED');
  } finally {
    server.close();
    await server.closeStores();
  }
}

main().catch(err => { console.error('\nTEST FAILED:', err.message); process.exit(1); });
