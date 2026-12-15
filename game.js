import * as THREE from 'three';
import { TRACK_DEFS, CAR_COLORS, BOT_NAMES } from './client/trackdefs.js';

/* ============================== FRF Race — web client ==============================
   Same car for everyone (color choice only), circuit/sprint/stunt/survival modes,
   boost/shield/grip pickups, checkpoints with reset penalty, barriers + run-off,
   and lobby/matchmaking/results over HTTP with a realtime-simulated race.
   The Unity + dedicated-server version mirrors this loop (see unity/ and server/).

   Performance rules for this file (kept deliberately, please preserve):
   - per-frame code allocates nothing (scalar math + reused scratch vectors);
   - DOM is cached once at boot (el.*) and HUD writes only on value change;
   - scenery/track decoration is instanced or pre-rendered (minimap base);
   - pixel ratio steps down automatically if sustained FPS sags (see quality). */

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* Cached DOM refs — looked up ONCE at boot. The frame loop must never call
   getElementById or allocate: scratch vectors/quaternions below are reused
   forever (GC churn in per-frame code is the #1 source of hitching). */
const el = {};
const DOM_IDS = ['game-container', 'loadError', 'hud', 'menu', 'results', 'pauseMenu', 'banner', 'countdown',
  'posBig', 'lapTxt', 'timeTxt', 'cpTxt', 'lapTimeRow', 'lapTimeTxt', 'elimRow', 'elimTxt', 'standingsBox', 'speedTxt', 'stuntTxt', 'stuntBox', 'fxBoost', 'fxShield', 'fxHandle', 'chatFeed', 'chatBar', 'chatBtn',
  'wrongWay', 'minimap', 'modeTxt', 'boostFx', 'resultsTitle', 'resultsSummary', 'resultSaved', 'onlineStatus',
  'findRaceBtn', 'trackSelect', 'weatherSelect', 'lapsSelect', 'regionSelect', 'nameInput', 'swatches', 'lobbyList',
  'helpBtn', 'helpPanel', 'historyBtn', 'historyBox', 'resumeBtn', 'restartBtn', 'quitBtn', 'againBtn', 'rematchBtn', 'rematchStatus',
  'driveOnBtn', 'menuBtn', 'profileBox', 'boardBtn', 'boardBox', 'statsBtn', 'statsBox', 'garageBtn', 'garageBox', 'partyBtn', 'partyBox', 'careerBtn', 'careerBox', 'installBtn', 'watchBtn', 'watchBox', 'dailyLine', 'settingsBtn', 'settingsMenu', 'qualitySelect', 'camSelect', 'muteToggle', 'settingsClose', 'loginEmail', 'loginPass', 'loginBtn', 'registerBtn', 'roomCode', 'createRoomBtn', 'joinRoomBtn', 'keyBindList', 'keyBindReset', 'arrowLayer', 'editorBtn', 'editorPanel', 'editorCount', 'editorUndoBtn', 'editorClearBtn', 'editorNameInput', 'editorSaveBtn', 'editorShareBtn', 'shareCodeOutput', 'importCodeInput', 'editorImportBtn', 'editorLib', 'editorRaceBtn', 'editorExitBtn', 'customTrackOpt', 'zoomRange', 'zoomVal', 'rotateFsBtn', 'photoBar', 'photoSaveBtn', 'photoExitBtn', 'volEngineRange', 'volMusicRange', 'volSfxRange', 'fpsCard', 'fpsTxt', 'fpsToggle', 'feedbackBtn', 'feedbackBox', 'feedbackCategory', 'feedbackRating', 'feedbackMessage', 'feedbackSubmit', 'feedbackStatus', 'clubsBtn', 'clubsBox', 'clubNameInput', 'clubTagInput', 'clubCreateBtn', 'clubJoinTagInput', 'clubJoinBtn', 'clubBoardBtn', 'clubStatus', 'clubInfo', 'clubBoard', 'specTelemetry', 'specName', 'specStats', 'cupBtn', 'cupBox', 'deleteAccountBtn', 'driverDash', 'driverWheel', 'trackPreview', 'trackPreviewName', 'hudScaleSelect', 'hitFlash', 'hudPauseBtn'];
function cacheDom() {
  for (const id of DOM_IDS) el[id] = $(id);
  el.resultsBody = document.querySelector('#resultsTable tbody');
  el.minimapCtx = el.minimap.getContext('2d');
}
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion(), _e = new THREE.Euler(), _m4 = new THREE.Matrix4(), _one = new THREE.Vector3(1, 1, 1);

/* Adaptive quality: if the frame rate sags, step the pixel ratio down
   (the single biggest mobile GPU cost) — never back up, to avoid oscillation. */
const quality = { level: 0, fpsEma: 60, lastAdjust: 0, manual: false };
/* WebGPU feature probe (Phase 28): detection only — rendering stays on the
   WebGL path today. Result surfaces as __frfDebug().perf.webgpu:
   'unknown' (pending) | 'adapter' | 'no-adapter' | 'unsupported' | 'error'. */
let webgpuProbe = 'unknown';
try {
  if (navigator.gpu && navigator.gpu.requestAdapter) {
    navigator.gpu.requestAdapter().then(a => { webgpuProbe = a ? 'adapter' : 'no-adapter'; }).catch(() => { webgpuProbe = 'error'; });
  } else {
    webgpuProbe = 'unsupported';
  }
} catch (e) { webgpuProbe = 'error'; }
/* Native shell hooks (Capacitor): present only inside the mobile app —
   guarded no-ops on web/Electron so the zero-build web path is untouched. */
function nativePlugins() { try { return (window.Capacitor && window.Capacitor.Plugins) || null; } catch (e) { return null; } }
function buzz(kind) {
  try {
    const P = nativePlugins();
    const H = P && P.Haptics;
    if (!H) return;
    if (kind === 'go') H.impact({ style: 'medium' });
    else if (kind === 'finish') H.notification({ type: 'success' });
    else H.impact({ style: 'light' });
  } catch (e) {}
}
function hideSplash() {
  try { const P = nativePlugins(); if (P && P.SplashScreen && P.SplashScreen.hide) P.SplashScreen.hide(); } catch (e) {}
}
/* Android hardware BACK: pause/resume/close instead of the default
   activity exit (which would kill a live race). No-op on web. */
function nativeBackButton() {
  try {
    const P = nativePlugins(); const App = P && P.App;
    if (!App || !App.addListener) return;
    App.addListener('backButton', () => {
      const byId = id => document.getElementById(id);
      if (state._photo) { exitPhoto(); return; }
      const settings = byId('settingsMenu'), editor = byId('editorPanel');
      if (settings && !settings.classList.contains('hidden')) { settings.classList.add('hidden'); return; }
      if (editor && !editor.classList.contains('hidden')) { editor.classList.add('hidden'); return; }
      if (!el.pauseMenu.classList.contains('hidden')) { resumeGame(); return; }
      if (state.raceState === 'countdown') return; // ignore during countdown
      if (state.raceState === 'racing') { pauseGame(); return; }
      if (!el.results.classList.contains('hidden')) { (el.menuBtn || byId('menuBtn'))?.click(); return; }
      if (App.exitApp) App.exitApp();
    });
  } catch (e) {}
}
const PIXEL_RATIOS = [Math.min(devicePixelRatio || 1, 1.5), 1.25, 1];
function applyQuality() { if (renderer) renderer.setPixelRatio(PIXEL_RATIOS[quality.level]); }
const lerp = (a, b, t) => a + (b - a) * t;
const wrapDelta = (d, m) => { d = ((d % m) + m) % m; return d > m / 2 ? d - m : d; };
const fmtTime = s => {
  if (!isFinite(s)) return 'DNF';
  const m = Math.floor(s / 60), sec = s - m * 60;
  return m + ':' + sec.toFixed(3).padStart(6, '0');
};
const ORDINAL = n => n + (['th', 'st', 'nd', 'rd'][((n % 100) > 10 && (n % 100) < 14) ? 0 : Math.min(n % 10, 4)] || 'th');

// Track layouts + car/bot palettes live in client/trackdefs.js (imported above).
const ROAD_HALF = 10;         // road half width (m) — 20 m wide road
const RUNOFF_MAX = 19;        // barrier line (visual blocks sit here)
const SAMPLES = 600;
const DRIFT_HEAT_S = 90; // Drift King heat length (mirrors race-server.js)
const PURSUIT_HEAT_S = 90; // Pursuit hunt length (mirrors race-server.js)

/* Weather variants: palette overrides over the per-track atmosphere plus a
   grip factor applied to lateral grip decay (client prediction + race-server
   stepHuman use the identical formula). */
const WEATHERS = {
  clear: { grip: 1 },
  rain: { grip: 0.7, sky: 0x93a7bd, fog: [35, 175], groundMul: 0.62, sun: 0xcfd8e3, sunI: 0.85, hemiI: 0.55 },
  dusk: { grip: 0.92, sky: 0xf79a58, fog: [70, 280], groundMul: 0.85, sun: 0xff9540, sunI: 1.5, hemiI: 0.5 },
  night: { grip: 0.95, sky: 0x0b1026, fog: [45, 230], groundMul: 0.4, sun: 0x8fb0ff, sunI: 0.35, hemiI: 0.22 },
};
function weatherGrip(w) { return (WEATHERS[w] || WEATHERS.clear).grip; }

const state = {
  mode: 'circuit', laps: 3, trackId: 'coast', playerName: 'You', playerColor: CAR_COLORS[0],
  raceState: 'menu',           // menu | countdown | racing | paused | finished
  prevState: null,
  raceTime: 0, countdownT: 0, lastCountShown: -1,
  session: null,               // {playerId, raceId, lobbyId} from API (optional)
  online: false,               // true while connected to the authoritative race server
  weather: 'clear',            // clear | rain | dusk | night (menu choice; server room overrides online)
  muted: false,
  shake: 0,                    // camera impact shake (decays in updateCamera)
};
try { const w0 = localStorage.getItem('frf_weather'); if (WEATHERS[w0]) state.weather = w0; } catch (e) {}

/* ============================== Three.js setup ============================== */
let renderer, scene, camera, curve, trackLen, segLen, samples = [], tangents = [], curveFactor = [];
let sunLight = null, hemiLight = null, groundMat = null; // per-track atmosphere refs
let trackGripFactor = 1; // per-track grip (ice < 1); set in buildTrack
let carGroups = [], racers = [], player = null;
let pickups = [], obstacles = [], rampS = [], checkpointGates = [];
let trackGroup = null, clouds = [], groundBuilt = false;
let camMode = 0;
const CAM_NAMES = ['CHASE CAM', 'FAR CAM', 'LOW CAM', 'HOOD CAM', 'TOP CAM', 'DRIVER CAM'];
let camZoom = 1; // 0.55 (close) .. 1.9 (far), wheel / - / + keys / settings slider
let deferredInstall = null; // PWA beforeinstallprompt event (set at boot)
let lastZoomBannerAt = 0;
function setCamZoom(z, quiet) {
  const nz = clamp(z, 0.55, 1.9);
  if (nz === camZoom) return;
  camZoom = nz;
  settings.zoom = camZoom; saveSettings();
  if (el.zoomRange) el.zoomRange.value = String(Math.round(camZoom * 100));
  if (el.zoomVal) el.zoomVal.textContent = Math.round(camZoom * 100) + '%';
  const now = performance.now();
  if (!quiet && now - lastZoomBannerAt > 600) { lastZoomBannerAt = now; showBanner('🔍 ZOOM ' + Math.round(camZoom * 100) + '%', 600); }
}
const clock = new THREE.Clock();
const V = (x, y, z) => new THREE.Vector3(x, y, z);

function initThree() {
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true }); // photo-mode PNG export
  renderer.setSize(innerWidth, innerHeight);
  applyQuality(); // DPR 2 on hidpi screens is a common lag source — start capped
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  el['game-container'].appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8ec9ee);
  scene.fog = new THREE.Fog(0x8ec9ee, 140, 420);

  camera = new THREE.PerspectiveCamera(innerWidth / innerHeight < 1 ? 74 : 62, innerWidth / innerHeight, 0.1, 900);
  camera.position.set(30, 18, 170);

  const sun = new THREE.DirectionalLight(0xfff2d9, 2.4);
  sun.position.set(120, 180, 60);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024); // perf: half the shadow cost, negligible visual difference at chase-cam distance
  sun.shadow.camera.left = -190; sun.shadow.camera.right = 190;
  sun.shadow.camera.top = 190; sun.shadow.camera.bottom = -190;
  sun.shadow.camera.far = 520;
  scene.add(sun);
  sunLight = sun;
  hemiLight = new THREE.HemisphereLight(0xbfe3ff, 0x4a7a3a, 0.95);
  scene.add(hemiLight);

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.fov = camera.aspect < 1 ? 74 : 62; // widen portrait phones so grid neighbours don't fill the frame
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });
}

/* ============================== Track ============================== */
function getTrackDef(id) {
  if (id === 'custom' && customTrackDef) return customTrackDef;
  return TRACK_DEFS.find(t => t.id === id);
}

/** Apply per-track palette adjusted by current weather (sky/fog/ground/sun). */
function applyAtmosphere() {
  const def = getTrackDef(state.trackId) || TRACK_DEFS[0];
  if (!def.palette || !scene) return;
  const w = WEATHERS[state.weather] || WEATHERS.clear;
  const pal = def.palette;
  const sky = w.sky !== undefined ? w.sky : pal.sky;
  scene.background.set(sky);
  if (scene.fog) {
    scene.fog.color.set(sky);
    scene.fog.near = w.fog ? Math.min(pal.fog[0], w.fog[0]) : pal.fog[0];
    scene.fog.far = w.fog ? Math.min(pal.fog[1], w.fog[1]) : pal.fog[1];
  }
  if (groundMat) { groundMat.color.set(pal.ground); if (w.groundMul) groundMat.color.multiplyScalar(w.groundMul); }
  if (sunLight) { sunLight.color.set(w.sun !== undefined ? w.sun : pal.sun); sunLight.intensity = w.sunI !== undefined ? w.sunI : pal.sunI; }
  if (hemiLight) hemiLight.intensity = w.hemiI !== undefined ? w.hemiI : pal.hemiI;
}
function buildTrack() {
  const def = getTrackDef(state.trackId) || TRACK_DEFS[0];
  trackGripFactor = def.grip || 1;
  trackGroup = new THREE.Group();
  pickups = []; obstacles = []; checkpointGates = []; rampS = []; clouds = [];
  const pts = def.points.map(p => V(p[0], 0, p[1]));
  curve = new THREE.CatmullRomCurve3(pts, true, 'catmullrom', 0.5);
  trackLen = curve.getLength();
  segLen = trackLen / SAMPLES;
  samples = curve.getSpacedPoints(SAMPLES).slice(0, SAMPLES);
  tangents = samples.map((_, i) => curve.getTangentAt(i / SAMPLES).setY(0).normalize());
  curveFactor = samples.map((_, i) => {
    const d = tangents[i].dot(tangents[(i + 3) % SAMPLES]);
    return clamp((1 - d) * 2.2, 0, 1);
  });

  // Ground (persistent across tracks)
  if (!groundBuilt) {
    groundMat = new THREE.MeshLambertMaterial({ color: 0x5da244 });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(700, 700), groundMat);
    ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true;
    scene.add(ground);
    groundBuilt = true;
  }

  applyAtmosphere();

  // Run-off apron + road ribbons
  trackGroup.add(ribbonGeometry(RUNOFF_MAX + 1.5, 0.012, new THREE.MeshLambertMaterial({ color: def.apron || 0x9a7b52 })));
  trackGroup.add(ribbonGeometry(ROAD_HALF, 0.03, new THREE.MeshLambertMaterial({ color: def.road || 0x3c414d })));

  // Centre dashes
  const dashGeo = new THREE.BoxGeometry(0.28, 0.02, 2.6);
  const dashMat = new THREE.MeshBasicMaterial({ color: 0xf5f5f5 });
  const dashes = new THREE.InstancedMesh(dashGeo, dashMat, Math.floor(SAMPLES / 6));
  let di = 0;
  for (let i = 0; i < SAMPLES; i += 6) {
    _e.set(0, yawOf(tangents[i]), 0); _q.setFromEuler(_e);
    _v1.set(samples[i].x, 0.05, samples[i].z);
    _m4.compose(_v1, _q, _one);
    dashes.setMatrixAt(di++, _m4);
  }
  trackGroup.add(dashes);

  // Edge barriers (alternating red / white) — placed at the physics wall
  // (RUNOFF_MAX) so the visible blocks are exactly where cars bounce.
  const barGeo = new THREE.BoxGeometry(0.6, 1.05, 3.4);
  const barMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const per = Math.floor(SAMPLES / 2);
  const bars = new THREE.InstancedMesh(barGeo, barMat, per * 2);
  const col = new THREE.Color();
  let bi = 0;
  for (let i = 0; i < SAMPLES; i += 2) {
    const n = normalOf(tangents[i]);
    for (const side of [1, -1]) {
      _e.set(0, yawOf(tangents[i]), 0); _q.setFromEuler(_e);
      _v1.set(samples[i].x + n.x * side * (RUNOFF_MAX + 1.2), 0.52,
              samples[i].z + n.z * side * (RUNOFF_MAX + 1.2));
      _m4.compose(_v1, _q, _one);
      bars.setMatrixAt(bi, _m4);
      bars.setColorAt(bi, col.setHex((Math.floor(i / 2) + (side > 0 ? 0 : 1)) % 2 ? 0xe01e37 : 0xffffff));
      bi++;
    }
  }
  bars.castShadow = true;
  trackGroup.add(bars);

  buildStartLine();
  buildCheckpointGates();
  buildRamps();
  buildPickups();
  buildObstacles();
  buildScenery();
  buildPickupRings();
  renderMinimapBase();
  scene.add(trackGroup);
}

function disposeGroup(grp) {
  grp.traverse(o => {
    if (o.geometry) o.geometry.dispose();
    if (o.isInstancedMesh && o.dispose) o.dispose();
    if (o.material) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) { if (m.map) m.map.dispose(); m.dispose(); }
    }
  });
}

function switchTrack(id) {
  if (!getTrackDef(id)) id = 'coast';
  if (id === state.trackId && trackGroup) return;
  state.trackId = id;
  if (trackGroup) { scene.remove(trackGroup); disposeGroup(trackGroup); trackGroup = null; }
  buildTrack();
  if (currentDefs) buildRacers(currentDefs);
}

/* ============================== Track editor ============================== */
let editorPoints = []; // [[x,z],...] control points being edited
let editorGroup = null;
let customTrackDef = null; // loaded custom track ({id:'custom', name, palette, points})
try { customTrackDef = JSON.parse(localStorage.getItem('frf_custom_loaded') || 'null'); } catch (e) { customTrackDef = null; }
function loadCustomLib() { try { const v = JSON.parse(localStorage.getItem('frf_custom_tracks') || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function saveCustomLib(lib) { try { localStorage.setItem('frf_custom_tracks', JSON.stringify(lib.slice(-12))); } catch (e) {} }
function encodeTrackCode(points) {
  const pts = points.map(p => [Math.round(p[0]), Math.round(p[1])]);
  return btoa(JSON.stringify(pts)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeTrackCode(code) {
  try {
    const b64 = String(code).trim().replace(/-/g, '+').replace(/_/g, '/');
    const pts = JSON.parse(atob(b64));
    return validateTrackPoints(pts) ? null : pts;
  } catch (e) { return null; }
}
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
function rebuildEditorPreview() {
  if (editorGroup) { scene.remove(editorGroup); disposeGroup(editorGroup); }
  editorGroup = new THREE.Group();
  const markerGeo = new THREE.CylinderGeometry(1.3, 1.3, 3, 10);
  editorPoints.forEach((p, i) => {
    const m = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: i === 0 ? 0x2ee66b : 0xff8c1a }));
    m.position.set(p[0], 1.5, p[1]);
    editorGroup.add(m);
  });
  if (editorPoints.length >= 3) {
    const pts3 = editorPoints.map(p => V(p[0], 0, p[1]));
    const curve = new THREE.CatmullRomCurve3(pts3, true, 'catmullrom', 0.5);
    const N = 300;
    const sp = curve.getSpacedPoints(N).slice(0, N);
    const pos = [], idx = [];
    for (let i = 0; i <= N; i++) {
      const k = i % N, p = sp[k], pv = sp[(k - 1 + N) % N], q = sp[(k + 1) % N];
      let tx = q.x - pv.x, tz = q.z - pv.z;
      const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const nx = -tz, nz = tx;
      pos.push(p.x - nx * ROAD_HALF, 0.05, p.z - nz * ROAD_HALF, p.x + nx * ROAD_HALF, 0.05, p.z + nz * ROAD_HALF);
      if (i < N) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx); g.computeVertexNormals();
    editorGroup.add(new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: 0x3c414d })));
  }
  scene.add(editorGroup);
}
function enterEditor() {
  state._editor = true;
  el.menu.classList.add('hidden');
  el.editorPanel.classList.remove('hidden');
  try {
    const saved = JSON.parse(localStorage.getItem('frf_editor_points') || '[]');
    editorPoints = Array.isArray(saved) ? saved : [];
  } catch (e) { editorPoints = []; }
  rebuildEditorPreview();
  renderEditorPanel();
}
function exitEditor() {
  state._editor = false;
  el.editorPanel.classList.add('hidden');
  el.menu.classList.remove('hidden');
  if (editorGroup) { scene.remove(editorGroup); disposeGroup(editorGroup); editorGroup = null; }
  try { localStorage.setItem('frf_editor_points', JSON.stringify(editorPoints)); } catch (e) {}
}
function renderEditorPanel() {
  if (!el.editorCount) return;
  el.editorCount.textContent = editorPoints.length + ' points — click the ground to add (4–24 points, min 8m apart)';
  el.editorRaceBtn.disabled = editorPoints.length < 4 || !!validateTrackPoints(editorPoints);
  const lib = loadCustomLib();
  el.editorLib.innerHTML = lib.length
    ? lib.map((t, i) => '<div class="lib-row"><span class="lib-name">🛠 ' + escapeHtml(t.name || 'Track') + ' · ' + (t.points || []).length + ' pts</span>'
      + '<button class="link-btn" data-lib="load" data-i="' + i + '">Load</button>'
      + '<button class="link-btn" data-lib="race" data-i="' + i + '">Race</button>'
      + '<button class="link-btn" data-lib="del" data-i="' + i + '">✕</button></div>').join('')
    : '<small>No saved tracks yet — build one above and hit Save.</small>';
}
function raceCustomTrack(name, points) {
  const err = validateTrackPoints(points);
  if (err) { showBanner('⚠ ' + err, 1800); return; }
  customTrackDef = { id: 'custom', name: name || 'My Track', palette: { ...TRACK_DEFS[0].palette }, points: points.map(p => [p[0], p[1]]) };
  try { localStorage.setItem('frf_custom_loaded', JSON.stringify(customTrackDef)); } catch (e) {}
  if (el.customTrackOpt) { el.customTrackOpt.hidden = false; el.customTrackOpt.textContent = '🛠 ' + customTrackDef.name; }
  exitEditor();
  el.trackSelect.value = 'custom';
  switchTrack('custom');
  currentDefs = defaultDefs(); renderLobby(currentDefs);
  startRace();
}

function ribbonGeometry(halfWidth, y, mat) {
  const pos = [], idx = [];
  for (let i = 0; i <= SAMPLES; i++) {
    const k = i % SAMPLES, n = normalOf(tangents[k]), p = samples[k];
    pos.push(p.x - n.x * halfWidth, y, p.z - n.z * halfWidth, p.x + n.x * halfWidth, y, p.z + n.z * halfWidth);
    if (i < SAMPLES) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx); g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, mat);
  mesh.receiveShadow = true;
  return mesh;
}

function buildStartLine() {
  // Checker texture via canvas
  const c = document.createElement('canvas'); c.width = 256; c.height = 48;
  const g = c.getContext('2d');
  for (let y = 0; y < 4; y++) for (let x = 0; x < 16; x++) { g.fillStyle = (x + y) % 2 ? '#111' : '#fff'; g.fillRect(x * 16, y * 12, 16, 12); }
  const tex = new THREE.CanvasTexture(c);
  const line = new THREE.Mesh(new THREE.BoxGeometry(ROAD_HALF * 2, 0.04, 3.2),
    new THREE.MeshBasicMaterial({ map: tex }));
  const p = samples[0];
  line.position.set(p.x, 0.05, p.z); line.rotation.y = yawOf(tangents[0]);
  trackGroup.add(line);
  // Start gantry
  const gantry = new THREE.Group();
  const poleMat = new THREE.MeshLambertMaterial({ color: 0x24406e });
  for (const s of [1, -1]) {
    const n = normalOf(tangents[0]);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 6.5, 10), poleMat);
    pole.position.set(p.x + n.x * s * (ROAD_HALF + 1), 3.25, p.z + n.z * s * (ROAD_HALF + 1));
    pole.castShadow = true; gantry.add(pole);
  }
  const beam = new THREE.Mesh(new THREE.BoxGeometry(ROAD_HALF * 2 + 3, 1.2, 0.5),
    new THREE.MeshLambertMaterial({ color: 0xff8c1a }));
  beam.position.set(p.x, 6.1, p.z); beam.rotation.y = yawOf(tangents[0]) + Math.PI / 2;
  beam.castShadow = true; gantry.add(beam);
  trackGroup.add(gantry);
}

function buildCheckpointGates() {
  const poleMat = new THREE.MeshLambertMaterial({ color: 0x8899bb });
  for (let k = 1; k < 8; k++) {
    const idx = Math.floor(SAMPLES * k / 8), p = samples[idx], n = normalOf(tangents[idx]);
    const mat = new THREE.MeshLambertMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.28, emissive: 0x0a4a55 });
    const grp = new THREE.Group();
    for (const s of [1, -1]) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 4.2, 8), poleMat);
      pole.position.set(p.x + n.x * s * (ROAD_HALF + 0.3), 2.1, p.z + n.z * s * (ROAD_HALF + 0.3));
      grp.add(pole);
    }
    const bar = new THREE.Mesh(new THREE.BoxGeometry(ROAD_HALF * 2 + 1, 0.45, 0.3), mat);
    bar.position.set(p.x, 4.1, p.z); bar.rotation.y = yawOf(tangents[idx]) + Math.PI / 2;
    grp.add(bar);
    trackGroup.add(grp);
    checkpointGates.push({ k, mat });
  }
}

function buildRamps() {
  rampS = [trackLen * 0.46, trackLen * 0.71];
  // Stripe texture
  const c = document.createElement('canvas'); c.width = 128; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#e8821e'; g.fillRect(0, 0, 128, 128); g.fillStyle = '#22252e';
  for (let i = -2; i < 6; i++) { g.beginPath(); g.moveTo(i * 36, 128); g.lineTo(i * 36 + 18, 128); g.lineTo(i * 36 + 66, 0); g.lineTo(i * 36 + 48, 0); g.fill(); }
  const tex = new THREE.CanvasTexture(c);
  for (const s of rampS) {
    const { pos, tan } = posFromS(s, 0);
    const ramp = new THREE.Mesh(new THREE.BoxGeometry(6.5, 0.5, 9),
      new THREE.MeshLambertMaterial({ map: tex }));
    ramp.position.set(pos.x, 0.9, pos.z);
    ramp.rotation.order = 'YXZ';
    ramp.rotation.y = yawOf(tan); ramp.rotation.x = -0.24;
    ramp.castShadow = true; ramp.receiveShadow = true;
    trackGroup.add(ramp);
  }
}

const PICKUP_DEFS = [
  { frac: 0.16, type: 'boost', color: 0xffd23f, label: '⚡ BOOST!' },
  { frac: 0.31, type: 'shield', color: 0x57c8ff, label: '🛡 SHIELD!' },
  { frac: 0.39, type: 'handling', color: 0x7dff9a, label: '🎯 GRIP BOOST!' },
  { frac: 0.56, type: 'boost', color: 0xffd23f, label: '⚡ BOOST!' },
  { frac: 0.64, type: 'shield', color: 0x57c8ff, label: '🛡 SHIELD!' },
  { frac: 0.83, type: 'handling', color: 0x7dff9a, label: '🎯 GRIP BOOST!' },
  { frac: 0.93, type: 'boost', color: 0xffd23f, label: '⚡ BOOST!' },
];
function buildPickups() {
  for (const def of PICKUP_DEFS) {
    const lane = (pickups.length % 2 ? 3.2 : -3.2);
    const { pos } = posFromS(trackLen * def.frac, lane);
    const grp = new THREE.Group();
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(2.1, 2.1, 0.14, 24),
      new THREE.MeshBasicMaterial({ color: def.color, transparent: true, opacity: 0.75 }));
    pad.position.y = 0.09; grp.add(pad);
    const icon = new THREE.Mesh(new THREE.OctahedronGeometry(0.85),
      new THREE.MeshBasicMaterial({ color: def.color }));
    icon.position.y = 1.7; grp.add(icon);
    grp.position.set(pos.x, 0, pos.z);
    trackGroup.add(grp);
    pickups.push({ ...def, group: grp, icon, pos: V(pos.x, 0, pos.z), active: true, respawnAt: 0 });
  }
}

/* Pooled pickup-collect bursts: expanding fading rings (4 reused meshes,
   zero allocation on collect). Created once, scene-lifetime. */
const pickupRings = [];
function buildPickupRings() {
  if (pickupRings.length) return;
  const geo = new THREE.RingGeometry(0.9, 1.25, 28);
  for (let i = 0; i < 4; i++) {
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2; mesh.visible = false;
    scene.add(mesh);
    pickupRings.push({ mesh, mat, t: 1 });
  }
}
function spawnPickupRing(x, z, color) {
  const ring = pickupRings.find(r => r.t >= 1) || pickupRings[0];
  if (!ring) return;
  ring.t = 0; ring.mat.color.setHex(color); ring.mat.opacity = 0.9;
  ring.mesh.position.set(x, 0.15, z); ring.mesh.scale.set(1, 1, 1); ring.mesh.visible = true;
}

