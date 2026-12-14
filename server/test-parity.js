#!/usr/bin/env node
/** Client↔server track parity test: client/trackdefs.js (ESM) must carry
 *  identical ids, control points and grip factors to server/track.js —
 *  the authoritative sim and every client race the same circuits.
 *  Run: node server/test-parity.js */
'use strict';
const { createRequire } = require('module');
const { pathToFileURL } = require('url');
const path = require('path');

async function main() {
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); console.log('  ok:', msg); };
  const client = await import(pathToFileURL(path.join(__dirname, '..', 'client', 'trackdefs.js')).href);
  const serverDefs = require('./track').TRACK_DEFS;
  assert(Array.isArray(client.TRACK_DEFS) && client.TRACK_DEFS.length === serverDefs.length,
    'same track count (' + serverDefs.length + ')');
  for (const s of serverDefs) {
    const c = client.TRACK_DEFS.find(t => t.id === s.id);
    assert(!!c, 'client defines track ' + s.id);
    assert(JSON.stringify(c.points) === JSON.stringify(s.points), 'control points identical for ' + s.id);
    assert((c.grip || 1) === (s.grip || 1), 'grip factor identical for ' + s.id);
  }
  assert(Array.isArray(client.CAR_COLORS) && client.CAR_COLORS.length >= 8, 'client car colors present');
  console.log('\nTRACK PARITY TEST PASSED');
}

main().then(() => process.exit(0)).catch(err => { console.error('\nPARITY TEST FAILED:', err.message); process.exit(1); });
