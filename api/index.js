'use strict';
/**
 * Single catch-all API function (Hobby plan allows max 12 functions per
 * deployment; the per-route files under api/v1/ exceeded that). Dispatches
 * /api/v1/* to the shared handlers in _lib/handler.js by path segments,
 * injecting dynamic params into req.query exactly as the dynamic-segment
 * route files did.
 */
const h = require('./_lib/handler');

function route(req) {
  const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '') || '/';
  const seg = pathname.split('/').filter(Boolean); // ['api','v1',...]
  const rest = seg.slice(2); // after /api/v1
  const q = req.query || (req.query = {});
  try {
    for (const [k, v] of new URL(req.url || '', 'http://localhost').searchParams) if (q[k] === undefined) q[k] = v;
  } catch (e) { /* platform query injection covers us */ }

  if (rest.length === 1) {
    if (rest[0] === 'health') return h.handleHealth;
    if (rest[0] === 'feedback') return h.handlePostFeedback;
    if (rest[0] === 'version') return h.handleVersion;
    if (rest[0] === 'status') return h.handleStatus;
    if (rest[0] === 'metrics') return h.handleMetrics;
    if (rest[0] === 'leaderboard') return h.handleLeaderboard;
    if (rest[0] === 'parties') return h.handleCreateParty;
    if (rest[0] === 'clubs') return req.method === 'POST' ? h.handleCreateClub : h.handleListClubs;
    return null;
  }
  if (rest.length === 2 && rest[0] === 'auth') {
    if (rest[1] === 'guest') return h.handleGuest;
    if (rest[1] === 'register') return h.handleRegister;
    if (rest[1] === 'login') return h.handleLogin;
    if (rest[1] === 'refresh') return h.handleRefresh;
    return null;
  }
  if (rest.length === 2 && rest[0] === 'matchmaking' && rest[1] === 'tickets') return h.handleCreateTicket;
  if (rest.length === 3 && rest[0] === 'matchmaking' && rest[1] === 'tickets') { q.ticketId = rest[2]; return h.handleTicketById; }
  if (rest.length === 2 && rest[0] === 'lobbies') { q.lobbyId = rest[1]; return h.handleGetLobby; }
  if (rest.length === 3 && rest[0] === 'races' && rest[2] === 'results') { q.raceId = rest[1]; return h.handlePostResults; }
  if (rest.length === 2 && rest[0] === 'players' && req.method === 'DELETE') { q.playerId = rest[1]; return h.handleDeletePlayer; }
  if (rest.length === 2 && rest[0] === 'players' && rest[1] === 'search') return h.handleSearchPlayers;
  if (rest.length === 3 && rest[0] === 'players' && rest[2] === 'public') { q.playerId = rest[1]; return h.handlePublicProfile; }
  if (rest.length === 3 && rest[0] === 'players' && rest[2] === 'profile') {
    q.playerId = rest[1];
    return req.method === 'PATCH' ? h.handlePatchProfile : h.handleGetProfile;
  }
  if (rest.length === 3 && rest[0] === 'players' && rest[2] === 'race-history') { q.playerId = rest[1]; return h.handleGetHistory; }
  if (rest.length === 2 && rest[0] === 'parties' && rest[1] === 'join') return h.handleJoinParty;
  if (rest.length === 2 && rest[0] === 'parties') { q.partyId = rest[1]; return h.handleGetParty; }
  if (rest.length === 3 && rest[0] === 'parties' && rest[2] === 'queue') { q.partyId = rest[1]; return h.handlePartyQueue; }
  if (rest.length === 3 && rest[0] === 'parties' && rest[2] === 'leave') { q.partyId = rest[1]; return h.handlePartyLeave; }
  if (rest.length === 2 && rest[0] === 'clubs') { q.clubId = rest[1]; return h.handleGetClub; }
  if (rest.length === 3 && rest[0] === 'clubs' && rest[2] === 'join') { q.clubId = rest[1]; return h.handleJoinClub; }
  if (rest.length === 3 && rest[0] === 'clubs' && rest[2] === 'leave') { q.clubId = rest[1]; return h.handleLeaveClub; }
  if (rest.length === 3 && rest[0] === 'clubs' && rest[2] === 'leaderboard') { q.clubId = rest[1]; return h.handleClubLeaderboard; }
  return null;
}

module.exports = (req, res) => {
  const fn = route(req);
  if (!fn) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not found' }));
  }
  return fn(req, res);
};