/* Finish-line confetti: one pooled THREE.Points burst, reused every finish
   (no per-finish allocations beyond the initial buffers). */
let confetti = null;
function ensureConfetti() {
  if (confetti) return confetti;
  const N = 140;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), vel = new Float32Array(N * 3);
  const c = new THREE.Color();
  const palette = [0xff8c1a, 0xffd23f, 0x2e7bff, 0xff2e4d, 0x2ee66b, 0xff6ec7];
  for (let i = 0; i < N; i++) { const cc = c.setHex(palette[i % palette.length]); col[i * 3] = cc.r; col[i * 3 + 1] = cc.g; col[i * 3 + 2] = cc.b; }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mat = new THREE.PointsMaterial({ size: 0.5, vertexColors: true, transparent: true, opacity: 0, depthWrite: false });
  const points = new THREE.Points(geo, mat);
  points.visible = false; points.frustumCulled = false;
  scene.add(points);
  confetti = { points, pos, vel, life: 0, active: false };
  return confetti;
}
function spawnConfetti(x, y, z) {
  const cf = ensureConfetti();
  const N = cf.pos.length / 3;
  for (let i = 0; i < N; i++) {
    cf.pos[i * 3] = x; cf.pos[i * 3 + 1] = y; cf.pos[i * 3 + 2] = z;
    const a = Math.random() * Math.PI * 2, sp = 3 + Math.random() * 7;
    cf.vel[i * 3] = Math.cos(a) * sp; cf.vel[i * 3 + 1] = 4 + Math.random() * 7; cf.vel[i * 3 + 2] = Math.sin(a) * sp;
  }
  cf.points.geometry.attributes.position.needsUpdate = true;
  cf.life = 0; cf.active = true; cf.points.visible = true; cf.points.material.opacity = 1;
}
function updateConfetti(dt) {
  if (!confetti || !confetti.active) return;
  confetti.life += dt;
  const { pos, vel } = confetti;
  const N = pos.length / 3;
  for (let i = 0; i < N; i++) {
    vel[i * 3 + 1] -= 9.8 * dt;
    pos[i * 3] += vel[i * 3] * dt; pos[i * 3 + 1] += vel[i * 3 + 1] * dt; pos[i * 3 + 2] += vel[i * 3 + 2] * dt;
    if (pos[i * 3 + 1] < 0.05) { pos[i * 3 + 1] = 0.05; vel[i * 3 + 1] *= -0.35; vel[i * 3] *= 0.7; vel[i * 3 + 2] *= 0.7; }
  }
  confetti.points.geometry.attributes.position.needsUpdate = true;
  confetti.points.material.opacity = Math.max(0, 1 - confetti.life / 1.8);
  if (confetti.life > 1.8) { confetti.active = false; confetti.points.visible = false; }
}

/* Impact sparks/dust: ring-buffer pooled Points (no per-hit allocations).
   Additive blending, so fade = scale color toward black. Dead sparks park
   far below the world. */
const SPARK_N = 600;
let sparks = null;
function ensureSparks() {
  if (sparks) return sparks;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(SPARK_N * 3), col = new Float32Array(SPARK_N * 3);
  for (let i = 0; i < SPARK_N; i++) pos[i * 3 + 1] = -999;
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mat = new THREE.PointsMaterial({ size: 0.22, vertexColors: true, transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  scene.add(points);
  sparks = { points, pos, col, vel: new Float32Array(SPARK_N * 3), base: new Float32Array(SPARK_N * 3), life: new Float32Array(SPARK_N), max: new Float32Array(SPARK_N), cursor: 0 };
  return sparks;
}
const _sparkColor = new THREE.Color();
function burstSparks(x, y, z, hex, count, spread = 5, up = 4, life = 0.55) {
  const s = ensureSparks();
  _sparkColor.setHex(hex);
  for (let n = 0; n < count; n++) {
    const i = s.cursor; s.cursor = (s.cursor + 1) % SPARK_N;
    s.pos[i * 3] = x; s.pos[i * 3 + 1] = y; s.pos[i * 3 + 2] = z;
    const a = Math.random() * Math.PI * 2, sp = spread * (0.4 + Math.random() * 0.6);
    s.vel[i * 3] = Math.cos(a) * sp; s.vel[i * 3 + 1] = up * (0.3 + Math.random()); s.vel[i * 3 + 2] = Math.sin(a) * sp;
    const b = 0.6 + Math.random() * 0.4;
    s.base[i * 3] = _sparkColor.r * b; s.base[i * 3 + 1] = _sparkColor.g * b; s.base[i * 3 + 2] = _sparkColor.b * b;
    s.life[i] = s.max[i] = life * (0.6 + Math.random() * 0.7);
  }
}
function updateSparks(dt) {
  if (!sparks) return;
  const s = sparks;
  for (let i = 0; i < SPARK_N; i++) {
    if (s.life[i] <= 0) continue;
    s.life[i] -= dt;
    if (s.life[i] <= 0) { s.pos[i * 3 + 1] = -999; s.col[i * 3] = s.col[i * 3 + 1] = s.col[i * 3 + 2] = 0; continue; }
    s.vel[i * 3 + 1] -= 12 * dt;
    s.pos[i * 3] += s.vel[i * 3] * dt; s.pos[i * 3 + 1] += s.vel[i * 3 + 1] * dt; s.pos[i * 3 + 2] += s.vel[i * 3 + 2] * dt;
    if (s.pos[i * 3 + 1] < 0.06) { s.pos[i * 3 + 1] = 0.06; s.vel[i * 3 + 1] *= -0.45; s.vel[i * 3] *= 0.65; s.vel[i * 3 + 2] *= 0.65; }
    const f = s.life[i] / s.max[i];
    s.col[i * 3] = s.base[i * 3] * f; s.col[i * 3 + 1] = s.base[i * 3 + 1] * f; s.col[i * 3 + 2] = s.base[i * 3 + 2] * f;
  }
  s.points.geometry.attributes.position.needsUpdate = true;
  s.points.geometry.attributes.color.needsUpdate = true;
}

/* Rain: pooled points in a box that follows the camera (XZ); streaks fall
   and wrap. Only visible in rain weather. */
let rainPts = null;
function ensureRain() {
  if (rainPts) return rainPts;
  const N = 900;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 70;
    pos[i * 3 + 1] = Math.random() * 40;
    pos[i * 3 + 2] = (Math.random() - 0.5) * 70;
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ color: 0xaac4e0, size: 0.16, transparent: true, opacity: 0.65, depthWrite: false });
  rainPts = new THREE.Points(geo, mat);
  rainPts.frustumCulled = false;
  rainPts.visible = false;
  scene.add(rainPts);
  return rainPts;
}
function updateRain(dt) {
  const rp = ensureRain();
  rp.visible = state.weather === 'rain';
  if (!rp.visible) return;
  rp.position.set(camera.position.x, 0, camera.position.z);
  const pos = rp.geometry.attributes.position.array;
  for (let i = 0; i < pos.length; i += 3) {
    pos[i + 1] -= 30 * dt;
    pos[i] += 4 * dt;
    if (pos[i + 1] < 0) pos[i + 1] += 40;
    if (pos[i] > 35) pos[i] -= 70;
  }
  rp.geometry.attributes.position.needsUpdate = true;
}
/** Night visuals: headlight cones on every car + the player's spotlight. */
function updateWeatherVisuals() {
  const night = state.weather === 'night';
  for (const r of racers) {
    const c = r.mesh.userData.headlightCone;
    if (c) c.visible = night;
    if (r.headlight) r.headlight.intensity = night ? 300 : 0;
  }
  for (const ent of remoteCars.values()) {
    const c = ent.grp.userData.headlightCone;
    if (c) c.visible = night;
  }
}

function buildObstacles() {
  const coneGeo = new THREE.ConeGeometry(0.75, 1.7, 12);
  const coneMat = new THREE.MeshLambertMaterial({ color: 0xff6a00 });
  const defs = [[0.20, -3.4], [0.34, 3.8], [0.52, -4.2], [0.66, 0], [0.79, 3.2], [0.90, -2.6]];
  const grp = new THREE.Group();
  for (const [frac, lane] of defs) {
    const { pos } = posFromS(trackLen * frac, lane);
    const cone = new THREE.Mesh(coneGeo, coneMat);
    cone.position.set(pos.x, 0.85, pos.z); cone.castShadow = true;
    grp.add(cone);
    obstacles.push({ mesh: cone, pos: V(pos.x, 0, pos.z), radius: 1.15, hitCooldown: 0 });
  }
  grp.visible = false; grp.name = 'obstacleGroup';
  trackGroup.add(grp);
}

function buildScenery() {
  // Trees (kept off the track)
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x6b4a2b });
  const leafMat = new THREE.MeshLambertMaterial({ color: 0x2e7d32 });
  const trunkGeo = new THREE.CylinderGeometry(0.3, 0.45, 2.4, 7);
  const leafGeo = new THREE.ConeGeometry(2.2, 5.5, 8);
  let placed = 0, tries = 0;
  const treeXf = [];
  while (placed < 90 && tries < 600) {
    tries++;
    const x = (Math.random() - 0.5) * 420, z = (Math.random() - 0.5) * 420;
    let ok = true;
    for (let i = 0; i < SAMPLES; i += 12) {
      const dx = samples[i].x - x, dz = samples[i].z - z;
      if (dx * dx + dz * dz < 22 * 22) { ok = false; break; }
    }
    if (!ok) continue;
    treeXf.push({ x, z, s: 0.8 + Math.random() * 0.7, rot: Math.random() * Math.PI * 2 });
    placed++;
  }
  // Instanced trees: 90 trees in 2 draw calls instead of ~180 (perf)
  {
    const t4 = new THREE.Matrix4(), tq = new THREE.Quaternion(), te = new THREE.Euler();
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, treeXf.length);
    const leaves = new THREE.InstancedMesh(leafGeo, leafMat, treeXf.length);
    treeXf.forEach((tr, i) => {
      te.set(0, tr.rot, 0); tq.setFromEuler(te);
      t4.compose(V(tr.x, 1.2 * tr.s, tr.z), tq, V(tr.s, tr.s, tr.s)); trunks.setMatrixAt(i, t4);
      t4.compose(V(tr.x, 4.6 * tr.s, tr.z), tq, V(tr.s, tr.s, tr.s)); leaves.setMatrixAt(i, t4);
    });
    leaves.castShadow = true;
    trackGroup.add(trunks, leaves);
  }
  // City GP skyline: instanced towers kept off the road (1 draw call)
  if (state.trackId === 'city') {
    const bGeo = new THREE.BoxGeometry(1, 1, 1);
    const bMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const spots = [];
    let btries = 0;
    while (spots.length < 70 && btries < 500) {
      btries++;
      const x = (Math.random() - 0.5) * 380, z = (Math.random() - 0.5) * 380;
      let ok = true;
      for (let i = 0; i < SAMPLES; i += 10) {
        const dx = samples[i].x - x, dz = samples[i].z - z;
        if (dx * dx + dz * dz < 27 * 27) { ok = false; break; }
      }
      if (ok) spots.push({ x, z, w: 6 + Math.random() * 7, d: 6 + Math.random() * 7, h: 9 + Math.random() * 20, rot: (Math.random() < 0.5 ? 0 : Math.PI / 2) });
    }
    const towers = new THREE.InstancedMesh(bGeo, bMat, spots.length);
    const tcol = new THREE.Color();
    const towerColors = [0x5b6577, 0x4a5468, 0x6b7280, 0x3f4a63, 0x71665a, 0x54607a];
    const tm4 = new THREE.Matrix4(), tq2 = new THREE.Quaternion(), te2 = new THREE.Euler();
    spots.forEach((b, i) => {
      te2.set(0, b.rot, 0); tq2.setFromEuler(te2);
      tm4.compose(V(b.x, b.h / 2, b.z), tq2, V(b.w, b.h, b.d));
      towers.setMatrixAt(i, tm4);
      towers.setColorAt(i, tcol.setHex(towerColors[i % towerColors.length]));
    });
    towers.castShadow = true;
    trackGroup.add(towers);
  }
  // Grandstand near start
  const stand = new THREE.Group();
  const base = new THREE.Mesh(new THREE.BoxGeometry(26, 3, 8), new THREE.MeshLambertMaterial({ color: 0x8b95a8 }));
  base.position.y = 1.5; stand.add(base);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(28, 0.4, 10), new THREE.MeshLambertMaterial({ color: 0xd7263d }));
  roof.position.y = 6.4; roof.rotation.x = 0.12; stand.add(roof);
  const postMat = new THREE.MeshLambertMaterial({ color: 0x5a6474 });
  for (const px of [-12, 12]) for (const pz of [-3.5, 3.5]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 6.2, 8), postMat);
    post.position.set(px, 3.4, pz); stand.add(post);
  }
  const p0 = samples[0], n0 = normalOf(tangents[0]);
  stand.position.set(p0.x + n0.x * -26, 0, p0.z + n0.z * -26);
  stand.rotation.y = yawOf(tangents[0]) + Math.PI / 2;
  stand.traverse(o => { o.castShadow = true; });
  trackGroup.add(stand);
  // Clouds (unlit so they stay white against the sky) — 3 shared geometries,
  // varied by scale, instead of 56 unique SphereGeometries.
  const cloudMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 });
  const cloudGeos = [new THREE.SphereGeometry(6, 10, 8), new THREE.SphereGeometry(8, 10, 8), new THREE.SphereGeometry(5, 10, 8)];
  for (let i = 0; i < 14; i++) {
    const cl = new THREE.Group();
    for (let j = 0; j < 4; j++) {
      const b = new THREE.Mesh(cloudGeos[(i + j) % 3], cloudMat);
      const bs = 0.7 + Math.random() * 0.7;
      b.position.set(j * 6 - 9, Math.random() * 2, Math.random() * 4);
      b.scale.set(bs, bs * 0.55, bs);
      cl.add(b);
    }
    cl.position.set((Math.random() - 0.5) * 520, 55 + Math.random() * 35, (Math.random() - 0.5) * 520);
    trackGroup.add(cl);
    clouds.push(cl);
  }
}

/* ============================== Track math helpers ============================== */
function normalOf(tan) { return V(-tan.z, 0, tan.x); } // left-hand normal in XZ
function yawOf(tan) { return Math.atan2(tan.x, tan.z); }
function posFromS(s, lateral = 0) {
  // Interpolate the same spaced samples used for progress tracking.
  // (curve.getPointAt uses a coarse 200-division arc-length cache that can
  // disagree with the samples by ~20 m in corners — that offset resets.)
  const wrapped = ((s % trackLen) + trackLen) % trackLen;
  const f = wrapped / trackLen * SAMPLES;
  const i = Math.floor(f) % SAMPLES, j = (i + 1) % SAMPLES, t = f - Math.floor(f);
  const pos = samples[i].clone().lerp(samples[j], t);
  const tan = tangents[i].clone().lerp(tangents[j], t).setY(0).normalize();
  const n = normalOf(tan);
  pos.x += n.x * lateral; pos.z += n.z * lateral; pos.y = 0;
  return { pos, tan, n };
}
/** Allocation-free twin of posFromS for per-frame callers: writes into the
 *  caller's vectors (posOut/tanOut) and returns posOut. Identical math. */
function posFromSInto(s, lateral, posOut, tanOut) {
  const wrapped = ((s % trackLen) + trackLen) % trackLen;
  const f = wrapped / trackLen * SAMPLES;
  const i = Math.floor(f) % SAMPLES, j = (i + 1) % SAMPLES, t = f - Math.floor(f);
  const a = samples[i], b = samples[j], ta = tangents[i], tb = tangents[j];
  posOut.set(a.x + (b.x - a.x) * t, 0, a.z + (b.z - a.z) * t);
  let tx = ta.x + (tb.x - ta.x) * t, tz = ta.z + (tb.z - ta.z) * t;
  const inv = 1 / (Math.hypot(tx, tz) || 1); tx *= inv; tz *= inv;
  tanOut.set(tx, 0, tz);
  posOut.x += -tz * lateral; posOut.z += tx * lateral; // left normal (-tan.z, tan.x)
  return posOut;
}
function nearestSampleIdx(pos, hintIdx) {
  let best = hintIdx, bestD = Infinity;
  for (let off = -70; off <= 70; off++) {
    const i = ((hintIdx + off) % SAMPLES + SAMPLES) % SAMPLES;
    const dx = samples[i].x - pos.x, dz = samples[i].z - pos.z, d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}
function idxFromS(s) {
  const wrapped = ((s % trackLen) + trackLen) % trackLen;
  return Math.round(wrapped / trackLen * SAMPLES) % SAMPLES;
}

/* ============================== Cars ============================== */
const GEO = {};
function initGeos() {
  GEO.body = new THREE.BoxGeometry(1.95, 0.55, 4.3);
  GEO.nose = new THREE.BoxGeometry(1.85, 0.36, 1.1);
  GEO.cabin = new THREE.BoxGeometry(1.6, 0.52, 2.0);
  GEO.wing = new THREE.BoxGeometry(2.05, 0.1, 0.55);
  GEO.wingPost = new THREE.BoxGeometry(0.12, 0.45, 0.3);
  GEO.wheel = new THREE.CylinderGeometry(0.4, 0.4, 0.32, 14);
  GEO.light = new THREE.BoxGeometry(0.42, 0.16, 0.08);
  GEO.tail = new THREE.BoxGeometry(1.7, 0.16, 0.08);
  GEO.decalStripe = new THREE.BoxGeometry(0.5, 0.03, 4.32);
  GEO.decalTwin = new THREE.BoxGeometry(0.28, 0.03, 4.32);
  GEO.decalSide = new THREE.BoxGeometry(0.03, 0.34, 4.32);
  GEO.decalWing = new THREE.BoxGeometry(2.2, 0.08, 0.6);
  GEO.headCone = new THREE.ConeGeometry(1.7, 9, 12, 1, true);
}
const glassMat = new THREE.MeshLambertMaterial({ color: 0x14202e });
const tireMat = new THREE.MeshLambertMaterial({ color: 0x15161a });
const trimMat = new THREE.MeshLambertMaterial({ color: 0x22242c });
const headMat = new THREE.MeshBasicMaterial({ color: 0xfff6c9 });
const tailMat = new THREE.MeshBasicMaterial({ color: 0xff2233 });
const headConeMat = new THREE.MeshBasicMaterial({ color: 0xfff2b0, transparent: true, opacity: 0.14, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });

function makeNameSprite(name, colorHex) {
  const c = document.createElement('canvas'); c.width = 320; c.height = 80;
  const g = c.getContext('2d');
  g.font = 'bold 40px Arial'; g.textAlign = 'center';
  g.fillStyle = 'rgba(0,0,0,0.35)';
  const w = g.measureText(name).width + 30;
  g.beginPath(); g.roundRect(160 - w / 2, 12, w, 56, 14); g.fill();
  g.fillStyle = '#' + colorHex.toString(16).padStart(6, '0');
  g.fillText(name, 160, 56);
  const tex = new THREE.CanvasTexture(c);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sp.scale.set(4.6, 1.15, 1); sp.position.y = 2.5;
  return sp;
}

function makeCarMesh(def) {
  const grp = new THREE.Group();
  const muscle = def.car === 'muscle'; // second body: wider/taller, cab rearward, bigger wing (same physics)
  const paint = new THREE.MeshLambertMaterial({ color: def.color });
  const body = new THREE.Mesh(GEO.body, paint); body.position.y = muscle ? 0.58 : 0.52;
  if (muscle) body.scale.set(1.08, 1.18, 1.05);
  body.castShadow = true; grp.add(body);
  const nose = new THREE.Mesh(GEO.nose, paint); nose.position.set(0, muscle ? 0.4 : 0.44, muscle ? 2.48 : 2.35);
  if (muscle) nose.scale.set(1.06, 0.82, 1.18);
  nose.castShadow = true; grp.add(nose);
  const cabin = new THREE.Mesh(GEO.cabin, glassMat); cabin.position.set(0, muscle ? 1.05 : 0.98, muscle ? -0.55 : -0.25);
  if (muscle) cabin.scale.set(1.05, 1.12, 0.85);
  cabin.castShadow = true; grp.add(cabin);
  const wing = new THREE.Mesh(GEO.wing, trimMat); wing.position.set(0, muscle ? 1.3 : 1.12, -2.05);
  if (muscle) wing.scale.set(1.14, 1, 1.3);
  grp.add(wing);
  for (const sx of [-0.6, 0.6]) {
    const post = new THREE.Mesh(GEO.wingPost, trimMat); post.position.set(sx, 0.88, -2.05); grp.add(post);
  }
  for (const sx of [-0.78, 0.78]) {
    const hl = new THREE.Mesh(GEO.light, headMat); hl.position.set(sx * 0.85, 0.5, 2.9); grp.add(hl);
  }
  const tail = new THREE.Mesh(GEO.tail, tailMat); tail.position.set(0, 0.62, -2.16); grp.add(tail);
  // Garage livery (cosmetic only): accent-colored decal shapes on the body.
  if (def.decal && def.decal !== 'none') {
    const accMat = new THREE.MeshLambertMaterial({ color: def.accent || '#ffd23f' });
    const addDecal = (geo, x, y, z) => { const m = new THREE.Mesh(geo, accMat); m.position.set(x, y, z); grp.add(m); };
    const dy = muscle ? 0.94 : 0.81; // decal rides on top of the taller muscle body
    if (def.decal === 'stripe') addDecal(GEO.decalStripe, 0, dy, 0);
    else if (def.decal === 'twin') { addDecal(GEO.decalTwin, -0.32, dy, 0); addDecal(GEO.decalTwin, 0.32, dy, 0); }
    else if (def.decal === 'side') { addDecal(GEO.decalSide, muscle ? -1.08 : -0.99, 0.52, 0); addDecal(GEO.decalSide, muscle ? 1.08 : 0.99, 0.52, 0); }
    else if (def.decal === 'spoiler') addDecal(GEO.decalWing, 0, muscle ? 1.56 : 1.38, -2.05);
  }
  // Night headlight beam cone (shown at night; apex at the headlights).
  const cone = new THREE.Mesh(GEO.headCone, headConeMat);
  cone.rotation.x = -Math.PI / 2; cone.position.set(0, 0.55, 7.4); cone.visible = false;
  grp.add(cone); grp.userData.headlightCone = cone;

  const wheelPivots = [];
  for (const [sx, sz, front] of [[-1, 1.45, true], [1, 1.45, true], [-1, -1.45, false], [1, -1.45, false]]) {
    const pivot = new THREE.Group();
    pivot.position.set(sx * 1.0, 0.4, sz);
    const w = new THREE.Mesh(GEO.wheel, tireMat);
    w.rotation.z = Math.PI / 2; w.castShadow = true;
    pivot.add(w); grp.add(pivot);
    wheelPivots.push({ pivot, wheel: w, front });
  }
  const sprite = makeNameSprite(def.name, def.color);
  grp.add(sprite);
  grp.traverse(o => { if (o.isMesh) o.castShadow = true; });
  return { grp, wheelPivots, paintMat: paint };
}

/* Garage cosmetics (level-gated, purely visual). DECAL ids must match the
   server PATCH whitelist; accent is a #rrggbb color. */
const DECAL_DEFS = [
  { id: 'none', name: 'Clean', level: 1 },
  { id: 'stripe', name: 'Stripe', level: 1 },
  { id: 'twin', name: 'Twin Stripes', level: 2 },
  { id: 'side', name: 'Side Panels', level: 3 },
  { id: 'spoiler', name: 'GT Spoiler', level: 5 },
];
const ACCENT_DEFS = [
  { color: '#ffd23f', level: 1 }, { color: '#ff2e4d', level: 1 },
  { color: '#2ee66b', level: 2 }, { color: '#22d3ee', level: 3 },
  { color: '#b44dff', level: 5 }, { color: '#f5f5f5', level: 8 },
];
/* Car bodies: 'sport' (default) and 'muscle' — cosmetic geometry variants;
   ids must match the server PATCH whitelist. Same physics for both. */
const CAR_BODIES = [
  { id: 'sport', name: 'Sport', level: 1 },
  { id: 'muscle', name: 'Muscle', level: 3 }, // Lv3 unlock (already-equipped cars stay equipped)
];
let garage = { decal: 'none', accent: '#ffd23f', car: 'sport' };
try { Object.assign(garage, JSON.parse(localStorage.getItem('frf_garage') || '{}')); } catch (e) {}
if (!CAR_BODIES.some(b => b.id === garage.car)) garage.car = 'sport';
let myProfile = null; // last fetched own profile (level gates garage choices)
function myLevel() { return (myProfile && myProfile.level) || 1; }
/* Rank tier from XP level (display-only; matchmaking stays queue-based). */
function rankForLevel(level) {
  const lv = parseInt(level, 10) || 1;
  if (lv >= 50) return '👑 Legend';
  if (lv >= 30) return '💎 Diamond';
  if (lv >= 18) return '🏆 Platinum';
  if (lv >= 10) return '🥇 Gold';
  if (lv >= 5) return '🥈 Silver';
  return '🥉 Bronze';
}
function saveGarageLocal() { try { localStorage.setItem('frf_garage', JSON.stringify(garage)); } catch (e) {} }

function defaultDefs() {
  const defs = [{ name: state.playerName || 'You', color: state.playerColor, isPlayer: true, skill: 0, lane: 2.6, decal: garage.decal, accent: garage.accent, car: garage.car }];
  BOT_NAMES.forEach((n, i) => defs.push({
    name: n, color: CAR_COLORS[(i + 1) % CAR_COLORS.length], isPlayer: false,
    skill: 21.5 + (i % 4) * 1.4 + (i === 0 ? 1.0 : 0), lane: [-3.4, 3.2, -1.2, 4.2, 0.4, -4.4, 1.8][i], phase: i * 1.7,
    car: i % 2 ? 'muscle' : 'sport',
  }));
  // Ensure distinct from player color
  defs.forEach((d, i) => { if (i > 0 && d.color === state.playerColor) d.color = CAR_COLORS[(CAR_COLORS.indexOf(d.color) + 3) % CAR_COLORS.length]; });
  return defs;
}

function buildRacers(defs) {
  for (const g of carGroups) {
    scene.remove(g);
    g.traverse(o => { if (o.isMesh && o.material && o.material.dispose && ![glassMat, tireMat, trimMat, headMat, tailMat].includes(o.material)) o.material.dispose(); if (o.isSprite) { o.material.map.dispose(); o.material.dispose(); } });
  }
  carGroups = []; racers = [];
  const totalLaps = getLaps();
  defs.slice(0, 8).forEach((def, i) => {
    const row = Math.floor(i / 2), side = i % 2 === 0 ? -1 : 1;
    const startS = -14 - row * 7;
    const lane = def.isPlayer ? (def.lane !== undefined ? def.lane : 2.6) : side * 3.1 + (def.lane || 0) * 0.3;
    const { grp, wheelPivots } = makeCarMesh(def);
    scene.add(grp); carGroups.push(grp);
    const r = {
      def, mesh: grp, wheels: wheelPivots,
      isPlayer: !!def.isPlayer,
      vel: V(0, 0, 0), yaw: 0, y: 0, vy: 0, airborne: false, airTime: 0,
      lane: clamp(lane, -5, 5),
      startS, s: startS, targetSpeed: def.skill || 30,
      totalProgress: startS, lastIdx: idxFromS(startS),
      lastCpCount: Math.floor(startS / (trackLen / 8)), lastCheckpointS: startS,
      finished: false, finishTime: Infinity, place: i + 1,
      speedF: 0, stuntScore: 0, driftScore: 0, driftChainT: 0, driftIdleT: 0, _driftMaxMult: 1, rollSm: 0, pitchSm: 0,
      tagged: false, taggedAt: 0, // pursuit mode
      fx: { boostEnd: -1, shieldEnd: -1, handlingEnd: -1 },
      lastRampHit: -10, shieldBreakCd: 0, resetCd: 0,
      _lapIdx: Math.floor(startS / trackLen), _lapStartTime: 0, _lapStartPenalty: 0, _lapTiming: false,
      scratchPos: V(0, 0, 0), scratchTan: V(0, 0, 0), // reused every frame by updateAI
    };
    if (r.isPlayer) {
      const sp = new THREE.SpotLight(0xfff3c4, 0, 70, 0.46, 0.5);
      sp.position.set(0, 1.3, 2.6);
      const tgt = new THREE.Object3D(); tgt.position.set(0, 0, 20);
      grp.add(tgt); sp.target = tgt; grp.add(sp);
      r.headlight = sp;
    }
    racers.push(r);
    if (r.isPlayer) player = r;
  });
  resetGrid();
}

function resetGrid() {
  for (const r of racers) {
    r.s = r.startS; r.totalProgress = r.startS;
    r.vel.set(0, 0, 0); r.y = 0; r.vy = 0; r.airborne = false; r.airTime = 0;
    r.lastIdx = idxFromS(r.startS);
    r.lastCpCount = Math.floor(r.startS / (trackLen / 8));
    r.lastCheckpointS = r.startS;
    r.finished = false; r.finishTime = Infinity; r.stuntScore = 0; r.speedF = 0;
    r.fx = { boostEnd: -1, shieldEnd: -1, handlingEnd: -1 };
    r.lastRampHit = -10; r.resetCd = 0;
    placeRacerAtStart(r);
  }
  for (const p of pickups) { p.active = true; p.respawnAt = 0; p.group.visible = true; }
  penaltySeconds = 0;
}

/* ============================== Input ============================== */
const keys = { gas: false, brake: false, left: false, right: false, drift: false }; // effective input (kb OR gamepad), refreshed per frame
const kb = { gas: false, brake: false, left: false, right: false, drift: false }; // keyboard/touch/autopilot source state
const pad = { gas: false, brake: false, left: false, right: false, drift: false, connected: false };
const padPrevButtons = [];
/** Poll the first connected gamepad (standard mapping): left stick steers,
 *  RT/A gas, LT/B brake, RB drift; edge-triggered Y camera, X reset,
 *  Start pause, Back mute. Merges into `keys` (kb remains the source). */
function pollGamepad() {
  let gp = null;
  try {
    const list = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const g of list) if (g && g.connected) { gp = g; break; }
  } catch (e) { /* gamepad API optional */ }
  pad.connected = !!gp;
  if (!gp) {
    pad.gas = pad.brake = pad.left = pad.right = pad.drift = false;
  } else {
    const ax = gp.axes[0] || 0, ax2 = gp.axes[2] || 0;
    const steer = Math.abs(ax) > Math.abs(ax2) ? ax : ax2;
    pad.left = steer < -0.25; pad.right = steer > 0.25;
    const rt = gp.buttons[7] ? gp.buttons[7].value : 0, lt = gp.buttons[6] ? gp.buttons[6].value : 0;
    pad.gas = rt > 0.2 || !!(gp.buttons[0] && gp.buttons[0].pressed);
    pad.brake = lt > 0.2 || !!(gp.buttons[1] && gp.buttons[1].pressed);
    pad.drift = !!(gp.buttons[5] && gp.buttons[5].pressed);
    const edge = i => !!(gp.buttons[i] && gp.buttons[i].pressed) && !padPrevButtons[i];
    if (edge(3) && (state.raceState === 'racing' || state.raceState === 'countdown')) { camMode = (camMode + 1) % CAM_NAMES.length; showBanner(CAM_NAMES[camMode], 900); }
    if (edge(2) && state.raceState === 'racing') resetToCheckpoint();
    if (edge(9)) { if (state.raceState === 'racing') pauseGame(); else if (state.raceState === 'paused') resumeGame(); }
    if (edge(8)) toggleMute();
    gp.buttons.forEach((b, i) => { padPrevButtons[i] = !!b.pressed; });
  }
  for (const f of ['gas', 'brake', 'left', 'right', 'drift']) {
    const v = kb[f] || pad[f];
    if (keys[f] !== v) { keys[f] = v; inputDirty = true; }
  }
}
let inputDirty = true; // send inputs immediately on change when online, else at ~20 Hz
const KEY_DEFAULTS = {
  gas: ['KeyW', 'ArrowUp'], brake: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'],
  drift: ['Space', 'ShiftLeft', 'ShiftRight'],
};
let keyOverrides = {};
try { keyOverrides = JSON.parse(localStorage.getItem('frf_keymap_v1') || '{}') || {}; } catch (e) { keyOverrides = {}; }
function buildKeymap() {
  const m = {};
  for (const [action, codes] of Object.entries(KEY_DEFAULTS)) {
    const ov = keyOverrides[action];
    if (ov) { // user primary replaces the default primary; secondaries stay
      m[ov] = action;
      for (const c of codes.slice(1)) m[c] = action;
    } else {
      for (const c of codes) m[c] = action;
    }
  }
  return m;
}
let KEYMAP = buildKeymap();
let rebindingAction = null; // settings capture mode: next keydown binds this action
function saveKeyOverrides() {
  try { localStorage.setItem('frf_keymap_v1', JSON.stringify(keyOverrides)); } catch (e) {}
}
addEventListener('keydown', ev => {
  if (rebindingAction) {
    ev.preventDefault();
    if (ev.code !== 'Escape') {
      if (ev.code === KEY_DEFAULTS[rebindingAction][0]) delete keyOverrides[rebindingAction];
      else keyOverrides[rebindingAction] = ev.code;
      saveKeyOverrides();
      KEYMAP = buildKeymap();
    }
    rebindingAction = null;
    renderKeyBinds();
    return;
  }
  if (ev.code === 'Tab' && state._spectator && lastSnapshot) {
    ev.preventDefault();
    const sorted = [...lastSnapshot.racers].sort((a, b) => (a.place || 99) - (b.place || 99));
    if (sorted.length) {
      const cur = sorted.findIndex(r => r.id === state._specTargetId);
      const next = sorted[(cur + 1) % sorted.length];
      state._specTargetId = next.id;
      showBanner('👀 Following ' + (next.id === serverId ? 'You' : next.name), 1200);
    }
  }
  if (ev.code === 'KeyD' && state._spectator) {
    state._director = !state._director;
    state._directorNextAt = 0; // switch immediately on next frame
    showBanner(state._director ? '🎬 DIRECTOR CAM ON — auto-cutting to battles' : '🎬 DIRECTOR CAM OFF', 1600);
  }
  if (KEYMAP[ev.code]) { kb[KEYMAP[ev.code]] = true; inputDirty = true; ev.preventDefault(); }
  if (ev.code === 'KeyR' && state.raceState === 'racing') resetToCheckpoint();
  if (ev.code === 'KeyC' && (state.raceState === 'racing' || state.raceState === 'countdown')) { camMode = (camMode + 1) % CAM_NAMES.length; showBanner(CAM_NAMES[camMode], 900); }
  if ((ev.code === 'Minus' || ev.code === 'Equal') && (state.raceState === 'racing' || state.raceState === 'countdown')) {
    setCamZoom(camZoom * (ev.code === 'Minus' ? 1.12 : 0.89)); // - zooms out, + zooms in
  }
  if (/^Digit[1-8]$/.test(ev.code)) sendChat(parseInt(ev.code.slice(5), 10) - 1);
  if (ev.code === 'KeyM') toggleMute();
  if ((ev.code === 'KeyP' || ev.code === 'Escape')) {
    if (state._photo) { exitPhoto(); return; }
    if (state.raceState === 'racing') pauseGame();
    else if (state.raceState === 'paused') resumeGame();
  }
});
addEventListener('keyup', ev => { if (KEYMAP[ev.code]) { kb[KEYMAP[ev.code]] = false; inputDirty = true; } });
addEventListener('wheel', ev => {
  if (state.raceState !== 'racing' && state.raceState !== 'countdown' && !state._photo) return;
  setCamZoom(camZoom * (ev.deltaY > 0 ? 1.12 : 0.89)); // scroll down = zoom out, up = zoom in
}, { passive: true });
/* Touch steering: side buttons (.tbtn data-key=left/right) drive kb directly. */
document.querySelectorAll('.tbtn').forEach(btn => {
  const k = btn.dataset.key;
  const on = ev => { ev.preventDefault(); kb[k] = true; btn.classList.add('held'); };
  const off = ev => { ev.preventDefault(); kb[k] = false; btn.classList.remove('held'); };
  btn.addEventListener('pointerdown', on);
  btn.addEventListener('pointerup', off);
  btn.addEventListener('pointerleave', off);
  btn.addEventListener('pointercancel', off);
});

