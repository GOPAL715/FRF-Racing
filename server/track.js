#!/usr/bin/env node
/**
 * Server-side copy of the client track math (three.js CatmullRomCurve3,
 * closed, tension 0.5 — see game.js buildTrack()). Ported faithfully so the
 * authoritative race server and the client render the same circuit:
 *   getPoint(t)   — Hermite cubic with tension-scaled tangents (three.js source)
 *   lengths cache — 200 divisions, as in three.js Curve.getLengths()
 *   getPointAt(u) — arc-length mapping via that cache (getUtoTmapping)
 *   samples       — 600 getSpacedPoints-equivalent samples + tangents
 * Keep TRACK_POINTS in sync with game.js.
 */
'use strict';

const TRACK_DEFS = [
  { id: 'coast', name: 'Coast Circuit', points: [[0, 120], [55, 95], [95, 70], [110, 15], [85, -35], [95, -85], [45, -115], [-10, -95], [-55, -120], [-100, -80], [-85, -20], [-110, 40], [-70, 95], [-30, 115]] },
  { id: 'canyon', name: 'Canyon GP', points: [[0, 120], [45, 105], [80, 115], [95, 75], [60, 55], [85, 20], [95, -25], [55, -40], [75, -80], [40, -70], [45, -110], [-5, -95], [-40, -115], [-75, -85], [-55, -45], [-85, -15], [-60, 25], [-90, 60], [-55, 95], [-20, 110]] },
  { id: 'forest', name: 'Forest Ring', points: [[0, 125], [35, 105], [70, 118], [95, 85], [70, 60], [100, 35], [75, 5], [95, -30], [60, -55], [80, -90], [35, -105], [45, -125], [-5, -110], [-35, -125], [-70, -95], [-45, -70], [-80, -45], [-55, -10], [-85, 20], [-60, 55], [-80, 95], [-35, 115]] },
  { id: 'harbor', name: 'Harbor GP', points: [[0, 125], [70, 125], [115, 90], [115, 30], [70, 0], [115, -30], [115, -90], [60, -120], [0, -95], [-60, -120], [-115, -90], [-115, -30], [-70, 0], [-115, 30], [-115, 90], [-70, 125]] },
  { id: 'ice', name: 'Glacier GP', grip: 0.62, points: [[0, 120], [70, 100], [115, 45], [95, -25], [110, -85], [40, -115], [-30, -100], [-85, -115], [-115, -60], [-80, -5], [-115, 55], [-70, 105], [-25, 118]] },
  { id: 'city', name: 'City GP', points: [[0, 125], [80, 125], [120, 80], [120, 20], [80, -20], [120, -70], [70, -120], [0, -95], [-70, -120], [-120, -70], [-80, -20], [-120, 20], [-120, 80], [-80, 125]] },
];
const TRACK_POINTS = TRACK_DEFS[0].points;
const SAMPLES = 600;
const LENGTH_DIVISIONS = 200; // three.js Curve.arcLengthDivisions default

function cubic(p0, p1, p2, p3, tension, t) {
  const t0 = tension * (p2 - p0); // p'(0)
  const t1 = tension * (p3 - p1); // p'(1)
  const c0 = p1;
  const c1 = t0;
  const c2 = -3 * p1 + 3 * p2 - 2 * t0 - t1;
  const c3 = 2 * p1 - 2 * p2 + t0 + t1;
  return c0 + c1 * t + c2 * t * t + c3 * t * t * t;
}

/** Validate user-supplied custom-track control points (mirrors the client
 *  editor rules). Returns an error string, or null when valid. */
function validateTrackPoints(pts) {
  if (!Array.isArray(pts) || pts.length < 4) return 'at least 4 points';
  if (pts.length > 24) return 'at most 24 points';
  for (const p of pts) {
    if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite) || Math.abs(p[0]) > 170 || Math.abs(p[1]) > 170) return 'point out of bounds';
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 8) return 'points too close (min 8m)';
  }
  return null;
}

