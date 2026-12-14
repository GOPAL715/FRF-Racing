#!/usr/bin/env node
/**
 * FRF Race — guest token signing (HS256 JWT, dependency-free).
 *
 * Two modes, selected by configuration (see server.js):
 *  - AUTH_SECRET set  -> tokens are signed JWTs {sub, iat, exp}; expiry is
 *    enforced and validation is stateless (the same secret on every instance
 *    validates everywhere). Use this in production / multi-instance setups.
 *  - AUTH_SECRET unset -> opaque random tokens stored on the player record
 *    (zero-config local dev; validation is a store lookup by token).
 *
 * Keep api/_lib/auth.js (Vercel copy) in sync with this file.
 */
'use strict';
const crypto = require('crypto');

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => Buffer.from(s, 'base64url');

function signToken(playerId, secret, ttlSec = 3600, kid, extra) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify(kid ? { alg: 'HS256', typ: 'JWT', kid } : { alg: 'HS256', typ: 'JWT' }));
  // `extra` may carry {acc: 1} for registered accounts (multiplayer gate —
  // stateless WS validation can only see claims, not the store record).
  const payload = b64url(JSON.stringify({ sub: String(playerId), iat: now, exp: now + ttlSec, ...(extra || {}) }));
  const sig = crypto.createHmac('sha256', secret).update(header + '.' + payload).digest();
  return header + '.' + payload + '.' + b64url(sig);
}

function candidateSecrets(secrets, kid) {
  if (!secrets) return [];
  if (typeof secrets === 'string') return [secrets];
  if (Array.isArray(secrets)) return secrets.filter(Boolean);
  if (kid && secrets[kid]) return [secrets[kid]];
  return Object.values(secrets).filter(Boolean);
}

/** Returns the payload ({sub, iat, exp}) or null for an invalid token, or one
 *  expired beyond `graceSec` seconds (refresh uses a grace window so a just-
 *  expired token can still be exchanged for a fresh one). `secrets` may be a
 *  single secret, a list, or a {kid: secret} map (key rotation: tokens signed
 *  with a previous secret verify via their kid while new tokens use current). */
function verifyToken(token, secrets, graceSec = 0) {
  if (!token || typeof token !== 'string' || !secrets) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  let hdr;
  try { hdr = JSON.parse(fromB64url(header).toString('utf8')); } catch { return null; }
  if (!hdr || hdr.alg !== 'HS256') return null;
  const actual = fromB64url(sig);
  let sigOk = false;
  for (const secret of candidateSecrets(secrets, hdr.kid)) {
    const expected = crypto.createHmac('sha256', secret).update(header + '.' + payload).digest();
    if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) { sigOk = true; break; }
  }
  if (!sigOk) return null;
  let body;
  try { body = JSON.parse(fromB64url(payload).toString('utf8')); } catch { return null; }
  if (!body || typeof body.sub !== 'string' || !body.sub) return null;
  if (typeof body.exp !== 'number' || Math.floor(Date.now() / 1000) >= body.exp + graceSec) return null; // expired (beyond grace)
  return body;
}

/** Password hashing for named accounts: scrypt with a per-password salt,
 *  stored as `scrypt$<saltB64>$<hashB64>`. No external dependencies. */
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32);
  return 'scrypt$' + salt.toString('base64') + '$' + hash.toString('base64');
}
function verifyPassword(password, stored) {
  try {
    const [scheme, saltB64, hashB64] = String(stored || '').split('$');
    if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

module.exports = { signToken, verifyToken, hashPassword, verifyPassword };