/* ============================== Audio (tiny synth) ============================== */
let audioCtx = null, engineOsc = null, engineGain = null, skidGain = null, noiseBuf = null;
let masterBus = null, engineSub = null, intakeGain = null, windGain = null, lastGear = 0;
function ensureAudio() {
  if (audioCtx) { audioCtx.resume && audioCtx.resume(); return; }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    engineOsc = audioCtx.createOscillator(); engineOsc.type = 'sawtooth';
    engineGain = audioCtx.createGain(); engineGain.gain.value = 0;
    const lp = audioCtx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 520;
    // Master bus + generated-impulse reverb send (engine/music space).
    masterBus = audioCtx.createGain(); masterBus.gain.value = 1;
    masterBus.connect(audioCtx.destination);
    try {
      const conv = audioCtx.createConvolver();
      const len = Math.floor(audioCtx.sampleRate * 0.9);
      const imp = audioCtx.createBuffer(2, len, audioCtx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const d = imp.getChannelData(ch);
        for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2);
      }
      conv.buffer = imp;
      const wet = audioCtx.createGain(); wet.gain.value = 0.22;
      masterBus.connect(conv).connect(wet).connect(audioCtx.destination);
    } catch (e) { /* reverb optional */ }
    engineOsc.connect(lp).connect(engineGain).connect(masterBus);
    engineOsc.start();
    // Sub oscillator one octave below the saw (body/thump under the exhaust).
    engineSub = audioCtx.createOscillator(); engineSub.type = 'square';
    const subGain = audioCtx.createGain(); subGain.gain.value = 0.5;
    engineSub.connect(subGain).connect(lp);
    engineSub.start();
    // Shared white-noise buffer for the skid loop + impact bursts (no assets).
    noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate, audioCtx.sampleRate);
    const nd = noiseBuf.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    const skidSrc = audioCtx.createBufferSource();
    skidSrc.buffer = noiseBuf; skidSrc.loop = true;
    const skidFilter = audioCtx.createBiquadFilter();
    skidFilter.type = 'bandpass'; skidFilter.frequency.value = 900; skidFilter.Q.value = 0.8;
    skidGain = audioCtx.createGain(); skidGain.gain.value = 0;
    skidSrc.connect(skidFilter).connect(skidGain).connect(lp); // rides engineGain (mute-aware)
    skidSrc.start();
    // Intake growl (throttle-linked) + wind rush (speed-linked) noise loops.
    const noiseLoop = (filterType, freq, q) => {
      const src = audioCtx.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
      const f = audioCtx.createBiquadFilter(); f.type = filterType; f.frequency.value = freq; if (q) f.Q.value = q;
      const g = audioCtx.createGain(); g.gain.value = 0;
      src.connect(f).connect(g).connect(masterBus);
      src.start();
      return g;
    };
    intakeGain = noiseLoop('bandpass', 700, 0.7);
    windGain = noiseLoop('bandpass', 1800, 0.4);
    ensureMusic();
  } catch (e) { /* audio optional */ }
}

/* Procedural music: lookahead scheduler, chord bed (Am–F–C–G) + race arp/hats
   layered by speed. Zero assets, mute-aware via the schedule-tick gain. */
let musicGain = null, musicTimer = null, musNextT = 0, musBeat = 0;
const MUS_STEP = 60 / 112 / 2; // 8th note at 112 bpm
const MUS_CHORDS = [110, 87.31, 130.81, 98.0]; // A2 F2 C3 G2
function ensureMusic() {
  if (!audioCtx || musicGain) return;
  musicGain = audioCtx.createGain(); musicGain.gain.value = 0;
  musicGain.connect(masterBus || audioCtx.destination);
  musNextT = audioCtx.currentTime + 0.1; musBeat = 0;
  musicTimer = setInterval(scheduleMusic, 90);
}
function musNote(freq, t, dur, type, vol) {
  try {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(musicGain);
    o.start(t); o.stop(t + dur + 0.03);
  } catch (e) {}
}
function scheduleMusic() {
  if (!audioCtx || !musicGain) return;
  const racing = state.raceState === 'racing' || state.raceState === 'countdown';
  const intensity = state.muted ? 0 : (racing ? 0.75 + Math.min(0.25, Math.abs(player ? player.speedF : 0) / 200) : 0.45);
  musicGain.gain.setTargetAtTime(0.14 * intensity * (settings.volMusic ?? 1), audioCtx.currentTime, 0.2);
  if (musNextT < audioCtx.currentTime) musNextT = audioCtx.currentTime + 0.05; // tab-away resync
  while (musNextT < audioCtx.currentTime + 0.28) {
    playMusStep(musBeat, musNextT, intensity);
    musBeat = (musBeat + 1) % 64;
    musNextT += MUS_STEP;
  }
}
function playMusStep(beat, t, intensity) {
  const chord = MUS_CHORDS[Math.floor(beat / 16) % 4];
  const inBar = beat % 16;
  if (inBar % 4 === 0) musNote(chord, t, MUS_STEP * 3.5, 'triangle', 0.5); // bass quarters
  if (inBar === 0) { musNote(chord * 2, t, MUS_STEP * 15, 'sine', 0.16); musNote(chord * 2.5, t, MUS_STEP * 15, 'sine', 0.1); } // pad
  if (intensity > 0.55) {
    const offsets = [1, 1.5, 2, 2.5, 2, 1.5];
    musNote(chord * 2 * offsets[inBar % 6], t, MUS_STEP * 1.8, 'square', 0.1 * intensity); // arp
  }
  if (intensity > 0.65 && inBar % 2 === 1 && noiseBuf) {
    try {
      const src = audioCtx.createBufferSource(); src.buffer = noiseBuf;
      const hp = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 6000;
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0.05 * intensity, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
      src.connect(hp).connect(g).connect(musicGain);
      src.start(t); src.stop(t + 0.08);
    } catch (e) {}
  }
}
addEventListener('pointerdown', () => ensureAudio()); // first gesture unlocks menu music too
/** Short filtered-noise burst (thuds, landings) straight to destination. */
function noiseBurst(freq = 400, dur = 0.15, vol = 0.4, type = 'lowpass') {
  if (!audioCtx || !noiseBuf || state.muted) return;
  vol *= (settings.volSfx ?? 1);
  try {
    const src = audioCtx.createBufferSource(); src.buffer = noiseBuf;
    src.playbackRate.value = 0.7 + Math.random() * 0.6;
    const f = audioCtx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
    const g = audioCtx.createGain();
    const t0 = audioCtx.currentTime;
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    src.connect(f).connect(g).connect(audioCtx.destination);
    src.start(t0); src.stop(t0 + dur + 0.05);
  } catch (e) {}
}
function beep(freq = 440, dur = 0.12, vol = 0.16, type = 'square') {
  if (!audioCtx || state.muted) return;
  vol *= (settings.volSfx ?? 1);
  try {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
    o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + dur);
  } catch (e) {}
}
/* Persisted settings (localStorage): quality cap, default camera, mute. */
const settings = { quality: 'auto', cam: 0, zoom: 1, volEngine: 1, volMusic: 1, volSfx: 1, muted: false, showFps: false, hudScale: 1 };
function loadSettings() {
  try { Object.assign(settings, JSON.parse(localStorage.getItem('frf_settings') || '{}')); } catch (e) {}
  if (['auto', 'high', 'balanced', 'low'].includes(settings.quality)) applyQualitySetting();
  state.muted = !!settings.muted;
  camMode = clamp(parseInt(settings.cam, 10) || 0, 0, CAM_NAMES.length - 1);
  camZoom = clamp(parseFloat(settings.zoom) || 1, 0.55, 1.9);
  settings.zoom = camZoom;
  for (const k of ['volEngine', 'volMusic', 'volSfx']) {
    if (settings[k] === undefined || !Number.isFinite(settings[k])) settings[k] = 1;
    settings[k] = clamp(settings[k], 0, 1.5);
  }
  settings.showFps = !!settings.showFps;
  applyFpsVisibility();
  if (![0.85, 1, 1.2].includes(settings.hudScale)) settings.hudScale = 1;
  applyHudScale();
}
function applyHudScale() {
  if (el.hud) el.hud.style.zoom = String(settings.hudScale);
}
function applyFpsVisibility() {
  if (el.fpsCard) el.fpsCard.classList.toggle('hidden', !settings.showFps);
}
function saveSettings() {
  try { localStorage.setItem('frf_settings', JSON.stringify(settings)); } catch (e) {}
}
/* Last-race setup (mode/track/weather/laps) persists across sessions. */
function loadLastRace() {
  try { return JSON.parse(localStorage.getItem('frf_last_race') || 'null'); } catch (e) { return null; }
}
function saveLastRace() {
  try {
    const prev = loadLastRace() || {};
    const trackId = (el.trackSelect && el.trackSelect.value) || state.trackId;
    localStorage.setItem('frf_last_race', JSON.stringify({
      mode: state.mode,
      trackId: TRACK_DEFS.some(t => t.id === trackId) ? trackId : (prev.trackId || trackId),
      weather: state.weather,
      laps: el.lapsSelect ? el.lapsSelect.value : prev.laps,
    }));
  } catch (e) {}
}
function restoreLastRace() {
  const s = loadLastRace();
  if (!s) return;
  if (s.mode && s.mode !== state.mode) {
    state.mode = s.mode;
    document.querySelectorAll('.mode-card').forEach(c => c.classList.toggle('selected', c.dataset.mode === s.mode));
  }
  if (el.lapsSelect && s.laps) { el.lapsSelect.value = String(s.laps); el.lapsSelect.disabled = state.mode === 'sprint'; }
  if (s.weather && WEATHERS[s.weather]) { state.weather = s.weather; if (el.weatherSelect) el.weatherSelect.value = s.weather; }
  if (s.trackId && s.trackId !== state.trackId && getTrackDef(s.trackId)) {
    if (el.trackSelect) el.trackSelect.value = s.trackId;
    switchTrack(s.trackId);
  }
}
function applyQualitySetting() {
  const map = { high: 0, balanced: 1, low: 2 };
  if (settings.quality === 'auto') {
    quality.manual = false;
  } else {
    quality.manual = true;
    quality.level = map[settings.quality];
    applyQuality();
  }
}
const KEY_LABELS = { gas: 'Accelerate', brake: 'Brake / reverse', left: 'Steer left', right: 'Steer right', drift: 'Drift' };
function prettyKey(code) {
  const arrows = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Space: 'Space', ShiftLeft: 'L-Shift', ShiftRight: 'R-Shift' };
  if (arrows[code]) return arrows[code];
  return code.replace(/^Key/, '').replace(/^Digit/, '');
}
function renderKeyBinds() {
  const box = el.keyBindList;
  if (!box) return;
  box.innerHTML = '';
  for (const action of Object.keys(KEY_LABELS)) {
    const row = document.createElement('div');
    row.className = 'keybind-row';
    const lab = document.createElement('span');
    lab.textContent = KEY_LABELS[action];
    const btn = document.createElement('button');
    btn.className = 'ghost-btn keybind-btn';
    btn.dataset.bind = action;
    btn.textContent = rebindingAction === action ? 'press a key…' : prettyKey(keyOverrides[action] || KEY_DEFAULTS[action][0]);
    row.appendChild(lab);
    row.appendChild(btn);
    box.appendChild(row);
  }
}
function syncSettingsUI() {
  if (el.qualitySelect) el.qualitySelect.value = settings.quality;
  if (el.camSelect) el.camSelect.value = String(settings.cam);
  if (el.muteToggle) el.muteToggle.textContent = state.muted ? '🔇 MUTED' : '🔊 SOUND ON';
  if (el.fpsToggle) el.fpsToggle.textContent = settings.showFps ? 'FPS COUNTER: ON' : 'FPS COUNTER: OFF';
  if (el.hudScaleSelect) el.hudScaleSelect.value = String(settings.hudScale);
  if (el.zoomRange) el.zoomRange.value = String(Math.round(camZoom * 100));
  if (el.zoomVal) el.zoomVal.textContent = Math.round(camZoom * 100) + '%';
  renderKeyBinds();
}

function toggleMute() {
  state.muted = !state.muted;
  settings.muted = state.muted; saveSettings(); syncSettingsUI();
  showBanner(state.muted ? '🔇 MUTED' : '🔊 SOUND ON', 900);
  if (engineGain) engineGain.gain.value = 0;
}

/* ============================== Race flow ============================== */
function getLaps() {
  if (state.session && state.session.laps) return clamp(state.session.laps, 1, 5); // agreed with the room
  if (state.mode === 'sprint') return 1;
  return clamp(parseInt(el.lapsSelect.value, 10) || 3, 1, 5);
}
let penaltySeconds = 0;

function startRace() {
  ensureAudio();
  ttRecording = []; ttRecordTimer = 0; lastSplit = null; // fresh ghost recording for this run (offline modes)
  elimNextAt = 20; // elimination mode: first elimination at raceTime 20s
  nextBotChatAt = 18; // offline ambient bot chat
  applyAtmosphere(); // room weather (welcome) may differ from the menu choice
  buildRacers(currentDefs);
  if (state.mode === 'timetrial') {
    // Solo against the clock: no field, no server — drop any stale socket.
    intentionalClose = true; reconnecting = false; clearTimeout(reconnectTimer);
    try { ws && ws.close(); } catch (e) {}
    ws = null; state.online = false; pendingOnlineRace = false;
    clearRemoteCars(); lastSnapshot = null; serverId = null;
    setLocalAIVisible(false);
    ttRecording = []; ttRecordTimer = 0;
    loadGhost();
  } else if (state.online && pendingOnlineRace) {
    pendingOnlineRace = false;
    setLocalAIVisible(false); clearRemoteCars(); // field comes from the race server now
  } else if (state.online) {
    // Stale connection from a previous race (e.g. an old code path) — drop it and race offline.
    intentionalClose = true;
    try { ws && ws.close(); } catch (e) {}
    ws = null; state.online = false; clearRemoteCars(); lastSnapshot = null; serverId = null;
    loadGhost();
  } else {
    loadGhost(); // offline fallback race: replay stored ghost if any
  }
  if (state._spectator && player) player.mesh.visible = false; // spectating: no car of our own
  lastServerDelta = 0;
  // Mid-race join: the server is already racing — skip the local countdown
  // and sync the clock to the authoritative sim time instead.
  const midRaceJoin = !!state._midRaceJoin; state._midRaceJoin = false;
  state.raceState = midRaceJoin ? 'racing' : 'countdown';
  state.countdownT = state.mode === 'timetrial' ? 1.2 : 3.6; state.lastCountShown = -1; // TT: quick start (solo, no grid to settle)
  state.raceTime = (midRaceJoin && lastSnapshot) ? (lastSnapshot.simTime || 0) : 0;
  penaltySeconds = 0;
  hudCache.place = -1; hudCache.gateK = -1; // force fresh HUD writes this race
  state._pursuitTags = 0;
  state._director = false; state._directorNextAt = 0;
  el.menu.classList.add('hidden');
  el.results.classList.add('hidden');
  el.pauseMenu.classList.add('hidden');
  el.hud.classList.remove('hidden');
  el.stuntBox.classList.toggle('hidden', state.mode !== 'stunt' && state.mode !== 'drift' && state.mode !== 'pursuit');
  el.lapTimeRow.classList.toggle('hidden', state.mode !== 'timetrial');
  el.elimRow.classList.toggle('hidden', state.mode !== 'elimination');
  el.modeTxt.textContent = state.mode.toUpperCase() + ' · ' + getLaps() + (getLaps() === 1 ? ' LAP' : ' LAPS');
  const og = scene.getObjectByName('obstacleGroup');
  if (og) og.visible = state.mode === 'survival';
  for (const o of obstacles) { o.mesh.rotation.set(0, 0, 0); }
  updateStandings();
  if (midRaceJoin) el.countdown.classList.add('hidden'); else { el.countdown.classList.remove('hidden'); el.countdown.classList.remove('go'); }
}

function pauseGame() {
  if (state.raceState !== 'racing') return;
  state.prevState = state.raceState; state.raceState = 'paused';
  el.pauseMenu.classList.remove('hidden');
  if (engineGain) engineGain.gain.value = 0;
  // Neutral inputs so our server car coasts to a stop while paused (server keeps simulating)
  if (state.online) wsSend({ type: 'input', gas: false, brake: false, left: false, right: false, drift: false });
}
function resumeGame() {
  if (state.raceState !== 'paused') return;
  state.raceState = state.prevState || 'racing';
  el.pauseMenu.classList.add('hidden');
  clock.getDelta(); // discard paused time
}
function quitToMenu() {
  intentionalClose = true; reconnecting = false; clearTimeout(reconnectTimer);
  if (ws) { state.online = false; try { ws.close(); } catch (e) {} ws = null; }
  // intentionalClose stays true until the next connectRaceWS() — the close event is async
  clearRemoteCars(); lastSnapshot = null; serverId = null;
  state._spectator = false;
  state._roomCode = null;
  removeGhost();
  state.raceState = 'menu';
  el.hud.classList.add('hidden'); el.pauseMenu.classList.add('hidden'); el.results.classList.add('hidden');
  el.boostFx.classList.remove('on'); hudCache.vignette = false;
  el.menu.classList.remove('hidden');
  if (engineGain) engineGain.gain.value = 0;
  buildRacers(currentDefs); // show grid behind menu
}

function placeRacerAtStart(r) {
  const { pos, tan } = posFromS(r.startS, r.lane);
  r.yaw = yawOf(tan);
  r.mesh.position.set(pos.x, 0, pos.z);
  r.mesh.rotation.set(0, r.yaw, 0);
}

function resetToCheckpoint() {
  if (!player || player.resetCd > state.raceTime) return;
  player.resetCd = state.raceTime + 1;
  const s = player.lastCheckpointS;
  const { pos, tan } = posFromS(s, 0);
  player.vel.set(0, 0, 0); player.y = 0; player.vy = 0; player.airborne = false;
  player.mesh.position.set(pos.x, 0, pos.z);
  player.mesh.rotation.set(0, yawOf(tan), 0);
  player.yaw = yawOf(tan);
  player.totalProgress = s;
  player.lastIdx = idxFromS(s);
  penaltySeconds += 2;
  player.stuntScore = Math.max(0, player.stuntScore - 50);
  player.mesh.rotation.z = 0;
  if (state.online) wsSend({ type: 'reset' }); // server applies the same reset authoritatively
  showBanner('↩ RESET TO CHECKPOINT\n+2s PENALTY', 1600);
  beep(220, 0.18, 0.14, 'triangle');
}