function createTrack(trackId, customPoints) {
  const useCustom = trackId === 'custom' && validateTrackPoints(customPoints) === null;
  const def = useCustom
    ? { id: 'custom', name: 'Custom Track', points: customPoints.map(p => [p[0], p[1]]) }
    : (TRACK_DEFS.find(t => t.id === trackId) || TRACK_DEFS[0]);
  const pts = def.points.map(([x, z]) => ({ x, z }));
  const L = pts.length;

  function getPoint(t) {
    const p = L * t;                       // closed: (l - 0) * t
    let intPoint = Math.floor(p);
    const weight = p - intPoint;
    if (intPoint === 0) intPoint = 0;      // closed adjustments keep indices in range below
    const i1 = ((intPoint % L) + L) % L;
    const p0 = pts[((intPoint - 1) % L + L) % L];
    const p1 = pts[i1];
    const p2 = pts[(i1 + 1) % L];
    const p3 = pts[(i1 + 2) % L];
    return {
      x: cubic(p0.x, p1.x, p2.x, p3.x, 0.5, weight),
      z: cubic(p0.z, p1.z, p2.z, p3.z, 0.5, weight),
    };
  }

  // Arc-length cache (200 divisions) — mirrors three.js getLengths()
  const cachePts = [];
  for (let i = 0; i <= LENGTH_DIVISIONS; i++) cachePts.push(getPoint(i / LENGTH_DIVISIONS));
  const lengths = [0];
  for (let i = 1; i <= LENGTH_DIVISIONS; i++) {
    const dx = cachePts[i].x - cachePts[i - 1].x, dz = cachePts[i].z - cachePts[i - 1].z;
    lengths.push(lengths[i - 1] + Math.hypot(dx, dz));
  }
  const trackLen = lengths[LENGTH_DIVISIONS];

  function uToT(u) {
    const target = clamp01(u) * trackLen;
    let i = 0;
    while (i <= LENGTH_DIVISIONS && lengths[i] <= target) i++;
    if (i === 0) return 0;
    if (i > LENGTH_DIVISIONS) return 1;
    const segLen = lengths[i] - lengths[i - 1];
    return ((i - 1) + (segLen > 0 ? (target - lengths[i - 1]) / segLen : 0)) / LENGTH_DIVISIONS;
  }
  function clamp01(v) { return Math.max(0, Math.min(1, v)); }

  function getPointAt(u) { return getPoint(uToT(u)); }

  // 600 spaced samples (getSpacedPoints equivalent; drop the duplicated last point)
  const samples = [];
  for (let i = 0; i < SAMPLES; i++) samples.push(getPointAt(i / SAMPLES));
  const tangents = samples.map((_, i) => {
    const a = samples[(i - 1 + SAMPLES) % SAMPLES], b = samples[(i + 1) % SAMPLES];
    const dx = b.x - a.x, dz = b.z - a.z, m = Math.hypot(dx, dz) || 1;
    return { x: dx / m, z: dz / m };
  });
  const curveFactor = samples.map((_, i) => {
    const t1 = tangents[i], t2 = tangents[(i + 3) % SAMPLES];
    return Math.max(0, Math.min(1, (1 - (t1.x * t2.x + t1.z * t2.z)) * 2.2));
  });

  const normalOf = tan => ({ x: -tan.z, z: tan.x });
  const yawOf = tan => Math.atan2(tan.x, tan.z);
  const wrapDelta = (d, m) => { d = ((d % m) + m) % m; return d > m / 2 ? d - m : d; };

  function posFromS(s, lateral = 0) {
    const wrapped = ((s % trackLen) + trackLen) % trackLen;
    const f = wrapped / trackLen * SAMPLES;
    const i = Math.floor(f) % SAMPLES, j = (i + 1) % SAMPLES, t = f - Math.floor(f);
    const pos = {
      x: samples[i].x + (samples[j].x - samples[i].x) * t,
      z: samples[i].z + (samples[j].z - samples[i].z) * t,
    };
    let tx = tangents[i].x + (tangents[j].x - tangents[i].x) * t;
    let tz = tangents[i].z + (tangents[j].z - tangents[i].z) * t;
    const m = Math.hypot(tx, tz) || 1; tx /= m; tz /= m;
    const tan = { x: tx, z: tz };
    const n = normalOf(tan);
    pos.x += n.x * lateral; pos.z += n.z * lateral;
    return { pos, tan, n };
  }

  function nearestIdx(x, z, hint) {
    let best = hint, bestD = Infinity;
    for (let off = -70; off <= 70; off++) {
      const i = ((hint + off) % SAMPLES + SAMPLES) % SAMPLES;
      const dx = samples[i].x - x, dz = samples[i].z - z, d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  const idxFromS = s => Math.round((((s % trackLen) + trackLen) % trackLen) / trackLen * SAMPLES) % SAMPLES;

  return {
    id: def.id, name: def.name, grip: def.grip || 1,
    trackLen, samples, tangents, curveFactor, SAMPLES,
    ROAD_HALF: 10, RUNOFF_MAX: 19, // keep in sync with game.js
    normalOf, yawOf, posFromS, nearestIdx, idxFromS, wrapDelta,
  };
}

module.exports = { createTrack, TRACK_POINTS, TRACK_DEFS, validateTrackPoints };