/* ============================== Per-frame updates ============================== */
function updatePlayer(dt) {
  const r = player; if (!r) return;
  const racing = state.raceState === 'racing';
  // Scalar forward decomposition — identical math to the old Vector3 version,
  // but allocates nothing (this runs every frame).
  let fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
  let speedF = r.vel.x * fx + r.vel.z * fz;
  const boosting = state.raceTime < r.fx.boostEnd;
  const shielded = state.raceTime < r.fx.shieldEnd;
  const grippy = state.raceTime < r.fx.handlingEnd;
  const drift = racing && keys.drift && Math.abs(speedF) > 8;

  if (!r.airborne) {
    if (racing) {
      if (keys.gas) { const a = (boosting ? 34 : 21) * dt; r.vel.x += fx * a; r.vel.z += fz * a; }
      if (keys.brake) {
        const a = speedF > 1 ? -30 * dt : -13 * dt; // brake, or reverse
        r.vel.x += fx * a; r.vel.z += fz * a;
      }
      // Steering (inverted effectiveness when reversing)
      const steer = (keys.left ? 1 : 0) - (keys.right ? 1 : 0);
      const sf = clamp(Math.abs(speedF) / 9, 0, 1) * (speedF < -0.5 ? -1 : 1);
      const turnRate = (drift ? 2.9 : 1.95) * (grippy ? 1.12 : 1);
      r.yaw += steer * turnRate * sf * dt;
      if (drift) r.stuntScore += dt * 26;
    }
    // Re-decompose velocity: kill lateral slide according to grip (arcade drift feel)
    fx = Math.sin(r.yaw); fz = Math.cos(r.yaw);
    speedF = r.vel.x * fx + r.vel.z * fz;
    const gripK = Math.exp(-(drift ? 2.0 : grippy ? 11 : 7) * weatherGrip(state.weather) * trackGripFactor * dt);
    const latSpeed = Math.hypot(r.vel.x - fx * speedF, r.vel.z - fz * speedF);
    const latX = (r.vel.x - fx * speedF) * gripK, latZ = (r.vel.z - fz * speedF) * gripK;
    r.vel.x = fx * speedF + latX; r.vel.z = fz * speedF + latZ;
    if (state.mode === 'drift' && racing) {
      if (drift && latSpeed > 2) {
        r.driftChainT += dt; r.driftIdleT = 0;
        const mult = 1 + Math.min(4, Math.floor(r.driftChainT / 2));
        r.driftScore += latSpeed * 2 * mult * dt;
        if (mult > r._driftMaxMult) {
          r._driftMaxMult = mult;
          showBanner(mult === 5 ? '🔥 MAX CHAIN ×5!' : '🔥 CHAIN ×' + mult, mult === 5 ? 1400 : 900);
          beep(660 + mult * 60, 0.12, 0.14, 'triangle');
        }
      } else {
        r.driftIdleT += dt;
        if (r.driftIdleT > 1.5) { r.driftChainT = 0; r._driftMaxMult = 1; }
      }
    }
    // Drag + top speed
    const dragK = Math.exp(-0.28 * dt);
    r.vel.x *= dragK; r.vel.z *= dragK;
    speedF = r.vel.x * fx + r.vel.z * fz;
    const maxF = boosting ? 49 : 34;
    if (speedF > maxF) { const over = (speedF - maxF) * Math.min(1, dt * 3); r.vel.x -= fx * over; r.vel.z -= fz * over; speedF = r.vel.x * fx + r.vel.z * fz; }
    if (speedF < -11) { const over = (-11 - speedF) * Math.min(1, dt * 3); r.vel.x -= fx * over; r.vel.z -= fz * over; }
    // subtle engine braking when no input
    if (racing && !keys.gas && !keys.brake) { const k = Math.exp(-0.35 * dt); r.vel.x *= k; r.vel.z *= k; }
  } else {
    r.vy -= 26 * dt;
    r.y += r.vy * dt;
    r.airTime += dt;
    if (r.y <= 0) {
      r.y = 0; r.airborne = false;
      if (r.airTime > 0.1) { noiseBurst(300, 0.15, 0.4); burstSparks(r.mesh.position.x, 0.25, r.mesh.position.z, 0xc9a86a, 10, 3, 1.6, 0.5); }
      if (r.airTime > 0.35) {
        const pts = Math.round(r.airTime * 160);
        if (state.mode === 'stunt') { r.stuntScore += pts; showBanner('🤸 AIR TIME +' + pts, 1200); }
        else showBanner('🤸 BIG AIR!', 1000);
        beep(660, 0.15, 0.12, 'triangle');
      }
      r.airTime = 0; r.vy = 0;
    }
  }

  r.vel.y = 0;
  r.mesh.position.x += r.vel.x * dt;
  r.mesh.position.z += r.vel.z * dt;
  r.mesh.position.y = r.y;
  r.mesh.rotation.y = r.yaw;
  // Body animation: roll into corners, pitch under throttle/brake (smoothed)
  const steerIn = (keys.left ? 1 : 0) - (keys.right ? 1 : 0);
  const rollTarget = r.airborne ? 0 : clamp(-steerIn * 0.055 * clamp(Math.abs(speedF) / 18, 0, 1), -0.09, 0.09) + (drift ? 0.03 : 0);
  const pitchTarget = keys.gas && racing ? -0.028 : (keys.brake && racing ? 0.038 : 0);
  const smK = 1 - Math.exp(-8 * dt);
  r.rollSm += (rollTarget - r.rollSm) * smK;
  r.pitchSm += (pitchTarget - r.pitchSm) * smK;
  r.mesh.rotation.x = r.airborne ? clamp(-r.vy * 0.018, -0.3, 0.35) : r.pitchSm;
  r.mesh.rotation.z = r.rollSm;
  r.speedF = r.vel.x * Math.sin(r.yaw) + r.vel.z * Math.cos(r.yaw);

  // Progress along track (mesh.position doubles as the 2D query point)
  const pos2d = r.mesh.position;
  const idx = nearestSampleIdx(pos2d, r.lastIdx);
  const dIdx = wrapDelta(idx - r.lastIdx, SAMPLES);
  if (state.raceState === 'racing' || state.raceState === 'countdown') {
    r.totalProgress += dIdx * segLen;
  }
  r.lastIdx = idx;

  // Lateral position / run-off / barriers (scalar normal of the tangent)
  const center = samples[idx], tanI = tangents[idx];
  const nx = -tanI.z, nz = tanI.x;
  const latDist = (pos2d.x - center.x) * nx + (pos2d.z - center.z) * nz;
  const absLat = Math.abs(latDist);
  if (!r.airborne) {
    if (absLat > ROAD_HALF + 0.4 && absLat < RUNOFF_MAX) {
      // Run-off slows you (shield negates)
      if (!shielded && state.raceState === 'racing') {
        r.vel.multiplyScalar(Math.exp(-1.1 * dt));
      }
    }
    if (absLat > RUNOFF_MAX) {
      const sign = Math.sign(latDist);
      r.mesh.position.x = center.x + nx * sign * RUNOFF_MAX;
      r.mesh.position.z = center.z + nz * sign * RUNOFF_MAX;
      const outward = (r.vel.x * nx + r.vel.z * nz) * sign;
      if (outward > 0) { const bounce = -outward * sign * 1.4; r.vel.x += nx * bounce; r.vel.z += nz * bounce; }
      if (state.raceTime > r.shieldBreakCd && state.raceState === 'racing') {
        r.shieldBreakCd = state.raceTime + 1.2;
        state.shake = Math.max(state.shake, shielded ? 0.35 : 1);
        if (r.isPlayer) hitFlash(); // local impact feedback only
        if (shielded) { showBanner('🛡 SHIELD ABSORBED HIT!', 1100); beep(520, 0.12, 0.14); noiseBurst(500, 0.1, 0.3); burstSparks(r.mesh.position.x, r.mesh.position.y + 0.7, r.mesh.position.z, 0x59d9ff, 12, 5, 4); }
        else { showBanner('💥 BARRIER!', 800); beep(120, 0.15, 0.18, 'sawtooth'); noiseBurst(180, 0.22, 0.6); burstSparks(r.mesh.position.x, r.mesh.position.y + 0.7, r.mesh.position.z, 0xffa63f, 16, 6, 5); }
      }
    }
  }

  // Checkpoints + finish
  if (state.raceState === 'racing') {
    const cpLen = trackLen / 8;
    const cpCount = Math.floor(r.totalProgress / cpLen);
    if (cpCount > r.lastCpCount) {
      r.lastCpCount = cpCount;
      r.lastCheckpointS = Math.max(r.startS, cpCount * cpLen);
      const splitDelta = (state.mode === 'timetrial' && ghost && ghost.cpTimesAbs && ghost.cpTimesAbs[cpCount] !== undefined)
        ? (state.raceTime - ghost.cpTimesAbs[cpCount]) : null;
      if (splitDelta !== null) {
        lastSplit = splitDelta;
        showBanner((splitDelta <= 0 ? '🟢 −' : '🔴 +') + Math.abs(splitDelta).toFixed(1) + 's', 1100);
      } else {
        showBanner('🚩 CHECKPOINT', 900);
      }
      beep(880, 0.1, 0.12, 'triangle');
    }
    // Lap timing (Time Trial best lap): crossing progress 0 arms the clock;
    // each subsequent wrap completes a lap (penalty-aware).
    const lapNow = Math.floor(r.totalProgress / trackLen);
    if (lapNow > (r._lapIdx || 0)) {
      if (state.mode === 'timetrial') {
        if (lapNow === 0) {
          r._lapTiming = true; r._lapStartTime = state.raceTime; r._lapStartPenalty = penaltySeconds;
        } else if (r._lapTiming) {
          const lapTime = state.raceTime - r._lapStartTime + (penaltySeconds - r._lapStartPenalty);
          const bkey = 'frf_bestlap_' + state.trackId + '_' + getLaps();
          const prevBest = parseFloat(localStorage.getItem(bkey) || '0');
          if (lapTime > 0) {
            if (!prevBest || lapTime < prevBest) {
              try { localStorage.setItem(bkey, String(lapTime)); } catch (e) {}
              showBanner('🏆 LAP ' + fmtTime(lapTime) + ' — BEST!', 1400);
            } else {
              const d = lapTime - prevBest;
              showBanner('LAP ' + fmtTime(lapTime) + ' (' + (d <= 0 ? '−' : '+') + Math.abs(d).toFixed(1) + 's)', 1200);
            }
          }
          r._lapStartTime = state.raceTime; r._lapStartPenalty = penaltySeconds;
        }
      }
      r._lapIdx = lapNow;
    }
    if (!r.finished && r.totalProgress >= getLaps() * trackLen) {
      r.finished = true;
      r.finishTime = state.raceTime + penaltySeconds;
      onPlayerFinish();
    }
  }

  // Launch ramps
  if (!r.airborne && r.y <= 0.01 && state.raceState === 'racing') {
    for (const rs of rampS) {
      const rel = wrapDelta(r.totalProgress - rs, trackLen);
      if (Math.abs(rel) < 3.2 && Math.abs(latDist) < 4.6 && state.raceTime - r.lastRampHit > 1.2) {
        r.lastRampHit = state.raceTime;
        r.airborne = true; r.airTime = 0;
        r.vy = 6.5 + Math.max(0, r.speedF) * 0.24;
        beep(330, 0.18, 0.1, 'triangle');
        break;
      }
    }
  }

  // Pickups
  if (state.raceState === 'racing') {
    for (const p of pickups) {
      if (!p.active) continue;
      const dx = r.mesh.position.x - p.pos.x, dz = r.mesh.position.z - p.pos.z;
      if (dx * dx + dz * dz < 2.5 * 2.5 && r.y < 2.5) collectPickup(p);
    }
    // Obstacles (survival)
    if (state.mode === 'survival') {
      for (const o of obstacles) {
        const dx = r.mesh.position.x - o.pos.x, dz = r.mesh.position.z - o.pos.z;
        const d2 = dx * dx + dz * dz, rr = o.radius + 1.15;
        if (d2 < rr * rr && state.raceTime > o.hitCooldown && r.y < 1.2) {
          o.hitCooldown = state.raceTime + 1.2;
          if (r.isPlayer) hitFlash();
          const d = Math.sqrt(d2) || 0.01;
          o.mesh.rotation.z = 1.25;
          state.shake = Math.max(state.shake, shielded ? 0.4 : 1);
          if (shielded) {
            showBanner('🛡 SMASHED THROUGH!', 1000); beep(500, 0.12, 0.15); noiseBurst(700, 0.12, 0.35); burstSparks(o.pos.x, 0.8, o.pos.z, 0x7dff9a, 14, 6, 5);
          } else {
            r.vel.multiplyScalar(0.32);
            r.vel.x += (dx / d) * 4; r.vel.z += (dz / d) * 4;
            showBanner('💥 OBSTACLE!', 900); beep(110, 0.18, 0.18, 'sawtooth'); noiseBurst(160, 0.25, 0.6); burstSparks(o.pos.x, 0.8, o.pos.z, 0xff5a3f, 16, 6, 5);
          }
        }
      }
    }
  }

  // Wheels
  const wp = Math.abs(r.speedF) > 0.1 ? r.speedF * dt / 0.4 : 0;
  for (const w of r.wheels) {
    w.wheel.rotation.x += wp;
    if (w.front) w.pivot.rotation.y = ((keys.left ? 1 : 0) - (keys.right ? 1 : 0)) * 0.38;
  }

  // Engine + skid sound (layered: saw + sub square, intake growl, wind rush)
  if (audioCtx && engineOsc && !state.muted && (state.raceState === 'racing' || state.raceState === 'countdown')) {
    const volE = settings.volEngine ?? 1;
    const rpm = 55 + Math.abs(r.speedF) * 4.2 + (keys.gas ? 26 : 0) + (boosting ? 22 : 0);
    engineOsc.frequency.value = rpm;
    if (engineSub) engineSub.frequency.value = rpm / 2;
    engineGain.gain.value = (state.raceState === 'racing' ? 0.045 + Math.abs(r.speedF) * 0.0009 : 0.04) * volE;
    if (intakeGain) intakeGain.gain.value = (keys.gas ? 0.05 + Math.abs(r.speedF) * 0.0012 : Math.abs(r.speedF) * 0.0004) * volE;
    if (windGain) windGain.gain.value = clamp((Math.abs(r.speedF) - 14) / 40, 0, 1) * 0.1 * volE;
    if (skidGain) skidGain.gain.value = (drift && Math.abs(r.speedF) > 10 && state.raceState === 'racing') ? Math.min(0.9, Math.abs(r.speedF) / 40) * (settings.volSfx ?? 1) : 0;
    const kmh = Math.abs(r.speedF) * 3.6;
    const gear = kmh < 40 ? 0 : kmh < 85 ? 1 : kmh < 130 ? 2 : 3;
    if (gear > lastGear && keys.gas && state.raceState === 'racing') beep(190, 0.05, 0.05, 'sawtooth');
    lastGear = gear;
  } else {
    if (engineGain) engineGain.gain.value = 0;
    if (skidGain) skidGain.gain.value = 0;
    if (intakeGain) intakeGain.gain.value = 0;
    if (windGain) windGain.gain.value = 0;
  }
}

function collectPickup(p) {
  p.active = false; p.group.visible = false; p.respawnAt = state.raceTime + 8;
  spawnPickupRing(p.pos.x, p.pos.z, p.color);
  if (p.type === 'boost') { player.fx.boostEnd = state.raceTime + 3; noiseBurst(1400, 0.35, 0.3, 'bandpass'); }
  if (p.type === 'shield') player.fx.shieldEnd = state.raceTime + 6;
  if (p.type === 'handling') player.fx.handlingEnd = state.raceTime + 6;
  showBanner(p.label, 1300);
  beep(990, 0.14, 0.15, 'triangle'); setTimeout(() => beep(1320, 0.12, 0.12, 'triangle'), 70);
}

function updateAI(dt) {
  for (const r of racers) {
    if (r.isPlayer) continue;
    if (r.eliminated) { r.speedF = 0; continue; }
    const prevProgress = r.s;
    // Rubber-banding: keep the pack racing without feeling unfair
    let target = r.def.skill;
    if (player) {
      const diff = player.totalProgress - r.s;
      if (diff > 90) target += 2.4; else if (diff < -90) target -= 2.0;
    }
    const idx = idxFromS(r.s);
    target *= (1 - 0.28 * (curveFactor[idx] || 0));
    if (state.mode === 'pursuit') {
      if (r.tagged) target *= 0.55; // caught runners limp (mirrors server)
      else if (player && Math.hypot(player.mesh.position.x - r.mesh.position.x, player.mesh.position.z - r.mesh.position.z) < 30) target += 2; // flee burst
    }
    target = clamp(target, 17, 34);
    // Bot spacing (mirrors server stepBot): ease off behind the car ahead.
    if (state.mode !== 'pursuit') {
      for (const o of racers) {
        if (o === r || Math.abs((o.def.lane || 0) - (r.def.lane || 0)) > 2) continue;
        const ahead = wrapDelta(o.s - r.s, trackLen);
        if (ahead > 0 && ahead < 9) { target = Math.min(target, (o.speedF || o.def.skill || target) * 0.98); break; }
      }
    }
    r.s += target * dt;
    r.totalProgress = r.s;
    r.speedF = target;
    const lane = clamp(r.def.lane + Math.sin(r.s * 0.015 + (r.def.phase || 0)) * 1.7, -5, 5);
    posFromSInto(r.s, lane, r.scratchPos, r.scratchTan);
    const pos = r.scratchPos;
    // Hop over ramps
    let y = 0, pitch = 0;
    for (const rs of rampS) {
      const rel = wrapDelta(r.s - rs, trackLen);
      if (rel > -2 && rel < 15) { const t = (rel + 2) / 17; y = Math.sin(t * Math.PI) * 2.6; pitch = Math.cos(t * Math.PI) * 0.22; }
    }
    r.yaw = yawOf(r.scratchTan);
    if (state.mode === 'drift') r.driftScore = (r.driftScore || 0) + dt * (r.def.skill || 28) * 0.32 * (0.75 + 0.25 * Math.sin(state.raceTime * 0.6 + (r.def.phase || 0) * 3));
    r.mesh.position.set(pos.x, y, pos.z);
    r.mesh.rotation.set(pitch, r.yaw, 0);
    for (const w of r.wheels) w.wheel.rotation.x += target * dt / 0.4;
    if (!r.finished && state.mode !== 'pursuit' && r.s >= getLaps() * trackLen) {
      r.finished = true;
      const remain = r.s - prevProgress;
      r.finishTime = state.raceTime - (remain > 0 ? (remain / target) : 0);
    }
  }
}

/* Pursuit (offline): the player is the hunter (slot 0, mirrors server).
   Tag runners by proximity; heat ends when all are tagged or at 90 s. */
function pursuitScoreLocal(r) {
  if (r.isPlayer) {
    const all = racers.every(x => x.isPlayer || x.tagged);
    return (all ? 200000 : 150000) + (state._pursuitTags || 0) * 100;
  }
  if (r.tagged) return Math.round((r.taggedAt || 0) * 1000);
  return 200000 + r.totalProgress;
}
function stepPursuitOffline() {
  if (!player || state.raceState !== 'racing') return;
  const pp = player.mesh.position;
  for (const r of racers) {
    if (r.isPlayer || r.tagged) continue;
    const dx = r.mesh.position.x - pp.x, dz = r.mesh.position.z - pp.z;
    if (dx * dx + dz * dz < 25) {
      r.tagged = true; r.taggedAt = state.raceTime;
      state._pursuitTags = (state._pursuitTags || 0) + 1;
      showBanner('🏷 Tagged ' + r.def.name + '! (' + state._pursuitTags + '/' + (racers.length - 1) + ')', 1400);
      beep(700, 0.12, 0.16);
    }
  }
  const allTagged = racers.every(r => r.isPlayer || r.tagged);
  if (allTagged) showBanner('🚓 EVERYONE TAGGED!', 2200);
  if (allTagged || state.raceTime >= PURSUIT_HEAT_S) onPlayerFinish();
}

/* Time Trial ghost: best-run recording (sampled every 0.2 s, saved on-device
   when a new best is set) replayed as a translucent car interpolated by
   raceTime. Cloned materials only — shared car geometries are never disposed. */
let ghost = null, ttRecording = [], ttRecordTimer = 0;
let lastSplit = null; // last TT checkpoint delta vs ghost (seconds, + = behind)
let elimNextAt = 20; // offline elimination mode: next elimination at this raceTime
/* Ghost storage keys: Time Trial keeps its original key for compatibility;
   offline races key by mode+track+laps. */
function ghostKeyFor(mode) {
  return mode === 'timetrial'
    ? 'frf_ghost_' + state.trackId + '_' + getLaps()
    : 'frf_ghost_' + mode + '_' + state.trackId + '_' + getLaps();
}
function loadGhost() {
  removeGhost();
  let samples = null;
  try { samples = JSON.parse(localStorage.getItem(ghostKeyFor(state.mode)) || 'null'); } catch (e) {}
  if (!samples || samples.length < 2) return;
  const built = makeCarMesh({ name: 'GHOST', color: 0x9fd8ff });
  built.grp.traverse(o => {
    if (o.isSprite) { o.visible = false; return; }
    if (o.isMesh) {
      o.material = o.material.clone();
      o.material.transparent = true; o.material.opacity = 0.35; o.material.depthWrite = false;
      o.material.userData.ghostClone = true;
      o.castShadow = false;
    }
  });
  built.grp.visible = false;
  scene.add(built.grp);
  ghost = { grp: built.grp, wheels: built.wheelPivots, samples, idx: 0, cpTimesAbs: computeGhostSplits(samples) };
}
/** Map absolute checkpoint index -> ghost raceTime, by walking the ghost's
 *  samples along the track (nearest-sample progress accumulation). */
function computeGhostSplits(samples) {
  const cpTimes = {};
  if (!samples.length) return cpTimes;
  const cpLen = trackLen / 8;
  let lastIdx = nearestSampleIdx(samples[0], idxFromS(0));
  let prog = wrapDelta(lastIdx - idxFromS(0), SAMPLES) * segLen;
  let lastCp = Math.floor(prog / cpLen);
  for (let i = 1; i < samples.length; i++) {
    const ni = nearestSampleIdx(samples[i], lastIdx);
    prog += wrapDelta(ni - lastIdx, SAMPLES) * segLen;
    lastIdx = ni;
    const cp = Math.floor(prog / cpLen);
    while (lastCp < cp) { lastCp++; cpTimes[lastCp] = samples[i].t; }
  }
  return cpTimes;
}

function removeGhost() {
  if (!ghost) return;
  scene.remove(ghost.grp);
  ghost.grp.traverse(o => {
    if (o.isSprite) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
    else if (o.isMesh && o.material && o.material.userData && o.material.userData.ghostClone) o.material.dispose();
  });
  ghost = null;
}
function updateGhost() {
  if (!ghost) return;
  const t = state.raceTime, s = ghost.samples;
  if (state.raceState !== 'racing' || t > s[s.length - 1].t) { ghost.grp.visible = false; return; }
  while (ghost.idx < s.length - 2 && s[ghost.idx + 1].t <= t) ghost.idx++;
  const a = s[ghost.idx], b = s[Math.min(ghost.idx + 1, s.length - 1)];
  const span = Math.max(0.001, b.t - a.t);
  const f = clamp((t - a.t) / span, 0, 1);
  ghost.grp.position.set(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, a.z + (b.z - a.z) * f);
  ghost.grp.rotation.y = a.yaw + wrapDelta(b.yaw - a.yaw, Math.PI * 2) * f;
  ghost.grp.visible = true;
  const spin = Math.hypot(b.x - a.x, b.z - a.z) * f / 0.4 * 0.06;
  for (const w of ghost.wheels) w.wheel.rotation.x += spin;
}
/* Test hook (automated drive tests): simple tangent-following autopilot. */
let autoDrive = false;
function applyAutoDrive() {
  if (!autoDrive || !player || state.raceState !== 'racing') return;
  const idx = nearestSampleIdx(player.mesh.position, player.lastIdx);
  const tan = tangents[idx], n = normalOf(tan), c = samples[idx];
  const p = player.mesh.position;
  const lat = (p.x - c.x) * n.x + (p.z - c.z) * n.z;
  const err = wrapDelta(yawOf(tan) + clamp(lat * 0.055, -0.5, 0.5) - player.yaw, Math.PI * 2);
  kb.left = err > 0.05; kb.right = err < -0.05;
  kb.gas = Math.abs(err) < 0.7;
  kb.brake = Math.abs(err) > 0.55 && Math.abs(player.speedF || 0) > 15;
}

function recordGhostRun(dt) {
  ttRecordTimer += dt;
  if (ttRecordTimer < 0.2 || !player) return;
  ttRecordTimer = 0;
  if (ttRecording.length < 4000) {
    ttRecording.push({ t: state.raceTime, x: player.mesh.position.x, y: player.mesh.position.y, z: player.mesh.position.z, yaw: player.yaw });
  }
}

function updatePickups(dt) {
  const t = performance.now() * 0.001;
  for (const p of pickups) {
    if (!p.active && state.raceTime >= p.respawnAt) { p.active = true; p.group.visible = true; }
    if (p.active) { p.icon.rotation.y += dt * 2.4; p.icon.position.y = 1.7 + Math.sin(t * 3 + p.pos.x) * 0.18; }
  }
  for (const ring of pickupRings) {
    if (ring.t >= 1) continue;
    ring.t = Math.min(1, ring.t + dt / 0.45);
    const s = 1 + ring.t * 2.6;
    ring.mesh.scale.set(s, s, s);
    ring.mat.opacity = 0.9 * (1 - ring.t);
    if (ring.t >= 1) ring.mesh.visible = false;
  }
}

const _sortBuf = []; // reused standings buffer — sorting must not allocate per frame
function updateStandings() {
  _sortBuf.length = 0;
  for (const r of racers) _sortBuf.push(r);
  _sortBuf.sort((a, b) => {
    if (a.finished && b.finished) return a.finishTime - b.finishTime;
    if (a.finished) return -1; if (b.finished) return 1;
    return b.totalProgress - a.totalProgress;
  });
  for (let i = 0; i < _sortBuf.length; i++) _sortBuf[i].place = i + 1;
  return _sortBuf;
}

function updateCamera(dt) {
  if (!player) return;
  const p = player.mesh.position;
  if (state.raceState === 'menu') {
    if (state._editor) { // top-down builder view
      camera.position.set(0, 195, 0.01);
      camera.lookAt(0, 0, 0);
      return;
    }
    const t = performance.now() * 0.00012;
    const c = samples[0];
    camera.position.set(c.x + Math.sin(t) * 55, 20 + Math.sin(t * 2.3) * 4, c.z + Math.cos(t) * 55);
    camera.lookAt(c.x, 1.5, c.z);
    return;
  }
  // Driver view hides the local car (in-car POV); spectator hides it too.
  player.mesh.visible = !(state._spectator || camMode === 5);
  // Spectating: follow the chosen racer (Tab cycles) or the current leader.
  // Director cam (D): auto-cut every ~6 s to the closest battle on track.
  if (state._spectator && state._director && lastSnapshot && lastSnapshot.racers.length > 1) {
    const nowMs = performance.now();
    if (!state._directorNextAt || nowMs >= state._directorNextAt) {
      state._directorNextAt = nowMs + 6000;
      const byProg = [...lastSnapshot.racers].sort((a, b) => b.progress - a.progress);
      let target = byProg[0], bestGap = Infinity;
      for (let i = 0; i + 1 < byProg.length; i++) {
        const gap = byProg[i].progress - byProg[i + 1].progress;
        if (gap >= 0 && gap < bestGap) { bestGap = gap; target = byProg[i + 1]; } // trailing car of the closest pair
      }
      if (bestGap > 60) target = byProg[0]; // no battle close — stay with the leader
      if (target && target.id !== state._specTargetId) {
        state._specTargetId = target.id;
        showBanner('🎬 ' + (target.id === serverId ? 'You' : target.name), 1100);
      }
    }
  }
  if (state._spectator && lastSnapshot) {
    let leader = state._specTargetId ? lastSnapshot.racers.find(r => r.id === state._specTargetId) || null : null;
    if (!leader) for (const r of lastSnapshot.racers) if (!leader || r.progress > leader.progress) leader = r;
    const ent = leader && remoteCars.get(leader.id);
    if (ent) {
      const p = ent.grp.position, yaw = ent.grp.rotation.y;
      _v1.set(p.x - Math.sin(yaw) * 10, p.y + 4.5, p.z - Math.cos(yaw) * 10);
      camera.position.lerp(_v1, 1 - Math.exp(-4 * dt));
      _v2.set(p.x + Math.sin(yaw) * 6, p.y + 1.6, p.z + Math.cos(yaw) * 6);
      camera.lookAt(_v2);
      return;
    }
  }
  const fx = Math.sin(player.yaw), fz = Math.cos(player.yaw);
  let lerpRate = 5.5;
  if (camMode === 3) {
    // Hood cam: on the bonnet, tight follow so steering reads instantly.
    _v1.set(p.x + fx * 2.3, p.y + 1.25, p.z + fz * 2.3);
    _v2.set(p.x + fx * 14, p.y + 1.1, p.z + fz * 14);
    lerpRate = 18;
  } else if (camMode === 4) {
    // Top cam: high overhead (zoom scales height).
    _v1.set(p.x - fx * 4, p.y + 26 * camZoom, p.z - fz * 4);
    _v2.set(p.x + fx * 5, p.y, p.z + fz * 5);
    lerpRate = 6;
  } else if (camMode === 5) {
    // Driver cam: rigid in-car POV at eye height (own car hidden above).
    _v1.set(p.x + fx * 0.4, p.y + 1.32, p.z + fz * 0.4);
    _v2.set(p.x + fx * 12, p.y + 1.02, p.z + fz * 12);
    lerpRate = 60;
  } else {
    const baseDists = [[9.5, 3.6], [15, 6.5], [5.6, 2.0]][camMode];
    const portraitScale = camera.aspect < 1 ? Math.min(2, 0.95 / camera.aspect) : 1;
    const dists = [baseDists[0] * portraitScale * camZoom, baseDists[1] * (0.7 + 0.3 * portraitScale) * Math.sqrt(camZoom)];
    _v1.set(p.x - fx * dists[0], p.y + dists[1], p.z - fz * dists[0]);
    _v2.set(p.x + fx * 7, p.y + 1.4, p.z + fz * 7);
  }
  camera.position.lerp(_v1, 1 - Math.exp(-lerpRate * dt));
  // Impact shake (barrier/obstacle hits): decaying random offset
  if (state.shake > 0.01) {
    const s = state.shake * 0.3;
    camera.position.x += (Math.random() - 0.5) * s;
    camera.position.y += (Math.random() - 0.5) * s;
    camera.position.z += (Math.random() - 0.5) * s;
    state.shake *= Math.exp(-6 * dt);
  } else state.shake = 0;
  camera.lookAt(_v2);
  // Speed FOV kick while boosting
  const boostingNow = state.raceTime < player.fx.boostEnd && Math.abs(player.speedF) > 18;
  const targetFov = (camMode === 5 ? 78 : (camera.aspect < 1 ? 74 : 62)) + (boostingNow ? 7 : 0);
  if (Math.abs(camera.fov - targetFov) > 0.05) {
    camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 6);
    camera.updateProjectionMatrix();
  }
}

/* Photo mode: frozen world, HUD hidden (body.photo-mode CSS), slow auto-orbit
   around the car (drag to orbit, wheel to dolly), one-click PNG export. */
let photoYaw = 0, photoPitchUp = 2.4, photoDragging = false, photoLastX = 0, photoLastY = 0;
function enterPhoto() {
  state._photo = true;
  photoYaw = 0; photoPitchUp = 2.4;
  document.body.classList.add('photo-mode');
  el.pauseMenu.classList.add('hidden');
  el.photoBar.classList.remove('hidden');
}
function exitPhoto() {
  state._photo = false;
  document.body.classList.remove('photo-mode');
  el.photoBar.classList.add('hidden');
  // Only return to the pause menu if photo mode was entered from pause;
  // never resurrect it over a live race.
  if (state.raceState === 'paused') el.pauseMenu.classList.remove('hidden');
}
function updatePhotoCamera(dt) {
  if (!player) return;
  if (!photoDragging) photoYaw += dt * 0.22;
  const dist = 9 * camZoom;
  const yaw = player.yaw + Math.PI + photoYaw;
  const p = player.mesh.position;
  _v1.set(p.x + Math.sin(yaw) * dist, p.y + photoPitchUp * camZoom, p.z + Math.cos(yaw) * dist);
  camera.position.lerp(_v1, 1 - Math.exp(-8 * dt));
  _v2.set(p.x, p.y + 1.1, p.z);
  camera.lookAt(_v2);
}
function savePhotoPng() {
  renderer.render(scene, camera);
  renderer.domElement.toBlob(blob => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'frf-race-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    showBanner('📸 Photo saved', 1400);
  }, 'image/png');
}

/* Off-screen opponent arrows: pooled edge indicators for racers outside the
   camera frustum (or behind it), colored by car color with place number. */
const ARROW_POOL = 8;
let arrowEls = null, oppArrowCount = 0;
function ensureArrowEls() {
  if (arrowEls || !el.arrowLayer) return;
  arrowEls = [];
  for (let i = 0; i < ARROW_POOL; i++) {
    const d = document.createElement('div');
    d.className = 'opp-arrow';
    d.style.display = 'none';
    el.arrowLayer.appendChild(d);
    arrowEls.push(d);
  }
}
function showOppArrow(wx, wy, wz, color, place) {
  if (oppArrowCount >= ARROW_POOL) return;
  _v3.set(wx, wy + 1.2, wz).project(camera);
  let x = _v3.x, y = _v3.y;
  const behind = _v3.z > 1;
  if (behind) { x = -x; y = -y; }
  if (!behind && Math.abs(x) < 0.9 && Math.abs(y) < 0.85) return; // on screen
  let dx = x, dy = -y; // screen coords, y down
  if (Math.hypot(dx, dy) < 0.02) { dx = 0; dy = 1; } // directly behind → point down
  const s = 1 / Math.max(Math.abs(dx) / 0.92, Math.abs(dy) / 0.84, 1e-4);
  const px = (dx * s * 0.5 + 0.5) * window.innerWidth;
  const py = (0.5 - (-dy * s) * 0.5) * window.innerHeight;
  const d = arrowEls[oppArrowCount++];
  d.style.display = 'block';
  d.style.color = color || '#fff';
  d.style.transform = 'translate(' + px.toFixed(1) + 'px,' + py.toFixed(1) + 'px) rotate(' + (Math.atan2(dy, dx) * 57.2958).toFixed(1) + 'deg)';
  d.textContent = '➤' + (place || '');
}
function updateOpponentArrows() {
  ensureArrowEls();
  oppArrowCount = 0;
  if (!arrowEls || state.raceState !== 'racing') {
    if (arrowEls) for (const d of arrowEls) d.style.display = 'none';
    return;
  }
  if (state.online) {
    if (lastSnapshot) for (const r of lastSnapshot.racers) {
      if (r.id === serverId || r.finished) continue;
      const ent = remoteCars.get(r.id);
      if (ent) showOppArrow(ent.grp.position.x, ent.grp.position.y, ent.grp.position.z, ent.color, r.place);
    }
  } else {
    for (const r of racers) {
      if (r.isPlayer || r.finished || r.eliminated) continue;
      showOppArrow(r.mesh.position.x, r.mesh.position.y, r.mesh.position.z, r.def.color, r.place);
    }
  }
  for (let i = oppArrowCount; i < ARROW_POOL; i++) arrowEls[i].style.display = 'none';
}

let bannerTimer = null;
/* Red edge flash on barrier/obstacle impacts (snap in, slow fade out). */
let hitFlashTimer = null;
function hitFlash() {
  const f = el.hitFlash;
  if (!f) return;
  f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
  buzz('hit');
  clearTimeout(hitFlashTimer);
  hitFlashTimer = setTimeout(() => f.classList.remove('on'), 70);
}

function showBanner(txt, ms = 1200) {
  const b = el.banner;
  b.textContent = txt; b.classList.remove('hidden');
  b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); // restart CSS pop
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => b.classList.add('hidden'), ms);
}

/* HUD writes only when a value actually changes (text writes every frame
   force style/layout work). `hudCache` holds the last-written strings/flags. */
const hudCache = { place: -1, lap: '', time: '', cp: '', lapTime: '', elim: '', standings: '', standingsVisible: null, speed: -1, stunt: -1, boost: null, shield: null, grip: null, wrong: null, vignette: null, gateK: -1, fps: '', spec: '', specName: '', specVisible: null, dashVisible: null, dashTilt: 0 };
let fpsLastWrite = 0;
function updateHUD() {
  if (!player || state.raceState === 'menu') return;
  const place = player.place || 1;
  if (place !== hudCache.place) {
    hudCache.place = place;
    el.posBig.innerHTML = place + '<span class="pos-suffix">' + ORDINAL(place).slice(String(place).length) + '</span>';
    el.posBig.classList.remove('bump'); void el.posBig.offsetWidth; el.posBig.classList.add('bump');
  }
  const lap = clamp(Math.floor(player.totalProgress / trackLen) + 1, 1, getLaps());
  const lapTxt = lap + '/' + getLaps();
  if (lapTxt !== hudCache.lap) {
    const prevLap = parseInt(hudCache.lap, 10) || 1;
    hudCache.lap = lapTxt; el.lapTxt.textContent = lapTxt;
    if (lap > prevLap) { el.lapTxt.classList.remove('pop'); void el.lapTxt.offsetWidth; el.lapTxt.classList.add('pop'); }
  }
  const timeTxt = (state.mode === 'drift' || state.mode === 'pursuit') ? fmtTime(Math.max(0, (state.mode === 'pursuit' ? PURSUIT_HEAT_S : DRIFT_HEAT_S) - state.raceTime)) : fmtTime(state.raceTime + penaltySeconds);
  if (timeTxt !== hudCache.time) { hudCache.time = timeTxt; el.timeTxt.textContent = timeTxt; }
  const cpTxt = (Math.max(0, player.lastCpCount) % 8) + '/8';
  if (cpTxt !== hudCache.cp) { hudCache.cp = cpTxt; el.cpTxt.textContent = cpTxt; }
  if (state.mode === 'timetrial') {
    const lapElapsed = Math.max(0, state.raceTime - (player._lapStartTime || 0) + (penaltySeconds - (player._lapStartPenalty || 0)));
    const ltTxt = fmtTime(lapElapsed);
    if (ltTxt !== hudCache.lapTime) { hudCache.lapTime = ltTxt; el.lapTimeTxt.textContent = ltTxt; }
  }
  const speed = Math.round(Math.abs(player.speedF) * 3.6);
  if (speed !== hudCache.speed) {
    hudCache.speed = speed; el.speedTxt.textContent = speed;
    el.speedTxt.classList.toggle('hot', speed >= 110);
  }
  const stunt = state.mode === 'pursuit'
    ? '🏷 ' + (state.online && lastSnapshot ? ((lastSnapshot.racers[0] || {}).tags || 0) : (state._pursuitTags || 0)) + (state.online ? '' : '/' + Math.max(0, racers.length - 1))
    : state.mode === 'drift'
      ? Math.round(player.driftScore || 0) + ' ×' + (1 + Math.min(4, Math.floor((player.driftChainT || 0) / 2)))
      : Math.round(player.stuntScore);
  if (stunt !== hudCache.stunt) { hudCache.stunt = stunt; el.stuntTxt.textContent = stunt; }
  const t = state.raceTime;
  const boostOn = t < player.fx.boostEnd, shieldOn = t < player.fx.shieldEnd, gripOn = t < player.fx.handlingEnd;
  if (boostOn !== hudCache.boost) { hudCache.boost = boostOn; el.fxBoost.classList.toggle('hidden', !boostOn); }
  if (shieldOn !== hudCache.shield) { hudCache.shield = shieldOn; el.fxShield.classList.toggle('hidden', !shieldOn); }
  if (gripOn !== hudCache.grip) { hudCache.grip = gripOn; el.fxHandle.classList.toggle('hidden', !gripOn); }
  // Boost speed vignette (CSS box-shadow, GPU-cheap)
  const vignette = boostOn && Math.abs(player.speedF) > 18;
  if (vignette !== hudCache.vignette) { hudCache.vignette = vignette; el.boostFx.classList.toggle('on', vignette); }
  // Wrong way: moving backwards along track while fast on road
  const tanI = tangents[player.lastIdx];
  const along = player.vel.x * tanI.x + player.vel.z * tanI.z;
  const wrong = state.raceState === 'racing' && along < -4 && Math.abs(player.speedF) > 6;
  if (wrong !== hudCache.wrong) { hudCache.wrong = wrong; el.wrongWay.classList.toggle('hidden', !wrong); }
  // Checkpoint gate highlight: next gate glows/pulses
  const nextK = ((Math.floor(Math.max(0, player.totalProgress) / (trackLen / 8)) + 1) % 8);
  const pulse = 0.62 + 0.3 * Math.sin(performance.now() * 0.007);
  for (const g of checkpointGates) {
    if (g.k === nextK) { g.mat.opacity = pulse; if (hudCache.gateK !== nextK) g.mat.emissive.setHex(0x1a7a8a); }
    else { if (g.mat.opacity !== 0.22) g.mat.opacity = 0.22; if (hudCache.gateK === g.k) g.mat.emissive.setHex(0x0a4a55); }
  }
  hudCache.gateK = nextK;
  // Elimination countdown (seconds to next elimination tick)
  if (state.mode === 'elimination') {
    const simT = state.online && lastSnapshot ? (lastSnapshot.simTime || 0) : state.raceTime;
    const elimTxt = Math.ceil(20 - (simT % 20)) + 's';
    if (elimTxt !== hudCache.elim) { hudCache.elim = elimTxt; el.elimTxt.textContent = elimTxt; }
  }
  // Live standings tower (hidden in Time Trial: field is frozen/hidden)
  let standingsTxt = '';
  if (state.mode !== 'timetrial') {
    if (state.online && lastSnapshot) {
      const rows = [...lastSnapshot.racers].sort((a, b) => (a.place || 99) - (b.place || 99));
      const lead = rows[0];
      standingsTxt = rows.map(r => {
        const gap = r.id === (lead && lead.id) ? '' : ' +' + (((lead.progress - r.progress) / Math.max(8, r.speedF || 25))).toFixed(1) + 's';
        const cls = r.id === serverId ? ' class="st-me"' : (r.eliminated ? ' class="st-out"' : '');
        return '<div' + cls + '>' + (r.place || '?') + '. ' + escapeHtml(r.id === serverId ? 'You' : r.name) + (r.eliminated ? ' 💥' : gap) + '</div>';
      }).join('');
    } else if (!state.online) {
      const sorted = updateStandings();
      const leadP = sorted.length ? sorted[0].totalProgress : 0;
      standingsTxt = sorted.map(r => {
        const gap = r === sorted[0] ? '' : ' +' + (((leadP - r.totalProgress) / Math.max(8, r.speedF || r.def.skill || 25))).toFixed(1) + 's';
        const cls = r.isPlayer ? ' class="st-me"' : (r.eliminated ? ' class="st-out"' : '');
        return '<div' + cls + '>' + (r.place || '?') + '. ' + escapeHtml(r.def.name) + (r.eliminated ? ' 💥' : gap) + '</div>';
      }).join('');
    }
  }
  if (standingsTxt !== hudCache.standings) { hudCache.standings = standingsTxt; el.standingsBox.innerHTML = standingsTxt; }
  const showStandings = !!standingsTxt;
  if (showStandings !== hudCache.standingsVisible) { hudCache.standingsVisible = showStandings; el.standingsBox.classList.toggle('hidden', !showStandings); }
  // FPS counter (settings opt-in): write at most 4x/sec and only on change —
  // the rounded EMA barely moves frame-to-frame, so this costs ~nothing.
  if (settings.showFps && el.fpsTxt) {
    const nowMs = performance.now();
    if (nowMs - fpsLastWrite >= 250) {
      fpsLastWrite = nowMs;
      const fpsTxt = Math.round(quality.fpsEma) + ' FPS';
      if (fpsTxt !== hudCache.fps) { hudCache.fps = fpsTxt; el.fpsTxt.textContent = fpsTxt; }
    }
  }
  // Spectator telemetry: focused racer's live line (place/speed/progress/gap).
  const showSpec = !!(state._spectator && lastSnapshot && lastSnapshot.racers.length);
  if (showSpec !== hudCache.specVisible) { hudCache.specVisible = showSpec; if (el.specTelemetry) el.specTelemetry.classList.toggle('hidden', !showSpec); }
  if (showSpec && el.specStats) {
    const sr = lastSnapshot.racers.find(r => r.id === state._specTargetId) || lastSnapshot.racers.reduce((a, b) => (b.progress > a.progress ? b : a), lastSnapshot.racers[0]);
    const lead = lastSnapshot.racers.reduce((a, b) => (b.progress > a.progress ? b : a), lastSnapshot.racers[0]);
    const gapTxt = sr.id === lead.id ? 'LEADER' : '+' + (((lead.progress - sr.progress) / Math.max(8, sr.speedF || 25))).toFixed(1) + 's';
    const total = Math.max(1, getLaps() * trackLen);
    const specTxt = (sr.hunter ? '🚓 ' : '') + 'P' + (sr.place || '?') + ' · ' + Math.round(Math.abs(sr.speedF || 0) * 3.6) + ' km/h · ' + Math.round(Math.max(0, Math.min(100, sr.progress / total * 100))) + '% · ' + gapTxt + (sr.tagged ? ' · 🏷 tagged' : '');
    if (specTxt !== hudCache.spec) { hudCache.spec = specTxt; el.specStats.textContent = specTxt; }
    const nm = (sr.id === serverId ? 'You' : sr.name) + (state._director ? ' 🎬' : '');
    if (nm !== hudCache.specName) { hudCache.specName = nm; el.specName.textContent = nm; }
  }
  // Driver-view dashboard overlay (wheel emoji tilts with steering input).
  const showDash = camMode === 5 && !state._spectator && state.raceState !== 'menu';
  if (showDash !== hudCache.dashVisible) { hudCache.dashVisible = showDash; if (el.driverDash) el.driverDash.classList.toggle('hidden', !showDash); }
  if (showDash && el.driverWheel) {
    const tilt = (kb.left ? -28 : 0) + (kb.right ? 28 : 0);
    if (tilt !== hudCache.dashTilt) { hudCache.dashTilt = tilt; el.driverWheel.style.transform = 'rotate(' + tilt + 'deg)'; }
  }
}

/* The track outline never changes within a race — render it once per track
   to an offscreen canvas; per-redraw work is just the racer dots. */
let minimapBase = null;
let minimapView = null; // auto-fitted world bounds for the current track
function renderMinimapBase() {
  const cv = el.minimap; if (!cv) return;
  if (!minimapBase) { minimapBase = document.createElement('canvas'); minimapBase.width = cv.width; minimapBase.height = cv.height; }
  const g = minimapBase.getContext('2d'), W = cv.width, H = cv.height;
  g.clearRect(0, 0, W, H);
  // Fit the map to this track's actual bounds (with padding) instead of a
  // fixed ±140 m window — layouts use the full canvas on every circuit.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const s of samples) {
    if (s.x < minX) minX = s.x; if (s.x > maxX) maxX = s.x;
    if (s.z < minZ) minZ = s.z; if (s.z > maxZ) maxZ = s.z;
  }
  const pad = 18;
  minimapView = { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  const toX = x => (x - minimapView.minX) / (minimapView.maxX - minimapView.minX) * W;
  const toY = z => (z - minimapView.minZ) / (minimapView.maxZ - minimapView.minZ) * H;
  g.strokeStyle = 'rgba(255,255,255,0.8)'; g.lineWidth = 6; g.lineJoin = 'round'; g.beginPath();
  for (let i = 0; i <= SAMPLES; i += 6) {
    const s = samples[i % SAMPLES];
    if (i === 0) g.moveTo(toX(s.x), toY(s.z)); else g.lineTo(toX(s.x), toY(s.z));
  }
  g.closePath(); g.stroke();
  g.beginPath();
  g.fillStyle = '#ffd23f'; g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 2;
  g.arc(toX(samples[0].x), toY(samples[0].z), 5, 0, Math.PI * 2); g.fill(); g.stroke();
  drawTrackPreview();
}

/* Front-page track preview: same fitted outline on the menu canvas. */
function drawTrackPreview() {
  const cv = el.trackPreview;
  if (!cv || !minimapView || !samples) return;
  const g = cv.getContext('2d'), W = cv.width, H = cv.height;
  const v = minimapView;
  const toX = x => (x - v.minX) / (v.maxX - v.minX) * W;
  const toY = z => (z - v.minZ) / (v.maxZ - v.minZ) * H;
  g.clearRect(0, 0, W, H);
  g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = 7; g.lineJoin = 'round'; g.beginPath();
  for (let i = 0; i <= SAMPLES; i += 6) {
    const s = samples[i % SAMPLES];
    if (i === 0) g.moveTo(toX(s.x), toY(s.z)); else g.lineTo(toX(s.x), toY(s.z));
  }
  g.closePath(); g.stroke();
  g.beginPath();
  g.fillStyle = '#ffd23f'; g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 2;
  g.arc(toX(samples[0].x), toY(samples[0].z), 5, 0, Math.PI * 2); g.fill(); g.stroke();
  if (el.trackPreviewName) {
    const def = getTrackDef(state.trackId);
    el.trackPreviewName.textContent = (def ? def.name : state.trackId) + ' · ' + Math.round(trackLen) + ' m · ' + getLaps() + (getLaps() === 1 ? ' lap' : ' laps');
  }
}

function drawMinimap() {
  const cv = el.minimap, g = el.minimapCtx;
  const W = cv.width, H = cv.height;
  g.clearRect(0, 0, W, H);
  if (minimapBase) g.drawImage(minimapBase, 0, 0);
  const v = minimapView || { minX: -140, maxX: 140, minZ: -140, maxZ: 140 };
  const toX = x => (x - v.minX) / (v.maxX - v.minX) * W, toY = z => (z - v.minZ) / (v.maxZ - v.minZ) * H;
  for (const r of racers) {
    const p = r.mesh.position;
    const cx = toX(p.x), cy = toY(p.z);
    g.beginPath();
    g.fillStyle = '#' + r.def.color.toString(16).padStart(6, '0');
    g.arc(cx, cy, r.isPlayer ? 6 : 4.5, 0, Math.PI * 2); g.fill();
    if (r.isPlayer) {
      g.strokeStyle = '#fff'; g.lineWidth = 2.5; g.stroke();
      // Heading tick so your direction reads at a glance.
      g.beginPath();
      g.moveTo(cx, cy);
      g.lineTo(toX(p.x + Math.sin(r.yaw) * 11), toY(p.z + Math.cos(r.yaw) * 11));
      g.strokeStyle = '#fff'; g.lineWidth = 2.5; g.stroke();
    }
  }
}

/* ============================== Results ============================== */
function projectedResults() {
  if (state.mode === 'pursuit') {
    // Placements by survival score (mirrors server bands); timeMs inverse.
    if (state.online && lastSnapshot) {
      const rows = lastSnapshot.racers.map(r => {
        const score = r.hunter ? 150000 + (r.tags || 0) * 100 : r.tagged ? 45000 + r.progress * 0.01 : 200000 + r.progress;
        return {
          r: { def: { name: r.name, color: r.color }, isPlayer: r.id === serverId, stuntScore: 0 },
          score: Math.round(score),
          time: Math.max(1, (290000 - score) / 1000),
        };
      });
      rows.sort((a, b) => a.time - b.time);
      return rows;
    }
    const rows = racers.map(r => ({ r, score: Math.round(pursuitScoreLocal(r)), time: Math.max(1, (290000 - pursuitScoreLocal(r)) / 1000) }));
    rows.sort((a, b) => a.time - b.time);
    return rows;
  }
  if (state.mode === 'drift') {
    // Placements by score; timeMs mirrors the server (higher score = lower time).
    const rows = state.online && lastSnapshot
      ? lastSnapshot.racers.map(r => ({
          r: { def: { name: r.name, color: r.color }, isPlayer: r.id === serverId, stuntScore: r.driftScore || 0, driftScore: r.driftScore || 0 },
          time: Math.max(1, DRIFT_HEAT_S - (r.driftScore || 0) / 1000),
        }))
      : racers.map(r => ({ r, time: Math.max(1, DRIFT_HEAT_S - (r.driftScore || 0) / 1000) }));
    rows.sort((a, b) => a.time - b.time);
    return rows;
  }
  if (state.online && lastSnapshot) {
    // Authoritative rows straight from the race server snapshot
    const rows = lastSnapshot.racers.map(r => {
      const remain = Math.max(0, getLaps() * trackLen - r.progress);
      const time = r.finished ? r.finishTime : lastSnapshot.simTime + remain / Math.max(8, r.speedF || 25);
      return {
        r: { def: { name: r.name, color: r.color }, isPlayer: r.id === serverId, stuntScore: r.id === serverId ? (player ? player.stuntScore : 0) : 0 },
        time,
      };
    });
    rows.sort((a, b) => a.time - b.time);
    return rows;
  }
  const laps = getLaps();
  const rows = racers.map(r => {
    let time = r.finishTime;
    if (!r.finished) {
      const remain = Math.max(0, laps * trackLen - r.totalProgress);
      time = state.raceTime + penaltySeconds * (r.isPlayer ? 1 : 0) + remain / Math.max(8, r.speedF || r.def.skill || 25);
    }
    return { r, time: r.isPlayer ? time : time };
  });
  rows.sort((a, b) => a.time - b.time);
  return rows;
}

function onPlayerFinish() {
  if (state.raceState === 'finished') return; // local prediction and server event can both fire
  state.raceState = 'finished';
  buzz('finish');
  if (!state.online) {
    // Offline best tracking (Time Trial + offline races): on a new best,
    // save the time and the ghost recording for next time.
    const t = state.raceTime + penaltySeconds;
    const key = state.mode === 'timetrial'
      ? 'frf_best_' + state.trackId + '_' + getLaps()
      : 'frf_best_' + state.mode + '_' + state.trackId + '_' + getLaps();
    const prev = parseFloat(localStorage.getItem(key) || '0');
    if (!prev || t < prev) {
      try { localStorage.setItem(key, String(t)); } catch (e) {}
      try { localStorage.setItem(ghostKeyFor(state.mode), JSON.stringify(ttRecording)); } catch (e) { /* quota — best time still saved */ }
      showBanner('🏆 NEW BEST TIME!', 1600);
    }
  }
  if (player) spawnConfetti(player.mesh.position.x, player.mesh.position.y + 1.5, player.mesh.position.z);
  if (engineGain) engineGain.gain.value = 0;
  if (state._daily) {
    try { localStorage.setItem('frf_daily_' + state._daily, '1'); } catch (e) {}
    state._daily = null;
    renderDaily();
  }
  beep(880, 0.15, 0.15); setTimeout(() => beep(1174, 0.2, 0.15), 140);
  setTimeout(showResults, 900);
}

function showResults() {
  const rows = projectedResults();
  const myIdx = rows.findIndex(x => x.r.isPlayer);
  const myTime = rows[myIdx] ? rows[myIdx].time : state.raceTime + penaltySeconds;
  $('resultsTitle').textContent = myIdx === 0 ? '🏆 YOU WIN!' : 'RACE COMPLETE — ' + ORDINAL(myIdx + 1).toUpperCase();
  $('resultsSummary').textContent =
    'Finished ' + ORDINAL(myIdx + 1) + ' in ' + fmtTime(myTime) +
    (penaltySeconds > 0 ? '  (+' + penaltySeconds + 's penalties)' : '') +
    (state.mode === 'stunt' ? '  ·  Stunt score: ' + Math.round(player.stuntScore) : '') +
    (state.mode === 'timetrial' ? '  ·  Best ' + fmtTime(parseFloat(localStorage.getItem('frf_best_' + state.trackId + '_' + getLaps()) || '0') || Infinity) + '  ·  Best lap ' + fmtTime(parseFloat(localStorage.getItem('frf_bestlap_' + state.trackId + '_' + getLaps()) || '0') || Infinity) : '');
  const tb = el.resultsBody;
  tb.innerHTML = '';
  rows.forEach((row, i) => {
    const tr = document.createElement('tr');
    if (row.r.isPlayer) tr.className = 'me';
    const gap = i === 0 ? '—' : '+' + (row.time - rows[0].time).toFixed(1) + 's';
    tr.innerHTML = '<td>' + (i + 1) + '</td><td>' + escapeHtml(row.r.def.name) + '</td>' +
      '<td><span class="car-dot" style="background:#' + row.r.def.color.toString(16).padStart(6, '0') + '"></span>' + gap + '</td>' +
      '<td>' + fmtTime(row.time) + '</td><td>' + ((state.mode === 'stunt' || state.mode === 'drift') ? Math.round(row.r.stuntScore || row.r.driftScore || (row.r.isPlayer ? player.stuntScore : 0)) : state.mode === 'pursuit' ? Math.round(row.score || 0) : '—') + '</td>';
    tb.appendChild(tr);
  });
  el.results.classList.remove('hidden');
  if (myIdx === 0) [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => beep(f, 0.22, 0.13, 'triangle'), i * 110));
  else [440, 554].forEach((f, i) => setTimeout(() => beep(f, 0.16, 0.1, 'triangle'), i * 110));
  careerAward(rows); // offline career races award season points here
  cupAward(rows); // offline cup heats award bracket points here
  const showRematch = state.online && state.session && state.session.raceId && state.mode !== 'timetrial';
  el.rematchBtn.classList.toggle('hidden', !showRematch);
  el.rematchBtn.disabled = false;
  el.rematchBtn.textContent = '🔁 REMATCH';
  el.rematchStatus.textContent = showRematch ? 'Rematch with the same field — vote when ready.' : '';
  submitResult(rows, myTime);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ============================== Online layer (HTTP API) ==============================
   Flow: guest auth -> matchmaking ticket -> lobby -> race (realtime sim) -> results.
   If the API server isn't running, the game falls back to a local practice lobby
   with the exact same 8-driver field, so it is always playable. */
let currentDefs = null;
const PROD_API_BASE = 'https://frf-race.vercel.app';
const PROD_RACE_WS_URL = 'wss://his-sessions-choice-thereby.trycloudflare.com/race'; // hosted race server (Cloudflare tunnel → local Node); update if the tunnel restarts
function apiBase() {
  const saved = (localStorage.getItem('frf_api_url') || '').replace(/\/+$/, '');
  if (saved) return saved;
  const h = location.hostname;
  // Served by the Node API itself (local dev origin) → same-origin.
  if ((h === 'localhost' || h === '127.0.0.1') && location.port) return location.origin;
  if (h === 'frf-race.vercel.app') return location.origin;
  // file:// or any other static host → production API (no local server needed).
  return PROD_API_BASE;
}
async function refreshToken() {
  try {
    const tok = localStorage.getItem('frf_token');
    if (!tok) return null;
    const r = await fetch(apiBase() + '/api/v1/auth/refresh', { method: 'POST', headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) return null;
    const j = await r.json();
    if (j && j.token) { localStorage.setItem('frf_token', j.token); return j.token; }
  } catch (e) { /* offline — caller keeps the old token */ }
  return null;
}

async function apiFetch(path, opts = {}, timeoutMs = 6000, retried = false) { // 6s: cold-start SW/first-load latency can exceed 2.5s; dead APIs still fail instantly (conn refused)
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  // Guest bearer token (stored at sign-in) — the API requires it on
  // everything except auth/health/metrics. Guest-grade credential only.
  // On 401 (e.g. an expired JWT) refresh once and retry transparently.
  const tok = localStorage.getItem('frf_token');
  try {
    const res = await fetch(apiBase() + path, { ...opts, signal: ctl.signal, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(opts.headers || {}) } });
    if (res.status === 401 && !retried && !path.startsWith('/api/v1/auth/') && (await refreshToken())) {
      return apiFetch(path, opts, timeoutMs, true);
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } catch (e) {
    // Cold first-load fetches (SW startup / slow device) can blow the budget
    // on auth paths — retry those once; other paths keep strict timeouts.
    if (e && e.name === 'AbortError' && !retried && path.startsWith('/api/v1/auth/')) return apiFetch(path, opts, timeoutMs, true);
    throw e;
  } finally { clearTimeout(to); }
}

/** Poll a ticket until matched, then set up session+field from its lobby.
 *  Shared by FIND RACE and party joins. Throws on timeout. */
async function raceFromTicket(playerId, ticketId, setStatus) {
  let matched = null;
  for (let i = 0; i < 44 && !matched; i++) {
    await new Promise(r => setTimeout(r, 450));
    const t = await apiFetch('/api/v1/matchmaking/tickets/' + ticketId);
    if (t.status === 'matched') matched = t;
  }
  if (!matched) throw new Error('timeout');
  const lobby = await apiFetch('/api/v1/lobbies/' + matched.lobbyId);
  state.session = {
    playerId, raceId: matched.raceId, lobbyId: matched.lobbyId,
    laps: matched.laps || null, trackId: matched.trackId || lobby.trackId || null,
    trackPoints: lobby.trackPoints || null,
    tickRate: (matched.server && matched.server.tickRate) || 30,
    wsUrl: (matched.server && matched.server.host) || null, // race host from our ticket — pin the socket to that instance
  };
  if (state.session.trackId === 'custom' && lobby.trackPoints) {
    // Adopt the room's custom geometry locally so switchTrack can build it.
    customTrackDef = { id: 'custom', name: lobby.trackName || 'Custom Track', palette: { ...TRACK_DEFS[0].palette }, points: lobby.trackPoints };
    if (el.customTrackOpt) { el.customTrackOpt.hidden = false; el.customTrackOpt.textContent = '🛠 ' + customTrackDef.name; }
  }
  currentDefs = lobby.racers.map(r => ({
    name: r.displayName, color: parseInt(r.color.replace('#', ''), 16),
    isPlayer: r.playerId === playerId, skill: r.skill || 27, lane: r.lane, phase: Math.random() * 6,
    decal: r.decal || 'none', accent: r.accent || '#ffd23f', car: r.car === 'muscle' ? 'muscle' : 'sport',
  }));
  // Server decides order; guarantee player present. Keep lobby order = grid slots.
  if (!currentDefs.some(d => d.isPlayer)) currentDefs[0] = { name: state.playerName, color: state.playerColor, isPlayer: true, skill: 0, lane: -2.8, decal: garage.decal, accent: garage.accent, car: garage.car };
  state.session.slot = Math.max(0, currentDefs.findIndex(d => d.isPlayer));
  if (state.session.trackId && state.session.trackId !== state.trackId) {
    $('trackSelect').value = state.session.trackId;
    switchTrack(state.session.trackId);
  }
  if (setStatus) setStatus('Lobby ' + matched.lobbyId + ' · race server ' + (matched.server ? matched.server.host : 'local') + ' @ ' + state.session.tickRate + ' ticks/s. Starting…');
  renderLobby(currentDefs);
  return matched;
}

async function findRaceOnline() {
  const btn = $('findRaceBtn'), status = $('onlineStatus');
  btn.disabled = true;
  state.session = null; // fresh matchmaking for this race
  state._spectator = false;
  const setStatus = s => { status.textContent = s; };
  try {
    setStatus('Signing in…');
    let playerId = localStorage.getItem('frf_playerId');
    // Persistent identity: reuse the stored guest when its token still
    // validates (profile/history accumulate across sessions); sync any
    // menu name/color edits to the server record. Otherwise sign in fresh.
    let reused = false;
    const hadStoredIdentity = !!(playerId && localStorage.getItem('frf_token'));
    let identityDead = false; // server positively rejected the stored identity (401/404/mismatch)
    if (hadStoredIdentity) {
      // Transient failures (timeout/5xx/network blip) must NOT downgrade a
      // signed-in account to a fresh guest: retry first, and only replace
      // the stored identity when the server definitively rejects it.
      for (let attempt = 0; attempt < 3 && !reused && !identityDead; attempt++) {
        try {
          const prof = await apiFetch('/api/v1/players/' + playerId + '/profile');
          if (prof && prof.playerId === playerId) {
            reused = true;
            const myColor = '#' + state.playerColor.toString(16).padStart(6, '0');
            if (prof.displayName !== state.playerName || String(prof.color || '').toLowerCase() !== myColor) {
              try { await apiFetch('/api/v1/players/' + playerId + '/profile', { method: 'PATCH', body: JSON.stringify({ displayName: state.playerName, color: myColor }) }); } catch (e2) { /* cosmetic only */ }
            }
          } else {
            identityDead = true;
          }
        } catch (e) {
          const msg = String((e && e.message) || '');
          if (msg === 'HTTP 401' || msg === 'HTTP 404') identityDead = true;
          else if (attempt < 2) await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
        }
      }
    }
    // Replace the stored identity only when there is none or the server
    // definitively rejected it. On transient failure keep playerId/token/
    // account flag untouched and proceed — ticket creation below surfaces
    // any real auth problem through the offline-lobby catch.
    if (!reused && (!hadStoredIdentity || identityDead)) {
      try {
        const auth = await apiFetch('/api/v1/auth/guest', {
          method: 'POST',
          body: JSON.stringify({ displayName: state.playerName, color: '#' + state.playerColor.toString(16).padStart(6, '0') }),
        });
        playerId = auth.playerId;
        localStorage.setItem('frf_playerId', playerId);
        if (auth.token) localStorage.setItem('frf_token', auth.token);
        localStorage.removeItem('frf_account'); // fresh guest identity is not an account
      } catch (e) { throw new Error('noserver'); }
    }
    refreshProfile().catch(() => {});

    setStatus('Searching for a race in region "' + $('regionSelect').value + '"…');
    const ticket = await apiFetch('/api/v1/matchmaking/tickets', {
      method: 'POST',
      body: JSON.stringify({ playerId, region: $('regionSelect').value, mode: state.mode, laps: getLaps(), trackId: state.trackId, weather: state.weather, displayName: state.playerName, color: '#' + state.playerColor.toString(16).padStart(6, '0'), ...(state._roomCode ? { code: state._roomCode } : {}), ...(state.trackId === 'custom' && customTrackDef ? { trackPoints: customTrackDef.points, trackName: customTrackDef.name } : {}) }),
    });
    await raceFromTicket(playerId, ticket.ticketId, setStatus);

    btn.disabled = false;
    return true;
  } catch (e) {
    btn.disabled = false;
    setStatus('API server unreachable — running an offline practice lobby with 7 rivals.' + ((location.hostname === 'localhost' || location.hostname === '127.0.0.1') ? ' (Start it with: node server/server.js)' : ''));
    currentDefs = defaultDefs();
    renderLobby(currentDefs);
    return false;
  }
}

async function submitResult(rows, myTime) {
  const note = $('resultSaved');
  const record = {
    placements: rows.map((x, i) => ({ playerName: x.r.def.name, position: i + 1, timeMs: Math.round(x.time * 1000), color: '#' + x.r.def.color.toString(16).padStart(6, '0') })),
    playerPosition: rows.findIndex(x => x.r.isPlayer) + 1,
    durationMs: Math.round(myTime * 1000),
    mode: state.mode, laps: getLaps(), penaltySeconds, trackId: state.trackId,
    stuntScore: Math.round(state.mode === 'drift' ? (player ? player.driftScore || 0 : 0) : (player ? player.stuntScore : 0)),
  };
  // Save to the profile whenever we have an identity — including offline
  // races (the API accepts vetted unverified submissions under any raceId).
  // Only a truly identity-less local race (fresh guest Time Trial) stays local-only.
  const storedPid = localStorage.getItem('frf_playerId');
  const hasIdentity = !!(storedPid && localStorage.getItem('frf_token'));
  const sessionRaceId = state.session && state.session.raceId ? (state.session.resultRaceId || state.session.raceId) : null;
  const raceIdForPost = sessionRaceId || (hasIdentity ? 'offline_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10) : null);
  const submitPlayerId = (state.session && state.session.playerId) || storedPid;
  if (raceIdForPost && submitPlayerId) {
    try {
      await apiFetch('/api/v1/races/' + raceIdForPost + '/results', {
        method: 'POST',
        body: JSON.stringify({ ...record, playerId: submitPlayerId }),
      });
      note.textContent = '✔ Result saved to your profile.';
      saveLocalHistory(record);
      refreshProfile().catch(() => {});
      return;
    } catch (e) { /* fall through to local */ }
  }
  saveLocalHistory(record);
  note.textContent = hasIdentity
    ? '✔ Result saved locally (server unreachable — not synced).'
    : '✔ Result saved locally (sign in to save results to your profile).';
}

function saveLocalHistory(record) {
  try {
    const h = JSON.parse(localStorage.getItem('frf_history') || '[]');
    h.unshift({ at: new Date().toISOString(), mode: record.mode, laps: record.laps, position: record.playerPosition, durationMs: record.durationMs });
    localStorage.setItem('frf_history', JSON.stringify(h.slice(0, 20)));
  } catch (e) {}
}

async function authWithPassword(mode) {
  const email = el.loginEmail.value.trim();
  const password = el.loginPass.value;
  if (!email || !password) { showBanner('Enter email + password', 1400); return; }
  try {
    const body = mode === 'register'
      ? { email, password, displayName: state.playerName, color: '#' + state.playerColor.toString(16).padStart(6, '0') }
      : { email, password };
    const auth = await apiFetch('/api/v1/auth/' + mode, { method: 'POST', body: JSON.stringify(body) });
    localStorage.setItem('frf_playerId', auth.playerId);
    if (auth.token) localStorage.setItem('frf_token', auth.token);
    localStorage.setItem('frf_account', '1');
    el.loginPass.value = '';
    if (auth.profile && auth.profile.displayName) {
      state.playerName = auth.profile.displayName;
      $('nameInput').value = state.playerName;
    }
    currentDefs = defaultDefs(); renderLobby(currentDefs);
    refreshProfile().catch(() => {});
    showBanner(mode === 'register' ? '✔ Account created' : '✔ Signed in', 1600);
  } catch (e) {
    // A timed-out first register attempt may have created the account anyway
    // (apiFetch retries auth paths once) — 409 on retry means: just sign in.
    if (mode === 'register' && e && e.message === 'HTTP 409') {
      try {
        const auth = await apiFetch('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
        localStorage.setItem('frf_playerId', auth.playerId);
        if (auth.token) localStorage.setItem('frf_token', auth.token);
        localStorage.setItem('frf_account', '1');
        el.loginPass.value = '';
        if (auth.profile && auth.profile.displayName) {
          state.playerName = auth.profile.displayName;
          $('nameInput').value = state.playerName;
        }
        currentDefs = defaultDefs(); renderLobby(currentDefs);
        refreshProfile().catch(() => {});
        showBanner('✔ Signed in', 1600);
        return;
      } catch (e2) { /* fall through to the generic banner */ }
    }
    showBanner(mode === 'register' ? '⚠ Register failed (email taken or weak password)' : '⚠ Sign-in failed (check email/password)', 2000);
  }
}

async function refreshProfile() {
  const box = el.profileBox;
  if (!box) return;
  const playerId = localStorage.getItem('frf_playerId');
  if (!playerId || !localStorage.getItem('frf_token')) { box.classList.add('hidden'); return; }
  try {
    const prof = await apiFetch('/api/v1/players/' + playerId + '/profile');
    myProfile = prof;
    if (prof.email) localStorage.setItem('frf_account', '1'); else localStorage.removeItem('frf_account');
    if (prof.decal) garage.decal = prof.decal;
    if (prof.accent) garage.accent = prof.accent;
    if (prof.car && CAR_BODIES.some(b => b.id === prof.car)) garage.car = prof.car;
    box.textContent = '🏎 ' + prof.displayName + ' · ' + rankForLevel(prof.level || 1) + ' · Lv ' + (prof.level || 1) + ' · Races ' + (prof.races || 0) + ' · Wins ' + (prof.wins || 0);
    box.classList.remove('hidden');
  } catch (e) { box.classList.add('hidden'); }
}

let boardPage = 0, boardCount = 0;
let boardSince = ''; // '', '7d', '30d' — persisted below
try { boardSince = localStorage.getItem('frf_board_period') || ''; } catch (e) { boardSince = ''; }
const BOARD_PAGE_SIZE = 5;
async function showLeaderboard() {
  const box = el.boardBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  boardPage = 0;
  await loadBoardPage();
}
async function loadBoardPage() {
  const box = el.boardBox;
  const trackName = (TRACK_DEFS.find(t => t.id === state.trackId) || {}).name || state.trackId;
  try {
    const lb = await apiFetch('/api/v1/leaderboard?trackId=' + encodeURIComponent(state.trackId) + '&limit=' + BOARD_PAGE_SIZE + '&offset=' + (boardPage * BOARD_PAGE_SIZE) + (boardSince ? '&since=' + boardSince : ''));
    const myId = localStorage.getItem('frf_playerId');
    const entries = lb.entries || [];
    boardCount = entries.length;
    box.innerHTML = '<b>🏆 ' + escapeHtml(trackName) + ' — best times</b> <select id="boardPeriod" style="float:right"><option value=""' + (!boardSince ? ' selected' : '') + '>All time</option><option value="7d"' + (boardSince === '7d' ? ' selected' : '') + '>Last 7d</option><option value="30d"' + (boardSince === '30d' ? ' selected' : '') + '>Last 30d</option></select><br>' + (entries.length
      ? '<table>' + entries.map((e, i) => '<tr class="' + (e.playerId === myId ? 'lb-me' : '') + '"><td>' + (boardPage * BOARD_PAGE_SIZE + i + 1) + '.</td><td>' + escapeHtml(e.displayName) + (e.rank ? ' · ' + escapeHtml(e.rank) : '') + '</td><td>' + fmtTime(e.timeMs / 1000) + '</td></tr>').join('') + '</table>'
      : 'No timed races on this track yet — be the first!')
      + '<div style="margin-top:6px"><button id="boardPrev" class="link-btn">◀ Prev</button> Page ' + (boardPage + 1) + ' <button id="boardNext" class="link-btn">Next ▶</button></div>';
  } catch (e) {
    box.innerHTML = '<b>🏆 ' + escapeHtml(trackName) + '</b><br>Leaderboard unavailable (API offline).';
  }
}

/* Achievement display metadata — keep ids/names in sync with
   ACHIEVEMENTS in server/store.js (server owns evaluation). */
const ACH_DEFS = [
  { id: 'first-win', name: 'First Victory', desc: 'Win a race' },
  { id: 'ten-wins', name: 'Winner ×10', desc: 'Win 10 races' },
  { id: 'fifty-races', name: 'Getting Warmed Up', desc: 'Finish 50 races' },
  { id: 'hundred-races', name: 'Seasoned Racer', desc: 'Finish 100 races' },
  { id: 'level-5', name: 'Rising Star', desc: 'Reach level 5' },
  { id: 'level-10', name: 'Veteran', desc: 'Reach level 10' },
  { id: 'all-tracks', name: 'Grand Tourer', desc: 'Record a result on every track' },
  { id: 'all-modes', name: 'Versatile', desc: 'Record results in 4+ different modes' },
  { id: 'podium-5', name: 'Podium Regular', desc: 'Finish on the podium 5 times' },
  { id: 'stunt-1000', name: 'Stunt Machine', desc: 'Score 1,000+ stunt points in one race' },
];
async function submitFeedback() {
  const message = el.feedbackMessage.value.trim();
  if (!message) { el.feedbackStatus.textContent = 'Write a message first.'; return; }
  el.feedbackSubmit.disabled = true;
  try {
    const rating = el.feedbackRating.value ? parseInt(el.feedbackRating.value, 10) : null;
    await apiFetch('/api/v1/feedback', {
      method: 'POST',
      body: JSON.stringify({ category: el.feedbackCategory.value, rating, message }),
    });
    el.feedbackMessage.value = '';
    el.feedbackStatus.textContent = '✔ Thanks — feedback sent!';
  } catch (e) {
    el.feedbackStatus.textContent = '⚠ Could not send (API offline, or sign in first?)';
  } finally {
    el.feedbackSubmit.disabled = false;
  }
}

async function showStats() {
  const box = el.statsBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  const playerId = localStorage.getItem('frf_playerId');
  if (!playerId || !localStorage.getItem('frf_token')) {
    box.innerHTML = '<b>📊 My stats</b><br>Sign in by starting any race first.';
    return;
  }
  try {
    const prof = await apiFetch('/api/v1/players/' + playerId + '/profile');
    const xp = prof.xp || 0;
    const level = prof.level || Math.min(50, Math.floor(Math.sqrt(xp / 100)) + 1);
    const cur = (level - 1) * (level - 1) * 100, next = level * level * 100;
    const pct = level >= 50 ? 100 : Math.max(0, Math.min(100, Math.round((xp - cur) / Math.max(1, next - cur) * 100)));
    const winPct = prof.races ? Math.round((prof.wins || 0) / prof.races * 100) : 0;
    const bestRows = await Promise.all(TRACK_DEFS.map(async t => {
      let mine = null;
      try {
        const lb = await apiFetch('/api/v1/leaderboard?trackId=' + t.id + '&limit=50');
        mine = (lb.entries || []).find(e => e.playerId === playerId) || null;
      } catch (e) { /* offline track row shows — */ }
      return '<tr><td>' + escapeHtml(t.name) + '</td><td>' + (mine ? fmtTime(mine.timeMs / 1000) : '—') + '</td></tr>';
    }));
    const bests = bestRows.join('');
    const have = new Set(prof.achievements || []);
    const grid = ACH_DEFS.map(a => '<div class="ach-item ' + (have.has(a.id) ? 'ach-on' : 'ach-off') + '">' + (have.has(a.id) ? '🏆' : '🔒') + ' <b>' + escapeHtml(a.name) + '</b><br><small>' + escapeHtml(a.desc) + '</small></div>').join('');
    box.innerHTML = '<b>📊 ' + escapeHtml(prof.displayName || 'Racer') + '</b> · ' + rankForLevel(level) + ' · Level ' + level + '<br>'
      + '<div class="xp-bar"><div class="xp-fill" style="width:' + pct + '%"></div></div>'
      + '<small>' + xp + ' XP · ' + pct + '% to level ' + (level + 1) + '</small><br>'
      + '🏁 Races ' + (prof.races || 0) + ' · Wins ' + (prof.wins || 0) + ' (' + winPct + '%)<br>'
      + '<b>Best times</b><table>' + bests + '</table>'
      + '<b>Achievements</b> (' + have.size + '/' + ACH_DEFS.length + ')<div class="ach-grid">' + grid + '</div>';
  } catch (e) {
    box.innerHTML = '<b>📊 My stats</b><br>Unavailable (API offline).';
  }
}
async function showGarage() {
  const box = el.garageBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  refreshProfile().then(() => renderGarage()).catch(() => renderGarage());
  renderGarage();
}
function renderGarage() {
  const box = el.garageBox;
  if (!box) return;
  const lv = myLevel();
  const decals = DECAL_DEFS.map(d => {
    const locked = lv < d.level;
    return '<button class="link-btn garage-decal' + (garage.decal === d.id ? ' garage-sel' : '') + '" data-decal="' + d.id + '"' + (locked ? ' disabled' : '') + '>' + (locked ? '🔒 ' : '') + escapeHtml(d.name) + (locked ? ' · Lv ' + d.level : '') + '</button>';
  }).join(' ');
  const accents = ACCENT_DEFS.map(a => {
    const locked = lv < a.level;
    return '<button class="garage-accent' + (garage.accent === a.color ? ' garage-sel' : '') + '" data-accent="' + a.color + '"' + (locked ? ' disabled' : '') + ' style="background:' + a.color + '" title="' + (locked ? 'Unlocks at level ' + a.level : a.color) + '">' + (locked ? '🔒' : '') + '</button>';
  }).join(' ');
  const bodies = CAR_BODIES.map(b => {
    const locked = lv < b.level;
    return '<button class="link-btn garage-decal' + (garage.car === b.id ? ' garage-sel' : '') + '" data-car="' + b.id + '"' + (locked ? ' disabled' : '') + '>' + (locked ? '🔒 ' : '') + escapeHtml(b.name) + (locked ? ' · Lv ' + b.level : '') + '</button>';
  }).join(' ');
  box.innerHTML = '<b>🚗 Garage</b> · Level ' + lv + '<br><small>Body:</small><br>' + bodies + '<br><small>Decal:</small><br>' + decals + '<br><small>Accent:</small><br>' + accents + '<br><small>Applies from your next race.</small>';
}
async function pickGarage(kind, value) {
  if (kind === 'decal') {
    const d = DECAL_DEFS.find(x => x.id === value);
    if (!d || myLevel() < d.level) { showBanner('🔒 Unlocks at level ' + (d ? d.level : '?'), 1400); return; }
    garage.decal = value;
  } else if (kind === 'car') {
    const b = CAR_BODIES.find(x => x.id === value);
    if (!b) return;
    if (myLevel() < b.level) { showBanner('🔒 Unlocks at level ' + b.level, 1400); return; }
    garage.car = value;
  } else {
    const a = ACCENT_DEFS.find(x => x.color === value);
    if (!a || myLevel() < a.level) { showBanner('🔒 Unlocks at level ' + (a ? a.level : '?'), 1400); return; }
    garage.accent = value;
  }
  saveGarageLocal();
  renderGarage();
  const playerId = localStorage.getItem('frf_playerId');
  if (playerId && localStorage.getItem('frf_token')) {
    try { await apiFetch('/api/v1/players/' + playerId + '/profile', { method: 'PATCH', body: JSON.stringify({ decal: garage.decal, accent: garage.accent, car: garage.car }) }); } catch (e) { /* local choice still applies offline */ }
  }
}

/* Party queue: create/join by code; the leader queues everyone together. */
let partyTimer = null, partyJoinedTicket = null;
function partyMe() {
  const playerId = localStorage.getItem('frf_playerId');
  if (!playerId || !localStorage.getItem('frf_token')) { showBanner('Start any race once to sign in first', 1800); return null; }
  return playerId;
}
function stopPartyPoll() { if (partyTimer) { clearInterval(partyTimer); partyTimer = null; } }
async function fetchMyParty() {
  const partyId = localStorage.getItem('frf_party');
  if (!partyId) return null;
  try { return await apiFetch('/api/v1/parties/' + partyId); }
  catch (e) { localStorage.removeItem('frf_party'); return null; }
}
/* Racing clubs: persistent crews with a 2-4 letter tag and a shared board. */
function myClubId() { try { return localStorage.getItem('frf_club_id'); } catch (e) { return null; } }
function setMyClubId(id) { try { id ? localStorage.setItem('frf_club_id', id) : localStorage.removeItem('frf_club_id'); } catch (e) {} }
function clubStatus(msg) { if (el.clubStatus) el.clubStatus.textContent = msg; }
async function showClubs() {
  el.clubsBox.classList.toggle('hidden');
  if (el.clubsBox.classList.contains('hidden')) return;
  await renderClubs();
}
async function renderClubs() {
  const info = el.clubInfo;
  if (!info) return;
  const myId = localStorage.getItem('frf_playerId');
  if (!myId || !localStorage.getItem('frf_token')) { info.textContent = 'Sign in (race once) to use clubs.'; return; }
  try {
    const saved = myClubId();
    if (saved) {
      try {
        const { club } = await apiFetch('/api/v1/clubs/' + saved);
        info.innerHTML = '<b>[' + escapeHtml(club.tag) + '] ' + escapeHtml(club.name) + '</b> · ' +
          club.members.map(m => (m.isLeader ? '👑 ' : '') + escapeHtml(m.displayName)).join(', ') +
          ' <button class="link-btn" data-club-leave="' + club.id + '">Leave</button>';
        return;
      } catch (e) { setMyClubId(null); } // stale/deleted club — fall through to browse
    }
    const { clubs = [] } = await apiFetch('/api/v1/clubs');
    info.innerHTML = clubs.length
      ? clubs.map(c => '<div class="watch-row" data-club-join="' + c.id + '">[' + escapeHtml(c.tag) + '] ' + escapeHtml(c.name) + ' · ' + c.memberCount + ' members</div>').join('')
      : '<small>No clubs yet — create the first one!</small>';
  } catch (e) {
    info.textContent = 'Clubs unavailable (API offline).';
  }
}
async function createClubUI() {
  const myId = localStorage.getItem('frf_playerId');
  if (!myId || !localStorage.getItem('frf_token')) { clubStatus('Race once to sign in first.'); return; }
  try {
    const { club } = await apiFetch('/api/v1/clubs', {
      method: 'POST',
      body: JSON.stringify({ name: el.clubNameInput.value.trim(), tag: el.clubTagInput.value.trim() }),
    });
    setMyClubId(club.id);
    clubStatus('✔ Club [' + club.tag + '] created!');
    await renderClubs();
  } catch (e) { clubStatus('⚠ Could not create (tag taken or invalid?).'); }
}
async function joinClubByTagUI() {
  const tag = el.clubJoinTagInput.value.trim().toUpperCase();
  if (!tag) { clubStatus('Enter a club tag first.'); return; }
  try {
    const { club: found } = await apiFetch('/api/v1/clubs?tag=' + encodeURIComponent(tag));
    await joinClubById(found.id);
  } catch (e) { clubStatus('⚠ No club with tag ' + tag + '.'); }
}
async function joinClubById(clubId) {
  try {
    const { club } = await apiFetch('/api/v1/clubs/' + clubId + '/join', { method: 'POST', body: '{}' });
    setMyClubId(club.id);
    clubStatus('✔ Joined [' + club.tag + '] ' + club.name + '!');
    await renderClubs();
  } catch (e) { clubStatus('⚠ Could not join club.'); }
}
async function leaveClubUI(clubId) {
  try {
    await apiFetch('/api/v1/clubs/' + clubId + '/leave', { method: 'POST', body: '{}' });
    setMyClubId(null);
    clubStatus('Left the club.');
    el.clubBoard.innerHTML = '';
    await renderClubs();
  } catch (e) { clubStatus('⚠ Could not leave club.'); }
}
async function showClubBoard() {
  const board = el.clubBoard;
  const saved = myClubId();
  if (!saved) { clubStatus('Join or create a club first.'); return; }
  try {
    const { entries = [], tag } = await apiFetch('/api/v1/clubs/' + saved + '/leaderboard?trackId=' + encodeURIComponent(state.trackId));
    board.innerHTML = '<b>🏆 [' + escapeHtml(tag) + '] board — ' + escapeHtml((TRACK_DEFS.find(t => t.id === state.trackId) || {}).name || state.trackId) + '</b><br>' +
      (entries.length
        ? '<table>' + entries.map((e, i) => '<tr><td>' + (i + 1) + '.</td><td>' + escapeHtml(e.displayName) + (e.rank ? ' · ' + escapeHtml(e.rank) : '') + '</td><td>' + fmtTime(e.timeMs / 1000) + '</td></tr>').join('') + '</table>'
        : '<small>No timed races by club members on this track yet.</small>');
  } catch (e) { board.textContent = 'Club board unavailable.'; }
}

async function showParty() {
  const box = el.partyBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) { stopPartyPoll(); return; }
  if (!partyMe()) return;
  await renderParty();
  stopPartyPoll();
  partyTimer = setInterval(() => { renderParty().catch(() => {}); }, 3000);
}
async function renderParty() {
  const box = el.partyBox;
  if (!box || box.classList.contains('hidden')) return;
  const me = localStorage.getItem('frf_playerId');
  const party = await fetchMyParty();
  if (!party) {
    box.innerHTML = '<b>👥 Party</b><br><button class="link-btn" data-party="create">＋ Create party</button> '
      + '<input id="partyCodeInput" type="text" maxlength="6" placeholder="CODE" style="width:84px"> '
      + '<button class="link-btn" data-party="join">Join</button>';
    return;
  }
  const mine = party.tickets && party.tickets[me];
  const members = party.members.map(m => '<div>' + (m.isLeader ? '👑 ' : '') + escapeHtml(m.displayName) + (m.playerId === me ? ' (you)' : '') + '</div>').join('');
  box.innerHTML = '<b>👥 Party</b> · code <b>' + escapeHtml(party.code) + '</b><br>' + members
    + (party.leaderId === me ? '<button class="primary-btn" data-party="queue" style="margin-top:6px">QUEUE PARTY</button> ' : '<small>Waiting for the leader to queue…</small> ')
    + (mine && partyJoinedTicket !== mine ? '<button class="primary-btn" data-party="joinrace" data-ticket="' + mine + '" style="margin-top:6px">🎮 JOIN PARTY RACE</button> ' : '')
    + '<button class="link-btn" data-party="leave">Leave</button>';
}
async function partyAction(act, elx) {
  const me = partyMe(); if (!me) return;
  try {
    if (act === 'create') {
      const p = await apiFetch('/api/v1/parties', { method: 'POST', body: JSON.stringify({ playerId: me }) });
      localStorage.setItem('frf_party', p.partyId);
      showBanner('👥 Party created — share code ' + p.code, 2600);
    } else if (act === 'join') {
      const code = ($('partyCodeInput').value || '').trim().toUpperCase();
      if (!code) { showBanner('Enter a party code', 1400); return; }
      const p = await apiFetch('/api/v1/parties/join', { method: 'POST', body: JSON.stringify({ playerId: me, code }) });
      localStorage.setItem('frf_party', p.partyId);
      showBanner('👥 Joined party ' + p.code, 2000);
    } else if (act === 'leave') {
      const partyId = localStorage.getItem('frf_party');
      if (partyId) await apiFetch('/api/v1/parties/' + partyId + '/leave', { method: 'POST', body: JSON.stringify({ playerId: me }) }).catch(() => {});
      localStorage.removeItem('frf_party');
      partyJoinedTicket = null;
    } else if (act === 'queue') {
      const partyId = localStorage.getItem('frf_party');
      const res = await apiFetch('/api/v1/parties/' + partyId + '/queue', { method: 'POST', body: JSON.stringify({ playerId: me, region: $('regionSelect').value, mode: state.mode, laps: getLaps(), trackId: state.trackId }) });
      partyJoinedTicket = res.tickets[me];
      await joinPartyRace(res.tickets[me]);
      return;
    } else if (act === 'joinrace') {
      partyJoinedTicket = elx.dataset.ticket;
      await joinPartyRace(elx.dataset.ticket);
      return;
    }
  } catch (e) {
    showBanner('⚠ Party action failed (API offline?)', 2000);
  }
  renderParty().catch(() => {});
}
async function joinPartyRace(ticketId) {
  stopPartyPoll();
  const playerId = localStorage.getItem('frf_playerId');
  try {
    await raceFromTicket(playerId, ticketId, s => { $('onlineStatus').textContent = s; });
    const ok = await connectRaceWS();
    if (ok) startRace(); else showBanner('Could not connect to race server', 2000);
  } catch (e) { showBanner('Party race expired — queue again', 2000); }
}
/* Career mode: 8-round season vs 5 persistent rivals (offline, on-device). */
const CAREER_ROUNDS = [
  { track: 'coast', mode: 'circuit', laps: 3 },
  { track: 'canyon', mode: 'sprint', laps: 1 },
  { track: 'forest', mode: 'circuit', laps: 3 },
  { track: 'harbor', mode: 'survival', laps: 3 },
  { track: 'ice', mode: 'circuit', laps: 3 },
  { track: 'coast', mode: 'drift', laps: 3 },
  { track: 'canyon', mode: 'elimination', laps: 3 },
  { track: 'harbor', mode: 'circuit', laps: 3 },
];
const CAREER_RIVALS = ['Vex', 'Nova', 'Blaze', 'Riko', 'Talon'];
const CAREER_POINTS = [25, 18, 15, 12, 10, 8];
function loadCareer() {
  try {
    const c = JSON.parse(localStorage.getItem('frf_career_v1') || 'null');
    if (c && c.points && Number.isFinite(c.round)) return c;
  } catch (e) {}
  return { season: 1, round: 0, points: { You: 0, Vex: 0, Nova: 0, Blaze: 0, Riko: 0, Talon: 0 }, results: [] };
}
function saveCareer(c) { try { localStorage.setItem('frf_career_v1', JSON.stringify(c)); } catch (e) {} }
function careerDefs(round) {
  const defs = [{ name: state.playerName || 'You', color: state.playerColor, isPlayer: true, skill: 0, lane: 2.6 }];
  CAREER_RIVALS.forEach((n, i) => defs.push({
    name: n, color: CAR_COLORS[(i + 1) % CAR_COLORS.length], isPlayer: false,
    skill: 22 + i * 1.1 + round * 0.35, lane: [-3.4, 3.2, -1.2, 4.2, 0.4][i], phase: i * 1.7,
  }));
  return defs;
}
function renderCareer() {
  const box = el.careerBox;
  if (!box) return;
  const c = loadCareer();
  const done = c.round >= CAREER_ROUNDS.length;
  const rows = Object.entries(c.points).sort((a, b) => b[1] - a[1])
    .map(([name, pts], i) => '<tr class="' + (name === 'You' ? 'career-me' : '') + '"><td>' + (i + 1) + '.</td><td>' + escapeHtml(name) + '</td><td>' + pts + ' pts</td></tr>').join('');
  const next = done ? '' : CAREER_ROUNDS[c.round];
  const nextName = next ? ((TRACK_DEFS.find(t => t.id === next.track) || {}).name || next.track) : '';
  box.innerHTML = '<b>🏆 Career</b> · Season ' + c.season + (done
    ? '<br>Season complete! Champion: <b>' + escapeHtml(Object.entries(c.points).sort((a, b) => b[1] - a[1])[0][0]) + '</b><br>'
    : '<br>Round ' + (c.round + 1) + '/' + CAREER_ROUNDS.length + ' — ' + escapeHtml(nextName) + ' · ' + next.mode + (next.mode === 'drift' ? ' (90s heat)' : ' · ' + next.laps + ' laps') + '<br>')
    + '<table>' + rows + '</table>'
    + (done
      ? '<button class="primary-btn" data-career="new" style="margin-top:8px">🆕 NEW SEASON</button>'
      : '<button class="primary-btn" data-career="next" style="margin-top:8px">🏁 NEXT RACE</button>')
    + ' <button class="link-btn" data-career="reset">Reset career</button>';
}
function showCareer() {
  const box = el.careerBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  renderCareer();
}
function startCareerRace() {
  const c = loadCareer();
  if (c.round >= CAREER_ROUNDS.length) return;
  const cfg = CAREER_ROUNDS[c.round];
  state.mode = cfg.mode;
  document.querySelectorAll('.mode-card').forEach(m => m.classList.toggle('selected', m.dataset.mode === cfg.mode));
  $('trackSelect').value = cfg.track;
  $('lapsSelect').value = String(cfg.laps);
  state._careerRound = c.round;
  intentionalClose = true; reconnecting = false; clearTimeout(reconnectTimer);
  try { ws && ws.close(); } catch (e) {}
  ws = null; state.online = false; pendingOnlineRace = false;
  clearRemoteCars(); lastSnapshot = null; serverId = null;
  setLocalAIVisible(true);
  switchTrack(cfg.track);
  currentDefs = careerDefs(c.round); renderLobby(currentDefs);
  startRace();
}
function careerAward(rows) {
  if (state.online || state._careerRound == null) return;
  const c = loadCareer();
  rows.forEach((row, i) => {
    const name = row.r.isPlayer ? 'You' : row.r.def.name;
    if (c.points[name] === undefined) c.points[name] = 0;
    c.points[name] += CAREER_POINTS[i] || 0;
  });
  const myPos = rows.findIndex(x => x.r.isPlayer) + 1;
  c.results.push({ round: c.round, position: myPos });
  c.round++;
  saveCareer(c);
  const gained = CAREER_POINTS[myPos - 1] || 0;
  showBanner('🏆 Career: +' + gained + ' pts (P' + myPos + ')' + (c.round >= CAREER_ROUNDS.length ? ' — season complete!' : ''), 2600);
  state._careerRound = null;
}
/* Local cup: 3 winner-take-points heats vs the 5 career rivals; bracket
   standings persist on-device (frf_cup_v1). Mirrors the career flow. */
const CUP_HEATS = [
  { track: 'coast', mode: 'circuit', laps: 1 },
  { track: 'canyon', mode: 'sprint', laps: 1 },
  { track: 'harbor', mode: 'circuit', laps: 2 },
];
const CUP_POINTS = [15, 10, 7, 4, 2, 1];
function loadCup() {
  try {
    const c = JSON.parse(localStorage.getItem('frf_cup_v1') || 'null');
    if (c && c.points && Number.isFinite(c.heat)) return c;
  } catch (e) {}
  return { heat: 0, points: { You: 0, Vex: 0, Nova: 0, Blaze: 0, Riko: 0, Talon: 0 }, results: [] };
}
function saveCup(c) { try { localStorage.setItem('frf_cup_v1', JSON.stringify(c)); } catch (e) {} }
function renderCup() {
  const box = el.cupBox;
  if (!box) return;
  const c = loadCup();
  const done = c.heat >= CUP_HEATS.length;
  const standings = Object.entries(c.points).sort((a, b) => b[1] - a[1]);
  const heatRows = CUP_HEATS.map((h, i) => {
    const res = c.results.find(r => r.heat === i);
    const tName = (TRACK_DEFS.find(t => t.id === h.track) || {}).name || h.track;
    return '<div>' + (res ? '✔' : i === c.heat ? '▶' : '·') + ' Heat ' + (i + 1) + ': ' + escapeHtml(tName) + ' · ' + h.mode + (res ? ' — You P' + res.position : '') + '</div>';
  }).join('');
  box.innerHTML = '<b>🏅 Cup bracket</b>' + (done
    ? '<br>🏆 Champion: <b>' + escapeHtml(standings[0][0]) + '</b> (' + standings[0][1] + ' pts)<br>'
    : '<br>Heat ' + (c.heat + 1) + '/' + CUP_HEATS.length + ' next<br>')
    + heatRows
    + '<table>' + standings.map(([n, p], i) => '<tr><td>' + (i + 1) + '. ' + escapeHtml(n) + '</td><td>' + p + ' pts</td></tr>').join('') + '</table>'
    + (done
      ? '<button class="primary-btn" data-cup="new" style="margin-top:8px">🆕 NEW CUP</button>'
      : '<button class="primary-btn" data-cup="next" style="margin-top:8px">🏁 START HEAT ' + (c.heat + 1) + '</button>')
    + ' <button class="link-btn" data-cup="reset">Reset cup</button>';
}
function showCup() {
  const box = el.cupBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  renderCup();
}
function startCupRace() {
  const c = loadCup();
  if (c.heat >= CUP_HEATS.length) return;
  const cfg = CUP_HEATS[c.heat];
  state.mode = cfg.mode;
  document.querySelectorAll('.mode-card').forEach(m => m.classList.toggle('selected', m.dataset.mode === cfg.mode));
  $('trackSelect').value = cfg.track;
  $('lapsSelect').value = String(cfg.laps);
  state._cupHeat = c.heat;
  intentionalClose = true; reconnecting = false; clearTimeout(reconnectTimer);
  try { ws && ws.close(); } catch (e) {}
  ws = null; state.online = false; pendingOnlineRace = false;
  clearRemoteCars(); lastSnapshot = null; serverId = null;
  setLocalAIVisible(true);
  switchTrack(cfg.track);
  currentDefs = careerDefs(c.round || 0); renderLobby(currentDefs);
  startRace();
}
function cupAward(rows) {
  if (state.online || state._cupHeat == null) return;
  const c = loadCup();
  rows.forEach((row, i) => {
    const name = row.r.isPlayer ? 'You' : row.r.def.name;
    if (c.points[name] === undefined) c.points[name] = 0;
    c.points[name] += CUP_POINTS[i] || 0;
  });
  const myPos = rows.findIndex(x => x.r.isPlayer) + 1;
  c.results.push({ heat: c.heat, position: myPos });
  c.heat++;
  saveCup(c);
  const gained = CUP_POINTS[myPos - 1] || 0;
  showBanner('🏅 Cup heat ' + c.heat + ': +' + gained + ' pts (P' + myPos + ')' + (c.heat >= CUP_HEATS.length ? ' — cup complete!' : ''), 2600);
  state._cupHeat = null;
}

async function showWatchList() {
  const box = el.watchBox;
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  try {
    const data = await apiFetch('/api/v1/rooms');
    box.innerHTML = '<b>👀 Live races — click to watch</b><br>' + (data.rooms && data.rooms.length
      ? data.rooms.map(r => '<div class="watch-row" data-race="' + escapeHtml(r.raceId) + '">🏁 ' + escapeHtml(r.trackId || '?') + ' · ' + escapeHtml(r.mode || '?') + ' · ' + (r.laps || '?') + ' laps · ' + escapeHtml(r.phase || '?') + ' · ' + (r.humans || 0) + ' racing</div>').join('')
      : 'No live races right now.');
  } catch (e) {
    box.innerHTML = '<b>👀 Live races</b><br>Unavailable (API offline or sign in first).';
  }
}

async function joinSpectate(raceId) {
  const playerId = localStorage.getItem('frf_playerId');
  if (!playerId || !localStorage.getItem('frf_token')) {
    showBanner('Sign in by starting any race first', 1800);
    return;
  }
  if (!localStorage.getItem('frf_account')) {
    showBanner('🔒 Spectating online races needs an account — register free below', 2800);
    if (el.loginEmail) el.loginEmail.focus();
    return;
  }
  intentionalClose = false;
  state.session = { raceId, playerId, lobbyId: null, laps: null, trackId: null, wsUrl: null, tickRate: 30, slot: 0 };
  state._spectator = true; // sendJoin includes spectate:true; welcome confirms/denies
  const ok = await connectRaceWS();
  if (!ok) { state._spectator = false; showBanner('⚠ Could not join that race', 1800); return; }
  startRace();
}

/* Daily challenge: date-seeded track/mode/laps preset (same for everyone
   today, different tomorrow). Completion is remembered per date on-device. */
function dailyChallenge() {
  const now = new Date();
  const seedStr = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  let h = 0;
  for (const ch of seedStr) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const track = TRACK_DEFS[h % TRACK_DEFS.length];
  const modes = ['circuit', 'sprint', 'stunt', 'survival', 'elimination', 'drift', 'pursuit', 'timetrial'];
  const mode = modes[Math.floor(h / 7) % modes.length];
  const laps = mode === 'sprint' ? 1 : [1, 2, 3, 5][Math.floor(h / 13) % 4];
  return { seedStr, trackId: track.id, trackName: track.name, mode, laps };
}
function renderDaily() {
  const d = dailyChallenge();
  const done = localStorage.getItem('frf_daily_' + d.seedStr) ? ' ✓ completed' : '';
  el.dailyLine.innerHTML = '📅 Daily: <b>' + escapeHtml(d.trackName) + '</b> · ' + d.mode + ' · ' + d.laps + (d.laps === 1 ? ' lap' : ' laps') + done + ' <button id="dailyPlay" class="link-btn">Play ▸</button>';
}
function playDaily() {
  const d = dailyChallenge();
  state.mode = d.mode;
  document.querySelectorAll('.mode-card').forEach(c => c.classList.toggle('selected', c.dataset.mode === d.mode));
  $('lapsSelect').value = String(d.laps);
  $('lapsSelect').disabled = d.mode === 'sprint';
  if (d.trackId !== state.trackId) { $('trackSelect').value = d.trackId; switchTrack(d.trackId); }
  state._daily = d.seedStr;
  $('findRaceBtn').click();
}

async function showHistory() {
  const box = $('historyBox');
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) return;
  const playerId = localStorage.getItem('frf_playerId');
  if (playerId) {
    try {
      const h = await apiFetch('/api/v1/players/' + playerId + '/race-history', {}, 2000);
      const items = (h.history || []).slice(0, 8);
      box.innerHTML = items.length
        ? '<b>Race history</b><br>' + items.map(x => '• ' + escapeHtml(x.mode || 'circuit') + ' — ' + ORDINAL(x.playerPosition || x.position || 1) + ' in ' + fmtTime((x.durationMs || 0) / 1000)).join('<br>')
        : '<b>Race history</b><br>No races saved on the server yet.';
      return;
    } catch (e) { /* local fallback */ }
  }
  let h = [];
  try { h = JSON.parse(localStorage.getItem('frf_history') || '[]'); } catch (e) {}
  box.innerHTML = '<b>Race history (local)</b><br>' + (h.length
    ? h.slice(0, 8).map(x => '• ' + escapeHtml(x.mode) + ' — ' + ORDINAL(x.position) + ' in ' + fmtTime(x.durationMs / 1000) + ' <small>(' + new Date(x.at).toLocaleDateString() + ')</small>').join('<br>')
    : 'No races yet — finish a race first!');
}

/* ============================== Realtime race connection (WebSocket) ==============================
   Authoritative server (server/race-server.js) at 30 ticks/s: the client sends
   inputs, predicts its own car with the identical local physics, reconciles
   against snapshots, and renders everyone else (humans + server bots) from
   snapshots. Any failure falls back to the fully-offline race. */
let ws = null, serverId = null, lastSnapshot = null, lastServerDelta = 0;
let pendingOnlineRace = false; // set when the race server starts a fresh race for us
// Simulated network lag for testing (?lag=200 or localStorage frf_lag_ms): delays
// outbound inputs and inbound snapshots by this many ms each way.
const LAG_MS = clamp(parseInt(new URLSearchParams(location.search).get('lag') || localStorage.getItem('frf_lag_ms') || '0', 10) || 0, 0, 1000);
const pendingSnapshots = []; // {at, snap}, drained in the frame loop
/* Quick-chat: preset phrases only (indices relayed by the race server,
   which validates range + cooldown). Keys 1-8 or the 💬 chip bar. */
const CHAT_PRESETS = ['Nice! 👍', 'GG! 🏁', 'Sorry! 🙏', 'Watch out! ⚠️', 'Boosting ⚡', 'Wait for me! ⏳', 'P1 incoming 🔥', 'Oops 😅'];
let chatCount = 0;
function showChatLine(name, text, mine) {
  if (!text || !el.chatFeed) return;
  chatCount++;
  const feed = el.chatFeed;
  const d = document.createElement('div');
  d.className = 'chat-line' + (mine ? ' chat-mine' : '');
  d.textContent = name + ': ' + text;
  feed.appendChild(d);
  while (feed.children.length > 6) feed.removeChild(feed.firstChild);
  setTimeout(() => d.classList.add('chat-old'), 4000);
  setTimeout(() => d.remove(), 6500);
}
function sendChat(i) {
  if (!Number.isInteger(i) || i < 0 || i >= CHAT_PRESETS.length) return;
  if (state.raceState !== 'racing' && state.raceState !== 'countdown') return;
  if (state.online) {
    wsSend({ type: 'chat', preset: i });
  } else {
    showChatLine(state.playerName || 'You', CHAT_PRESETS[i], true);
    if (Math.random() < 0.5) setTimeout(() => {
      const bots = (currentDefs || []).filter(d => !d.isPlayer);
      const b = bots[Math.floor(Math.random() * bots.length)];
      if (b && state.raceState === 'racing') showChatLine(b.name, CHAT_PRESETS[Math.floor(Math.random() * CHAT_PRESETS.length)], false);
    }, 900 + Math.random() * 1200);
  }
}
let nextBotChatAt = 18; // offline ambient bot chat (raceTime-based)
function wsSend(obj) {
  const s = JSON.stringify(obj);
  const deliver = () => { try { if (ws && ws.readyState === 1) ws.send(s); } catch (e) {} };
  if (LAG_MS > 0) setTimeout(deliver, LAG_MS); else deliver();
}
function drainSnapshots() {
  if (!LAG_MS) return;
  const now = performance.now();
  while (pendingSnapshots.length && pendingSnapshots[0].at <= now) applySnapshot(pendingSnapshots.shift().snap);
}
const remoteCars = new Map(); // server id -> {grp, wheels}
let frameCount = 0, hudFrame = 0;

function clearRemoteCars() {
  for (const ent of remoteCars.values()) {
    scene.remove(ent.grp);
    ent.grp.traverse(o => {
      if (o.isMesh && o.material && o.material.dispose) o.material.dispose();
      if (o.isSprite) { o.material.map.dispose(); o.material.dispose(); }
    });
  }
  remoteCars.clear();
}
function setLocalAIVisible(v) { for (const r of racers) if (!r.isPlayer) r.mesh.visible = v; }

let intentionalClose = false, reconnecting = false, reconnectAttempts = 0, reconnectBlend = 0;
let reconnectTimer = null;

function raceWSUrl() {
  const override = localStorage.getItem('frf_ws_url'); // e.g. an external race server (see DEPLOY.md)
  if (override) return override;
  const h = location.hostname;
  const isDevOrigin = (h === 'localhost' || h === '127.0.0.1') && !!location.port;
  // Off-dev origins (production/static/file) prefer the hosted race server.
  if (!isDevOrigin && PROD_RACE_WS_URL) return PROD_RACE_WS_URL;
  // Vercel serverless cannot host the persistent WebSocket race server:
  // skip straight to the offline race there (API/matchmaking still work).
  if (h.endsWith('vercel.app')) return null;
  // Prefer the race host our ticket was issued by (correct ws/wss + instance
  // when API instances sit behind a balancer); falls back to this origin.
  if (state.session && state.session.wsUrl) return state.session.wsUrl;
  return apiBase().replace(/^http/, 'ws') + '/race';
}
function sendJoin(inst) {
  inst.send(JSON.stringify({
    type: 'join', raceId: state.session.raceId, playerId: state.session.playerId, token: localStorage.getItem('frf_token') || '', spectate: !!state._spectator, code: state._roomCode || undefined,
    name: state.playerName, color: '#' + state.playerColor.toString(16).padStart(6, '0'), weather: state.weather,
    decal: garage.decal, accent: garage.accent, car: garage.car,
    mode: state.mode, laps: getLaps(), trackId: state.trackId, slot: state.session.slot ?? 0,
    trackPoints: state.session.trackPoints || undefined,
  }));
}

function attachWSHandlers(inst, mode, done) {
  inst.onopen = () => {
    sendJoin(inst);
    if (mode === 'initial') $('onlineStatus').textContent = 'Connected to race server — waiting for the field (bots fill any empty seats)…';
  };
  inst.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.type === 'welcome') {
      serverId = m.id;
      if (m.raceId && state.session) state.session.resultRaceId = m.raceId;
      if (m.weather && WEATHERS[m.weather]) { state.weather = m.weather; if (el.weatherSelect) el.weatherSelect.value = m.weather; applyAtmosphere(); }
      if (mode === 'reconnect') {
        if (m.phase === 'racing') {
          state.online = true; reconnecting = false; reconnectAttempts = 0; reconnectBlend = 1.5;
          showBanner('✔ RECONNECTED', 1600);
        } else {
          // Room was deleted/restarted while we were away — race on offline instead.
          try { inst.close(); } catch (e) {}
          giveUpReconnect();
        }
        return;
      }
      if (m.phase === 'countdown' || m.phase === 'racing') { state.online = true; pendingOnlineRace = true; if (m.phase === 'racing') state._midRaceJoin = true; state._spectator = !!m.spectator; if (m.spectator) showBanner('👀 SPECTATING — Tab: target · D: director cam', 2200); done && done(true); }
    } else if (m.type === 'starting') {
      state.online = true; pendingOnlineRace = true; done && done(true);
      if (m.raceId && state.session) state.session.resultRaceId = m.raceId;
      if (m.rematch && state.raceState === 'finished') startRace(); // restart locally with the field
    } else if (m.type === 'rematch') {
      el.rematchStatus.textContent = '🔁 Rematch: ' + m.votes + '/' + m.needed + ' ready' + (m.voters && m.voters.length ? ' (' + m.voters.join(', ') + ')' : '') + '…';
    } else if (m.type === 'chat') {
      showChatLine(m.name || 'Racer', CHAT_PRESETS[m.preset], m.from === serverId);
    } else if (m.type === 'state') {
      if (LAG_MS > 0) pendingSnapshots.push({ at: performance.now() + LAG_MS, snap: m });
      else applySnapshot(m);
    }
  };
  inst.onerror = () => { if (mode === 'initial' && !state.online && done) done(false); };
  inst.onclose = () => handleWSClose(inst, mode, done);
}

function connectRaceWS() {
  intentionalClose = false;
  return new Promise(resolve => {
    if (!state.session || !state.session.raceId) { resolve(false); return; }
    let settled = false;
    const done = v => { if (!settled) { settled = true; clearTimeout(to); resolve(v); } };
    const to = setTimeout(() => { try { ws && ws.close(); } catch (e) {} state.online = false; done(false); }, 25000);
    const url = raceWSUrl();
    if (!url) {
      $('onlineStatus').textContent = 'Realtime race server not on this deployment — racing offline against bots (results still save).';
      done(false); return;
    }
    try { ws = new WebSocket(url); }
    catch (e) { done(false); return; }
    attachWSHandlers(ws, 'initial', done);
  });
}

function handleWSClose(inst, mode, done) {
  if (inst && ws && inst !== ws) return; // stale socket from an earlier attempt
  const wasOnline = state.online;
  state.online = false;
  if (intentionalClose) { ws = null; serverId = null; return; }
  if (mode === 'initial' && !wasOnline) { if (done) done(false); ws = null; return; }
  if (state.raceState === 'racing' || state.raceState === 'countdown') {
    // Mid-race drop: keep predicting locally and try to rejoin the same room
    // (server keeps our slot/progress; inputs resume on reconnect).
    if (!reconnecting) {
      reconnecting = true; reconnectAttempts = 0;
      showBanner('⚠ CONNECTION LOST\nRECONNECTING…', 3000);
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(tryReconnect, 1200);
  } else {
    ws = null; serverId = null;
  }
}

function tryReconnect() {
  if (intentionalClose || !(state.raceState === 'racing' || state.raceState === 'countdown')) return;
  if (!raceWSUrl()) { giveUpReconnect(); return; }
  if (reconnectAttempts >= 10) { giveUpReconnect(); return; }
  reconnectAttempts++;
  // Refresh first (the stored token may have expired during the outage);
  // failure just falls through with the existing token.
  refreshToken().catch(() => {}).finally(() => {
    if (intentionalClose || !(state.raceState === 'racing' || state.raceState === 'countdown')) return;
    try {
      ws = new WebSocket(raceWSUrl());
      attachWSHandlers(ws, 'reconnect', null);
    } catch (e) {
      reconnectTimer = setTimeout(tryReconnect, 1200);
    }
  });
}

function giveUpReconnect() {
  reconnecting = false; reconnectAttempts = 0;
  clearTimeout(reconnectTimer);
  state.online = false;
  showBanner('⚠ CONNECTION LOST\nOffline rivals resumed', 2500);
  clearRemoteCars();
  // Resync local AI cars from the last snapshot so the race continues sanely
  if (lastSnapshot) {
    for (const sr of lastSnapshot.racers) {
      const local = racers.find(r => !r.isPlayer && r.def.name === sr.name);
      if (local) { local.s = sr.progress; local.totalProgress = sr.progress; }
    }
  }
  setLocalAIVisible(true);
  serverId = null; ws = null;
}

const PICKUP_LABELS = { boost: '⚡ BOOST!', shield: '🛡 SHIELD!', handling: '🎯 GRIP BOOST!' };
function applySnapshot(snap) {
  lastSnapshot = snap;
  // Server events (pickups / finishes)
  for (const ev of (snap.events || [])) {
    if (ev.type === 'finished' && ev.id === serverId) onPlayerFinish();
    if (ev.type === 'eliminated') {
      if (ev.id === serverId) { showBanner('💥 ELIMINATED!', 2000); onPlayerFinish(); }
      else { const nm = (snap.racers.find(r => r.id === ev.id) || {}).name || 'Someone'; showBanner('💥 ' + nm + ' eliminated!', 1200); }
    }
    if (ev.type === 'pickup' && ev.id === serverId && PICKUP_LABELS[ev.kind]) showBanner(PICKUP_LABELS[ev.kind], 1100);
    if (ev.type === 'tagged') {
      const taggedRacer = snap.racers.find(r => r.id === ev.id);
      const byHunter = ev.by === serverId;
      if (ev.id === serverId) showBanner('🏷 TAGGED! You\'re caught — limp home', 2000);
      else if (byHunter) showBanner('🏷 Tagged ' + ((taggedRacer || {}).name || 'Someone') + '! (' + (ev.tags || 0) + ')', 1400);
      else showBanner('🏷 ' + ((taggedRacer || {}).name || 'Someone') + ' tagged!', 1200);
      if (byHunter) beep(700, 0.12, 0.16);
    }
  }
  if (player) {
    const me = snap.racers.find(r => r.id === serverId);
    if (me) {
      player.place = me.place || player.place;
      player.fx.boostEnd = state.raceTime + (me.fx.boost || 0);
      player.fx.shieldEnd = state.raceTime + (me.fx.shield || 0);
      player.fx.handlingEnd = state.raceTime + (me.fx.grip || 0);
      // Reconcile predicted car toward the authoritative copy.
      // Right after a reconnect, blend smoothly instead of teleporting.
      // Thresholds widen with lag: at speed v and lag L the server copy is
      // legitimately ~v*L behind prediction — don't fight prediction. L is
      // the simulated lag (?lag=) or, on a real connection, estimated from
      // the clocks both sides started at GO: raceTime - snap.simTime.
      const dx = me.x - player.mesh.position.x, dz = me.z - player.mesh.position.z;
      const dist = Math.hypot(dx, dz);
      lastServerDelta = dist;
      const spd = Math.abs(player.speedF || 0);
      const lagS = Math.max(LAG_MS / 1000, clamp((state.raceTime || 0) - (snap.simTime || 0), 0, 1));
      const deadband = 4 + lagS * spd * 0.9;
      const teleportDist = Math.max(15, 15 + lagS * spd * 1.2);
      if (reconnectBlend > 0) {
        reconnectBlend -= 1 / 30;
        player.mesh.position.x += dx * 0.18; player.mesh.position.z += dz * 0.18;
      } else if (dist > teleportDist) {
        player.mesh.position.x = me.x; player.mesh.position.z = me.z;
        player.totalProgress = me.progress; player.lastIdx = idxFromS(me.progress);
        // Resync heading/velocity too — otherwise local physics keeps driving
        // the old vector and diverges again next frame.
        if (Number.isFinite(me.yaw)) player.yaw = me.yaw;
        if (Number.isFinite(me.vx) && Number.isFinite(me.vz)) player.vel.set(me.vx, 0, me.vz);
        else if (Number.isFinite(me.yaw)) player.vel.set(Math.sin(me.yaw) * (me.speedF || 0), 0, Math.cos(me.yaw) * (me.speedF || 0));
      } else if (dist > deadband) {
        player.mesh.position.x += dx * 0.2; player.mesh.position.z += dz * 0.2;
      }
    }
  }
  // Remote cars (other humans + server bots)
  const seen = new Set();
  for (const r of snap.racers) {
    if (r.id === serverId) continue;
    seen.add(r.id);
    let ent = remoteCars.get(r.id);
    if (!ent) {
      const { grp, wheelPivots } = makeCarMesh({ name: r.name, color: r.color, decal: r.decal, accent: r.accent, car: r.car });
      scene.add(grp);
      grp.position.set(r.x, r.y || 0, r.z);
      grp.rotation.y = r.yaw;
      ent = { grp, wheels: wheelPivots, tx: r.x, ty: r.y || 0, tz: r.z, tyaw: r.yaw, vx: 0, vz: 0, snapAt: 0, age0: 0, hist: [], color: r.color };
      remoteCars.set(r.id, ent);
    }
    // Store the authoritative target; updateRemoteVisuals() chases it with
    // dead reckoning. Velocity comes from the snapshot (drift-correct);
    // age0 estimates the snapshot's transit age in server time.
    ent.tx = r.x; ent.ty = r.y || 0; ent.tz = r.z; ent.tyaw = r.yaw;
    ent.vx = Number.isFinite(r.vx) ? r.vx : Math.sin(r.yaw) * (r.speedF || 0);
    ent.vz = Number.isFinite(r.vz) ? r.vz : Math.cos(r.yaw) * (r.speedF || 0);
    ent.snapAt = performance.now();
    ent.age0 = clamp((state.raceTime || 0) - (snap.simTime || 0), 0, 1);
    ent.hist.push({ t: ent.snapAt, x: r.x, y: r.y || 0, z: r.z, yaw: r.yaw });
    if (ent.hist.length > 12) ent.hist.shift();
    const spin = (r.speedF || 0) * (1 / 30) / 0.4;
    for (const w of ent.wheels) w.wheel.rotation.x += spin;
  }
  for (const id of [...remoteCars.keys()]) {
    if (!seen.has(id)) {
      const ent = remoteCars.get(id);
      scene.remove(ent.grp);
      remoteCars.delete(id);
    }
  }
}

const INTERP_DELAY_MS = 100; // render remotes this far behind the newest snapshot
function updateRemoteVisuals(dt) {
  if (!remoteCars.size) return;
  const now = performance.now();
  const renderT = now - INTERP_DELAY_MS;
  for (const ent of remoteCars.values()) {
    const hist = ent.hist || [];
    while (hist.length > 2 && hist[1].t <= renderT) hist.shift();
    // Primary: interpolate between the two snapshots bracketing renderT.
    // This absorbs bursty arrivals (accumulator catch-up steps, relay jitter)
    // that pure chasing turns into visible surging.
    if (hist.length >= 2 && renderT >= hist[0].t) {
      let i = hist.length - 2;
      while (i > 0 && hist[i].t > renderT) i--;
      const a = hist[i], b = hist[i + 1];
      if (b && b.t - a.t <= 250) {
        const f = clamp((renderT - a.t) / Math.max(1, b.t - a.t), 0, 1);
        ent.grp.position.set(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, a.z + (b.z - a.z) * f);
        ent.grp.rotation.y = a.yaw + wrapDelta(b.yaw - a.yaw, Math.PI * 2) * f;
        continue;
      }
      // >250 ms gap (stall/reconnect): snap to the newest sample below.
    }
    // Fallback (stream start / stall): chase the latest snapshot projected
    // forward by its estimated age (dead reckoning, capped).
    const k = 1 - Math.exp(-16 * dt);
    const p = ent.grp.position;
    const ageS = Math.min((ent.age0 || 0) + (now - (ent.snapAt || now)) / 1000, 0.5);
    p.x += (ent.tx + (ent.vx || 0) * ageS - p.x) * k;
    p.y += (ent.ty - p.y) * k;
    p.z += (ent.tz + (ent.vz || 0) * ageS - p.z) * k;
    ent.grp.rotation.y += wrapDelta(ent.tyaw - ent.grp.rotation.y, Math.PI * 2) * k;
  }
}

function sendInputs() {
  wsSend({ type: 'input', gas: keys.gas, brake: keys.brake, left: keys.left, right: keys.right, drift: keys.drift });
}

/** Start a brand-new race (Race Again / Restart): a finished room can't be
 *  reused, so close it, run matchmaking again, connect to a fresh room, race. */
async function relaunchRace() {
  if (state.mode === 'timetrial') {
    // Time Trial is local-only: restart in place, never touch matchmaking.
    intentionalClose = true; reconnecting = false; clearTimeout(reconnectTimer);
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    state.online = false; pendingOnlineRace = false;
    clearRemoteCars(); lastSnapshot = null; serverId = null;
    el.results.classList.add('hidden');
    el.pauseMenu.classList.add('hidden');
    startRace();
    return;
  }
  intentionalClose = true; reconnecting = false; clearTimeout(reconnectTimer);
  if (ws) { try { ws.close(); } catch (e) {} ws = null; }
  state.online = false; pendingOnlineRace = false;
  clearRemoteCars(); lastSnapshot = null; serverId = null;
  el.results.classList.add('hidden');
  el.pauseMenu.classList.add('hidden');
  showBanner('Finding a new race…', 12000);
  await findRaceOnline();
  showBanner(state.session ? 'Race found — connecting…' : 'Offline race', 2500);
  await connectRaceWS();
  startRace();
}

/* ============================== Menu wiring ============================== */
function renderLobby(defs) {
  const list = el.lobbyList;
  list.innerHTML = '';
  defs.forEach((d, i) => {
    const row = document.createElement('div');
    row.className = 'lobby-row';
    row.style.animationDelay = (i * 0.06) + 's'; // staggered entrance
    row.innerHTML = '<span class="dot" style="background:#' + d.color.toString(16).padStart(6, '0') + '"></span><span>' + escapeHtml(d.name) + '</span>' +
      (d.isPlayer ? '<span class="you">YOU</span>' : '<span class="ready">READY</span>');
    list.appendChild(row);
  });
}

function buildSwatches() {
  const wrap = $('swatches');
  CAR_COLORS.forEach(hex => {
    const b = document.createElement('button');
    b.className = 'swatch' + (hex === state.playerColor ? ' selected' : '');
    b.style.background = '#' + hex.toString(16).padStart(6, '0');
    b.title = '#' + hex.toString(16).padStart(6, '0');
    b.addEventListener('click', () => {
      state.playerColor = hex;
      wrap.querySelectorAll('.swatch').forEach(s => s.classList.remove('selected'));
      b.classList.add('selected');
      // Live-update preview car + lobby row
      if (player && state.raceState === 'menu') {
        player.def.color = hex;
        player.mesh.traverse(o => { if (o.isMesh && o.material && o.material.color && o.material !== glassMat && o.material !== tireMat && o.material !== trimMat && o.material !== headMat && o.material !== tailMat) o.material.color.setHex(hex); });
      }
      currentDefs = defaultDefs(); renderLobby(currentDefs);
    });
    wrap.appendChild(b);
  });
}

function wireMenu() {
  buildSwatches();
  document.querySelectorAll('.mode-card').forEach(card => {
    card.addEventListener('click', () => {
      document.querySelectorAll('.mode-card').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      state.mode = card.dataset.mode;
      state._daily = null; // manual mode pick abandons the daily preset
      $('lapsSelect').disabled = state.mode === 'sprint';
      if (state.mode === 'sprint') $('lapsSelect').value = '1';
      if (state.mode === 'stunt' && $('lapsSelect').value === '1') $('lapsSelect').value = '2';
      saveLastRace();
    });
  });
  $('trackSelect').addEventListener('change', ev => { saveLastRace(); switchTrack(ev.target.value); });
  el.weatherSelect.value = state.weather;
  el.weatherSelect.addEventListener('change', ev => {
    if (!WEATHERS[ev.target.value]) return;
    state.weather = ev.target.value;
    try { localStorage.setItem('frf_weather', state.weather); } catch (e) {}
    applyAtmosphere();
  });
  if (customTrackDef && el.customTrackOpt) { el.customTrackOpt.hidden = false; el.customTrackOpt.textContent = '🛠 ' + (customTrackDef.name || 'My track'); }
  $('nameInput').addEventListener('input', ev => {
    state.playerName = ev.target.value.trim() || 'You';
    currentDefs = defaultDefs(); renderLobby(currentDefs);
  });
  $('findRaceBtn').addEventListener('click', async () => {
    state.playerName = $('nameInput').value.trim() || 'You';
    saveLastRace(); // remember this setup for the next session
    if (state.mode === 'timetrial') {
      // Local-only mode: no matchmaking, no race server, best time on device.
      currentDefs = defaultDefs(); renderLobby(currentDefs);
      startRace();
      return;
    }
    // Multiplayer gate: online racing needs a registered account (email).
    // Guests get one prompt; a second click starts offline practice vs bots.
    if (!localStorage.getItem('frf_account')) {
      if (!state._guestPrompted) {
        state._guestPrompted = true;
        showBanner('🔒 Online racing needs a free account — register below, then FIND RACE', 3400);
        if (el.loginEmail) el.loginEmail.focus();
        return;
      }
      currentDefs = defaultDefs(); renderLobby(currentDefs);
      startRace();
      return;
    }
    await findRaceOnline();
    await connectRaceWS(); // true once the race server starts the countdown; false = offline fallback
    startRace();
  });
  $('helpBtn').addEventListener('click', () => $('helpPanel').classList.toggle('hidden'));
  $('historyBtn').addEventListener('click', showHistory);
  $('boardBtn').addEventListener('click', showLeaderboard);
  el.installBtn.addEventListener('click', () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    deferredInstall.userChoice.finally(() => {
      deferredInstall = null;
      el.installBtn.classList.add('hidden');
    }).catch(() => {});
  });
  $('statsBtn').addEventListener('click', showStats);
  if (el.feedbackBtn) el.feedbackBtn.addEventListener('click', () => el.feedbackBox.classList.toggle('hidden'));
  if (el.feedbackSubmit) el.feedbackSubmit.addEventListener('click', submitFeedback);
  $('garageBtn').addEventListener('click', showGarage);
  el.garageBox.addEventListener('click', ev => {
    const d = ev.target.closest('[data-decal]');
    if (d) { pickGarage('decal', d.dataset.decal); return; }
    const a = ev.target.closest('[data-accent]');
    if (a) { pickGarage('accent', a.dataset.accent); return; }
    const c = ev.target.closest('[data-car]');
    if (c) pickGarage('car', c.dataset.car);
  });
  el.chatBar.innerHTML = CHAT_PRESETS.map((t, i) => '<button class="chat-chip" data-chat="' + i + '">' + escapeHtml(t) + '</button>').join('');
  el.chatBar.addEventListener('click', ev => {
    const chip = ev.target.closest('[data-chat]');
    if (chip) sendChat(parseInt(chip.dataset.chat, 10));
  });
  el.chatBtn.addEventListener('click', () => el.chatBar.classList.toggle('hidden'));
  $('partyBtn').addEventListener('click', showParty);
  if (el.clubsBtn) el.clubsBtn.addEventListener('click', showClubs);
  if (el.clubCreateBtn) el.clubCreateBtn.addEventListener('click', createClubUI);
  if (el.clubJoinBtn) el.clubJoinBtn.addEventListener('click', joinClubByTagUI);
  if (el.clubBoardBtn) el.clubBoardBtn.addEventListener('click', showClubBoard);
  if (el.clubsBox) el.clubsBox.addEventListener('click', ev => {
    const j = ev.target.closest('[data-club-join]');
    if (j) joinClubById(j.dataset.clubJoin);
    const l = ev.target.closest('[data-club-leave]');
    if (l) leaveClubUI(l.dataset.clubLeave);
  });
  $('careerBtn').addEventListener('click', showCareer);
  if (el.cupBtn) el.cupBtn.addEventListener('click', showCup);
  if (el.cupBox) el.cupBox.addEventListener('click', ev => {
    const b = ev.target.closest('[data-cup]');
    if (!b) return;
    if (b.dataset.cup === 'next') startCupRace();
    else if (b.dataset.cup === 'new') { saveCup({ heat: 0, points: { You: 0, Vex: 0, Nova: 0, Blaze: 0, Riko: 0, Talon: 0 }, results: [] }); renderCup(); }
    else if (b.dataset.cup === 'reset') { try { localStorage.removeItem('frf_cup_v1'); } catch (e) {} renderCup(); }
  });
  el.careerBox.addEventListener('click', ev => {
    const b = ev.target.closest('[data-career]');
    if (!b) return;
    if (b.dataset.career === 'next') startCareerRace();
    else if (b.dataset.career === 'new') {
      const c = loadCareer();
      saveCareer({ season: c.season + 1, round: 0, points: { You: 0, Vex: 0, Nova: 0, Blaze: 0, Riko: 0, Talon: 0 }, results: [] });
      renderCareer();
    } else if (b.dataset.career === 'reset') {
      try { localStorage.removeItem('frf_career_v1'); } catch (e) {}
      renderCareer();
    }
  });
  el.partyBox.addEventListener('click', ev => {
    const b = ev.target.closest('[data-party]');
    if (b) partyAction(b.dataset.party, b);
  });
  $('editorBtn').addEventListener('click', enterEditor);
  if (customTrackDef && el.customTrackOpt) { el.customTrackOpt.hidden = false; el.customTrackOpt.textContent = '🛠 ' + (customTrackDef.name || 'My track'); }
  el.editorExitBtn.addEventListener('click', exitEditor);
  el.editorUndoBtn.addEventListener('click', () => { editorPoints.pop(); rebuildEditorPreview(); renderEditorPanel(); });
  el.editorClearBtn.addEventListener('click', () => { editorPoints = []; rebuildEditorPreview(); renderEditorPanel(); });
  el.editorSaveBtn.addEventListener('click', () => {
    const err = validateTrackPoints(editorPoints);
    if (err) { showBanner('⚠ ' + err, 1800); return; }
    const lib = loadCustomLib();
    lib.push({ name: (el.editorNameInput.value.trim() || 'My Track').slice(0, 24), points: editorPoints.map(p => [Math.round(p[0]), Math.round(p[1])]) });
    saveCustomLib(lib);
    renderEditorPanel();
    showBanner('💾 Track saved', 1600);
  });
  el.editorShareBtn.addEventListener('click', () => {
    if (editorPoints.length < 4) { showBanner('⚠ Add at least 4 points first', 1600); return; }
    el.shareCodeOutput.value = encodeTrackCode(editorPoints);
    el.shareCodeOutput.select();
    showBanner('🔗 Share code ready — copy it', 2000);
  });
  el.editorImportBtn.addEventListener('click', () => {
    const pts = decodeTrackCode(el.importCodeInput.value);
    if (!pts) { showBanner('⚠ Invalid track code', 1800); return; }
    editorPoints = pts;
    rebuildEditorPreview();
    renderEditorPanel();
    try { localStorage.setItem('frf_editor_points', JSON.stringify(editorPoints)); } catch (e) {}
    showBanner('📥 Track imported (' + pts.length + ' points)', 1800);
  });
  el.editorRaceBtn.addEventListener('click', () => raceCustomTrack(el.editorNameInput.value.trim() || 'My Track', editorPoints));
  el.editorLib.addEventListener('click', ev => {
    const b = ev.target.closest('[data-lib]');
    if (!b) return;
    const lib = loadCustomLib();
    const t = lib[parseInt(b.dataset.i, 10)];
    if (!t) return;
    if (b.dataset.lib === 'del') { lib.splice(parseInt(b.dataset.i, 10), 1); saveCustomLib(lib); renderEditorPanel(); }
    else if (b.dataset.lib === 'load') { editorPoints = (t.points || []).map(p => [p[0], p[1]]); rebuildEditorPreview(); renderEditorPanel(); }
    else if (b.dataset.lib === 'race') raceCustomTrack(t.name, t.points || []);
  });
  renderer.domElement.addEventListener('pointerdown', ev => {
    if (!state._editor) return;
    const ndc = new THREE.Vector2((ev.clientX / innerWidth) * 2 - 1, -(ev.clientY / innerHeight) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, camera);
    const hit = new THREE.Vector3();
    if (!ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit)) return;
    if (Math.abs(hit.x) > 170 || Math.abs(hit.z) > 170) { showBanner('⚠ Outside the build area', 1400); return; }
    if (editorPoints.length >= 24) { showBanner('⚠ Max 24 points', 1400); return; }
    const near = editorPoints.some(p => Math.hypot(p[0] - hit.x, p[1] - hit.z) < 8);
    if (near) { showBanner('⚠ Too close to another point (min 8m)', 1400); return; }
    editorPoints.push([hit.x, hit.z]);
    rebuildEditorPreview();
    renderEditorPanel();
  });
  el.boardBox.addEventListener('click', ev => {
    if (ev.target.id === 'boardPrev' && boardPage > 0) { boardPage--; loadBoardPage().catch(() => {}); }
    if (ev.target.id === 'boardNext' && boardCount >= BOARD_PAGE_SIZE) { boardPage++; loadBoardPage().catch(() => {}); }
  });
  el.boardBox.addEventListener('change', ev => {
    if (ev.target.id === 'boardPeriod') {
      boardSince = ev.target.value;
      try { localStorage.setItem('frf_board_period', boardSince); } catch (e) {}
      boardPage = 0;
      loadBoardPage().catch(() => {});
    }
  });
  $('watchBtn').addEventListener('click', showWatchList);
  $('loginBtn').addEventListener('click', () => authWithPassword('login'));
  $('registerBtn').addEventListener('click', () => authWithPassword('register'));
  $('createRoomBtn').addEventListener('click', () => {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    el.roomCode.value = code;
    state._roomCode = code;
    showBanner('🔑 Private code: ' + code + ' — share it, then FIND RACE', 3000);
  });
  $('joinRoomBtn').addEventListener('click', () => {
    const code = el.roomCode.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) { showBanner('Enter a 4-8 character code (letters/digits)', 1600); return; }
    state._roomCode = code;
    $('findRaceBtn').click();
  });
  $('settingsBtn').addEventListener('click', () => { syncSettingsUI(); el.settingsMenu.classList.remove('hidden'); });
  $('settingsClose').addEventListener('click', () => el.settingsMenu.classList.add('hidden'));
  el.keyBindList.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-bind]');
    if (!btn) return;
    rebindingAction = btn.dataset.bind;
    renderKeyBinds();
  });
  el.keyBindReset.addEventListener('click', () => {
    keyOverrides = {};
    saveKeyOverrides();
    KEYMAP = buildKeymap();
    renderKeyBinds();
  });
  $('qualitySelect').addEventListener('change', ev => { settings.quality = ev.target.value; applyQualitySetting(); saveSettings(); });
  $('camSelect').addEventListener('change', ev => {
    settings.cam = clamp(parseInt(ev.target.value, 10) || 0, 0, CAM_NAMES.length - 1);
    camMode = settings.cam; saveSettings();
    showBanner(CAM_NAMES[camMode], 900);
  });
  el.zoomRange.addEventListener('input', ev => setCamZoom(parseInt(ev.target.value, 10) / 100, true));
  for (const [elId, key] of [[el.volEngineRange, 'volEngine'], [el.volMusicRange, 'volMusic'], [el.volSfxRange, 'volSfx']]) {
    elId.addEventListener('input', ev => { settings[key] = parseInt(ev.target.value, 10) / 100; saveSettings(); });
  }
  $('rotateFsBtn').addEventListener('click', () => {
    const root = document.documentElement;
    if (root.requestFullscreen) root.requestFullscreen().then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape')).catch(() => {});
  });
  $('muteToggle').addEventListener('click', () => { toggleMute(); syncSettingsUI(); });
  if (el.deleteAccountBtn) {
    let deleteArmedAt = 0;
    el.deleteAccountBtn.addEventListener('click', async () => {
      const now = Date.now();
      if (now - deleteArmedAt > 5000) {
        deleteArmedAt = now;
        el.deleteAccountBtn.textContent = '⚠ CLICK AGAIN TO DELETE FOREVER';
        setTimeout(() => { el.deleteAccountBtn.textContent = '🗑 DELETE ACCOUNT'; }, 5000);
        return;
      }
      const playerId = localStorage.getItem('frf_playerId');
      if (!playerId) { showBanner('Sign in first (race once)', 1600); return; }
      try {
        await apiFetch('/api/v1/players/' + playerId, { method: 'DELETE' });
        for (const k of ['frf_playerId', 'frf_token', 'frf_account', 'frf_garage', 'frf_career_v1', 'frf_cup_v1', 'frf_club_id', 'frf_party', 'frf_ws_url']) localStorage.removeItem(k);
        showBanner('🗑 Account deleted', 1800);
        setTimeout(() => location.reload(), 900);
      } catch (e) { showBanner('⚠ Could not delete account', 1800); }
    });
  }
  if (el.fpsToggle) el.fpsToggle.addEventListener('click', () => {
    settings.showFps = !settings.showFps;
    saveSettings(); applyFpsVisibility(); syncSettingsUI();
  });
  if (el.hudScaleSelect) el.hudScaleSelect.addEventListener('change', ev => {
    settings.hudScale = parseFloat(ev.target.value) || 1;
    saveSettings(); applyHudScale();
  });
  el.dailyLine.addEventListener('click', ev => { if (ev.target.id === 'dailyPlay') playDaily(); });
  el.watchBox.addEventListener('click', ev => {
    const row = ev.target.closest('.watch-row');
    if (row) joinSpectate(row.dataset.race);
  });
  $('resumeBtn').addEventListener('click', resumeGame);
  if (el.hudPauseBtn) el.hudPauseBtn.addEventListener('click', () => {
    if (state.raceState === 'racing') pauseGame();
    else if (state.raceState === 'paused') resumeGame();
  });
  $('photoBtn').addEventListener('click', enterPhoto);
  el.photoSaveBtn.addEventListener('click', savePhotoPng);
  el.photoExitBtn.addEventListener('click', exitPhoto);
  renderer.domElement.addEventListener('pointerdown', ev => {
    if (state._photo) { photoDragging = true; photoLastX = ev.clientX; photoLastY = ev.clientY; }
  });
  addEventListener('pointermove', ev => {
    if (!state._photo || !photoDragging) return;
    photoYaw -= (ev.clientX - photoLastX) * 0.006;
    photoPitchUp = clamp(photoPitchUp + (ev.clientY - photoLastY) * 0.05, 0.8, 16);
    photoLastX = ev.clientX; photoLastY = ev.clientY;
  });
  addEventListener('pointerup', () => { photoDragging = false; });
  $('restartBtn').addEventListener('click', () => relaunchRace());
  $('quitBtn').addEventListener('click', quitToMenu);
  $('againBtn').addEventListener('click', () => relaunchRace());
  el.rematchBtn.addEventListener('click', () => {
    wsSend({ type: 'rematch' });
    el.rematchBtn.disabled = true;
    el.rematchBtn.textContent = '⏳ VOTED';
    el.rematchStatus.textContent = 'Waiting for the field…';
  });
  $('driveOnBtn').addEventListener('click', () => { el.results.classList.add('hidden'); state.raceState = 'racing'; clock.getDelta(); });
  $('menuBtn').addEventListener('click', quitToMenu);
  addEventListener('keydown', ev => {
    if (ev.code === 'Enter' && state.raceState === 'menu' && !$('menu').classList.contains('hidden')) $('findRaceBtn').click();
  });
}

/* ============================== Main loop ============================== */
function animate() {
  requestAnimationFrame(animate);
  const rawDt = clock.getDelta();
  const dt = Math.min(rawDt, 0.05);
  // Adaptive quality: degrade pixel ratio if sustained FPS is low (one-way)
  if (rawDt > 0) quality.fpsEma = quality.fpsEma * 0.95 + (1 / rawDt) * 0.05;
  // HUD pause button: only during live racing (never over menu/results/photo).
  const showPauseBtn = (state.raceState === 'racing' || state.raceState === 'countdown') && !state._photo;
  if (showPauseBtn !== hudCache.pauseBtn) { hudCache.pauseBtn = showPauseBtn; if (el.hudPauseBtn) el.hudPauseBtn.classList.toggle('hidden', !showPauseBtn); }
  // Portrait hint bar: only while racing (never over menu/results/photo).
  const showHint = (state.raceState === 'racing' || state.raceState === 'countdown' || state.raceState === 'paused') && !state._photo;
  if (showHint !== hudCache.hintShown) {
    hudCache.hintShown = showHint;
    const ro = el.rotateOverlay || document.getElementById('rotateOverlay');
    if (ro) ro.classList.toggle('hidden', !showHint);
  }
  if (!quality.manual && quality.fpsEma < 45 && quality.level < PIXEL_RATIOS.length - 1 && performance.now() - quality.lastAdjust > 2500) {
    quality.level++; quality.lastAdjust = performance.now(); applyQuality();
  }
  pollGamepad(); // merge gamepad into effective keys before any physics reads them

  if (state.raceState === 'countdown') {
    state.countdownT -= Math.min(rawDt, 0.25); // UI timer: wall-clock, not sim-dt (no slow-mo countdowns at low FPS)
    const n = Math.ceil(state.countdownT - 0.6);
    const cd = el.countdown;
    if (n !== state.lastCountShown && n >= 1) {
      state.lastCountShown = n;
      cd.textContent = n; cd.style.color = '#fff'; cd.classList.remove('go');
      cd.classList.remove('pop'); void cd.offsetWidth; cd.classList.add('pop'); // restart CSS pop
      beep(440, 0.14, 0.16); buzz('tick');
    }
    if (state.countdownT <= 0.6 && state.lastCountShown !== 0) {
      state.lastCountShown = 0;
      cd.textContent = 'GO!'; cd.style.color = '#7dff9a'; cd.classList.add('go');
      cd.classList.remove('pop'); void cd.offsetWidth; cd.classList.add('pop');
      beep(880, 0.3, 0.18); buzz('go');
      state.raceState = 'racing';
      state.raceTime = 0;
      setTimeout(() => cd.classList.add('hidden'), 650);
    }
    updatePlayer(dt * 0); // keep wheels/camera settled without driving
    player && (player.mesh.position.y = 0);
  } else if (state.raceState === 'racing' || state.raceState === 'finished') {
    state.raceTime += dt;
    applyAutoDrive();
    updatePlayer(dt);
    // After player finishes, let the rest of the field keep rolling behind results.
    // Online, the field is simulated by the server — only send inputs + predict.
    if (!state.online) { if (state.mode !== 'timetrial') updateAI(dt); updateStandings(); }
    if (!state.online && state.mode === 'elimination' && state.raceState === 'racing' && state.raceTime >= elimNextAt) {
      elimNextAt += 20;
      const alive = racers.filter(r => !r.finished && !r.eliminated);
      if (alive.length > 1) {
        alive.sort((a, b) => a.totalProgress - b.totalProgress);
        const victim = alive[0];
        victim.eliminated = true;
        if (victim.isPlayer) { showBanner('💥 ELIMINATED!', 2000); onPlayerFinish(); }
        else {
          showBanner('💥 ' + victim.def.name + ' eliminated!', 1200);
          if (alive.length === 2) onPlayerFinish(); // last standing: the player wins
        }
      }
    }
    if (!state.online && state.raceState === 'racing') {
      recordGhostRun(dt); updateGhost();
      if (state.raceTime >= nextBotChatAt) {
        const bots = (currentDefs || []).filter(d => !d.isPlayer);
        const b = bots[Math.floor(Math.random() * bots.length)];
        if (b) showChatLine(b.name, CHAT_PRESETS[Math.floor(Math.random() * CHAT_PRESETS.length)], false);
        nextBotChatAt = state.raceTime + 18 + Math.random() * 25;
      }
      if (state.mode === 'drift' && state.raceTime >= DRIFT_HEAT_S) onPlayerFinish(); // heat over (offline)
      if (state.mode === 'pursuit') stepPursuitOffline(); // offline hunt (online: server-simulated)
    }
    if (state.online && (inputDirty || ++frameCount % 3 === 0)) { sendInputs(); inputDirty = false; }
    updatePickups(dt);
    updateConfetti(dt);
    updateSparks(dt);
    updateRain(dt);
  } else if (state.raceState === 'menu') {
    updatePickups(dt);
  }

  if (state.raceState !== 'paused') {
    drainSnapshots();
    for (const cl of clouds) { cl.position.x += dt * 1.4; if (cl.position.x > 320) cl.position.x = -320; }
    updateRemoteVisuals(dt);
    updateCamera(dt);
    updateOpponentArrows();
    updateWeatherVisuals();
    if (state.raceState !== 'menu') { updateHUD(); if (++hudFrame % 3 === 0) drawMinimap(); }
  }
  if (state._photo) updatePhotoCamera(dt); // paused world frozen, orbit cam still frames the shot
  renderer.render(scene, camera);
}

/* ============================== Boot ============================== */
try {
  cacheDom();
  loadSettings();
  initGeos();
  initThree();
  buildTrack();
  currentDefs = defaultDefs();
  buildRacers(currentDefs);
  restoreLastRace(); // returning player lands on their last setup
  wireMenu();
  renderLobby(currentDefs);
  renderDaily();
  refreshProfile().catch(() => {}); // returning player sees their stats in the menu
  // Small read-only debug handle (used by automated drive tests / troubleshooting)
  window.__frfDropWS = () => { try { ws && ws.close(); } catch (e) {} }; // test hook: simulate a connection drop
  window.__frfAutoDrive = on => { autoDrive = !!on; }; // test hook: tangent-following autopilot
  window.__frfBurstSparks = () => { if (player) burstSparks(player.mesh.position.x, player.mesh.position.y + 0.7, player.mesh.position.z, 0xffa63f, 16, 6, 5); }; // test hook
  window.__frfSeek = s => { // test hook: teleport the player to progress s (metres)
    if (!player) return;
    const { pos, tan } = posFromS(s, 0);
    player.mesh.position.set(pos.x, 0, pos.z);
    player.yaw = yawOf(tan);
    player.vel.set(Math.sin(player.yaw) * 10, 0, Math.cos(player.yaw) * 10);
    player.y = 0; player.vy = 0; player.airborne = false;
    player.totalProgress = s;
    player.lastIdx = idxFromS(s);
    player.lastCpCount = Math.floor(s / (trackLen / 8));
    player.lastCheckpointS = Math.max(player.startS, player.lastCpCount * (trackLen / 8));
    player._lapIdx = Math.floor(s / trackLen);
    player._lapTiming = true; player._lapStartTime = state.raceTime; player._lapStartPenalty = penaltySeconds;
  };
  window.__frfDebug = () => {
    if (!player) return null;
    const idx = player.lastIdx, c = samples[idx], n = normalOf(tangents[idx]);
    const pos = player.mesh.position;
    const lat = (pos.x - c.x) * n.x + (pos.z - c.z) * n.z;
    return {
      x: pos.x, z: pos.z, yaw: player.yaw, tanYaw: yawOf(tangents[idx]),
      lat, speedF: player.speedF, progress: player.totalProgress,
      lap: Math.floor(player.totalProgress / trackLen) + 1,
      checkpoint: player.lastCpCount, lastCheckpointS: player.lastCheckpointS, raceTime: state.raceTime,
      penalty: penaltySeconds,
      fx: { boost: Math.max(0, player.fx.boostEnd - state.raceTime), shield: Math.max(0, player.fx.shieldEnd - state.raceTime), grip: Math.max(0, player.fx.handlingEnd - state.raceTime) },
      state: state.raceState, countdownT: +state.countdownT.toFixed(2), hudFrame, trackLen, camMode, camZoom, kbLeft: !!kb.left, kbGas: !!kb.gas, engineOn: !!engineOsc, musicOn: !!musicTimer, photo: !!state._photo, careerRound: state._careerRound ?? null, careerPts: loadCareer().points.You || 0, lastRace: loadLastRace(), director: !!state._director, cupHeat: state._cupHeat ?? null, cupPts: loadCup().points.You || 0, weather: state.weather, editorPoints: editorPoints.length, driftScore: player.driftScore || 0, pursuitTags: state._pursuitTags || 0, playerTagged: !!player.tagged, botsTagged: racers.filter(r => r.tagged).length, padConnected: pad.connected, padLeft: pad.left, padGas: pad.gas, sparksActive: sparks ? sparks.life.reduce((n, l) => n + (l > 0 ? 1 : 0), 0) : 0, oppArrows: oppArrowCount, chatCount,
      online: state.online, reconnecting, lag: LAG_MS, track: state.trackId, mode: state.mode, spectator: !!state._spectator, specTarget: state._specTargetId || null, elimCount: racers.filter(r => r.eliminated).length, raceId: state.session ? state.session.raceId : null, ghostActive: !!(ghost && ghost.grp.visible), ghostSamples: ghost ? ghost.samples.length : 0, remoteHist: [...remoteCars.values()].reduce((n, e) => n + (e.hist ? e.hist.length : 0), 0), ttBest: parseFloat(localStorage.getItem('frf_best_' + state.trackId + '_' + getLaps()) || '0') || null, ttBestLap: parseFloat(localStorage.getItem('frf_bestlap_' + state.trackId + '_' + getLaps()) || '0') || null, lastSplit, remotes: remoteCars.size, serverDelta: +lastServerDelta.toFixed(2),
      snapPlace: lastSnapshot ? (lastSnapshot.racers.find(r => r.id === serverId) || {}).place : undefined,
      idx: player.lastIdx,
      perf: { qualityLevel: quality.level, fpsEma: Math.round(quality.fpsEma), pixelRatio: renderer ? renderer.getPixelRatio() : null, showFps: !!settings.showFps, heapMb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null, webgpu: webgpuProbe },
    };
  };
  // PWA: register the offline-capable service worker + install prompt.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
  addEventListener('beforeinstallprompt', ev => {
    ev.preventDefault();
    deferredInstall = ev;
    if (el.installBtn) el.installBtn.classList.remove('hidden');
  });
  animate();
  hideSplash(); setTimeout(hideSplash, 700); // native splash: hide once booted (retry for plugin registration)
  nativeBackButton(); // Android BACK = pause/resume/close (no-op on web)
} catch (err) {
  console.error(err);
  const errEl = $('loadError');
  if (errEl) errEl.classList.remove('hidden');
}
addEventListener('error', ev => {
  if (!renderer) { const errEl = $('loadError'); if (errEl) errEl.classList.remove('hidden'); }
});
