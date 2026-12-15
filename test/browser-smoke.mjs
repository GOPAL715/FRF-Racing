// FRF Race client smoke test: real Edge (headless) via CDP.
// Boots the game server, loads the page, clicks FIND RACE, waits through
// matchmaking + countdown into racing, and fails on ANY page exception/error.
// Run: npm run test:browser   (Windows + Edge; override with FRF_EDGE,
// FRF_SMOKE_PORT, FRF_CDP_PORT env vars). Committed from the long-lived
// TEMP harness script; feature asserts inside skip when absent (per-branch).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = parseInt(process.env.FRF_SMOKE_PORT, 10) || 3105;
const CDP_PORT = parseInt(process.env.FRF_CDP_PORT, 10) || 9223;
const EDGE_CANDIDATES = [
  process.env.FRF_EDGE,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'msedge',
].filter(Boolean);
const edgeExe = EDGE_CANDIDATES.find(p => p === 'msedge' || existsSync(p)) || EDGE_CANDIDATES[0];
const edgeProbe = spawnSync(edgeExe, ['--version'], { timeout: 10000 });
if (edgeProbe.error || edgeProbe.status !== 0) {
  console.log('SKIP: no runnable Edge/Chromium binary found (set FRF_EDGE to override) — browser smoke not run');
  process.exit(0);
}
const server = spawn(process.execPath, ['server/server.js'], {
  cwd: repo, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore',
});
const edge = spawn(edgeExe, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  // Keep rAF pumping in headless: without these, Edge suspends begin-frames
  // for the hidden page and the game loop (countdown included) freezes.
  '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding', '--disable-frame-rate-limit',
  '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
  '--remote-debugging-port=' + CDP_PORT,
  '--user-data-dir=' + (process.env.FRF_EDGE_PROFILE || join(tmpdir(), 'edge-profile-frf')),
  '--window-size=1280,800', 'about:blank',
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fail = msg => { console.error('SMOKE FAIL:', msg); server.kill(); edge.kill(); process.exit(1); };

async function waitJson(url, ms = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + url);
}

try {
  // server up?
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/v1/health`); if (r.ok) break; } catch {}
    if (i === 39) fail('game server did not start');
    await sleep(250);
  }
  const targets = await waitJson('http://127.0.0.1:' + CDP_PORT + '/json/list');
  const page = targets.find(t => t.type === 'page');
  if (!page) fail('no page target in Edge');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  const errors = [];
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push('EXCEPTION: ' + ((d.exception && d.exception.description) || d.text || '').split('\n')[0]);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push('CONSOLE: ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      const entry = m.params.entry;
      const isBadWs = entry.text.includes('127.0.0.1:1/race'); // bad-ws offline test is intentional
      const isSeekResult400 = (entry.url || '').includes('/results') && entry.text.includes('400'); // anti-cheat sanity rejects seek-shortened test finishes — intended
      const isIdentitySwap401 = (entry.url || '').includes('/profile') && entry.text.includes('401'); // spectate segment swaps identity mid-flight; refreshProfile handles it gracefully
      const isRegister409 = (entry.url || '').includes('/auth/register') && entry.text.includes('409'); // auth retry after slow first attempt; client falls back to sign-in
      const isRefresh401 = (entry.url || '').includes('/auth/refresh') && entry.text.includes('401'); // mid-race drop test expires the token on purpose; refresh failure is handled (re-sign-in)
      if (!isBadWs && !isSeekResult400 && !isIdentitySwap401 && !isRegister409 && !isRefresh401) errors.push('LOG(' + (entry.url || '').split('/').pop() + '): ' + entry.text);
    }
  };
  const send = (method, params = {}) => new Promise(res => {
    const mid = ++msgId; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'EVALERR: ' + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || '').slice(0, 300);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });

  // Boot: lobby rendered (three.js loaded from CDN, cacheDom/buildTrack ran)
  let rows = 0;
  for (let i = 0; i < 60 && rows === 0; i++) {
    await sleep(500);
    rows = await evalJs("document.querySelectorAll('.lobby-row').length");
  }
  console.log('lobby rows after boot:', rows);
  if (!rows) fail('boot did not render lobby (three.js CDN unreachable or boot error) — errors so far: ' + errors.join(' | '));
  // Clear any bad-ws override left by a previously failed offline test run
  // (persistent Edge profile shares localStorage across smoke runs).
  await evalJs("localStorage.removeItem('frf_ws_url'); localStorage.removeItem('frf_party'); 'cleaned'");

  const perf0 = await evalJs("JSON.stringify(window.__frfDebug().perf)");
  console.log('perf at menu:', perf0);
  const online0 = await evalJs("window.__frfDebug().online");
  console.log('online at menu (expect false):', online0);

  // Settings modal: open, set quality Low, persisted to localStorage.
  // (Only present on feat/settings-modal; skipped gracefully elsewhere.)
  const hasSettings = await evalJs("!!document.getElementById('settingsBtn')");
  if (hasSettings) {
    await evalJs("document.getElementById('settingsBtn').click(); 'open-settings'");
    await sleep(500);
    const setVisible = await evalJs("!document.getElementById('settingsMenu').classList.contains('hidden')");
    await evalJs("(() => { const s = document.getElementById('qualitySelect'); s.value = 'low'; s.dispatchEvent(new Event('change')); return 'set-low'; })()");
    await sleep(300);
    const setSaved = await evalJs("localStorage.getItem('frf_settings')");
    console.log('settings visible:', setVisible, 'saved:', setSaved);
    if (!setVisible || !setSaved || !setSaved.includes('"low"')) fail('settings modal/persistence broken');
    if (await evalJs("!!document.getElementById('keyBindList')")) {
      await evalJs("document.querySelector('[data-bind=\"gas\"]').click(); 'rebinding-gas'");
      await sleep(200);
      await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', bubbles: true })); 'pressed-keyj'");
      await sleep(200);
      const km = await evalJs("localStorage.getItem('frf_keymap_v1')");
      console.log('keymap after rebind:', km);
      if (!km || !km.includes('KeyJ')) fail('key rebinding did not persist KeyJ for gas');
      await evalJs("document.getElementById('keyBindReset').click(); 'reset-binds'");
      await sleep(200);
      const km2 = await evalJs("localStorage.getItem('frf_keymap_v1')");
      if (km2 !== '{}') fail('key binding reset did not clear overrides: ' + km2);
    }
    await evalJs("document.getElementById('settingsClose').click(); 'close-settings'");
    await sleep(300);
    // Restore Auto so later phases run at full quality in this smoke.
    await evalJs("localStorage.setItem('frf_settings', JSON.stringify({quality:'auto',cam:0,muted:false}))");
  } else {
    console.log('settings modal not present on this branch (skipped)');
  }

  // Accounts UI: register through the menu form (unique email per run),
  // identity stored — the identity-reuse check below then covers this account.
  // Cold profiles: let the SW finish installing first (its startup can delay
  // the first controlled fetches past apiFetch's abort budget).
  await evalJs("Promise.race([navigator.serviceWorker.ready.then(() => 'sw-ready'), new Promise(r => setTimeout(() => r('sw-timeout'), 15000))])");
  const hasLogin = await evalJs("!!document.getElementById('loginBtn')");
  if (hasLogin) {
    const pidBeforeRegister = await evalJs("localStorage.getItem('frf_playerId')");
    await evalJs(`(() => {
      window.__regLog = [];
      const origFetch = window.fetch.bind(window);
      window.fetch = async (...a) => {
        try {
          const r = await origFetch(...a);
          r.clone().text().then(t => window.__regLog.push(String(a[0]).slice(-40) + ' -> ' + r.status + ' ' + t.slice(0, 160))).catch(() => {});
          return r;
        } catch (e) { window.__regLog.push(String(a[0]).slice(-40) + ' -> ERR ' + e.message); throw e; }
      };
      return 'wrapped';
    })()`);
    await evalJs(`(() => {
      document.getElementById('loginEmail').value = 'e2e' + Date.now() + '@example.com';
      document.getElementById('loginPass').value = 'correct-horse-1';
      document.getElementById('nameInput').value = 'AcctE2E';
      document.getElementById('registerBtn').click();
      return 'registered';
    })()`);
    let acctPid = null, acctTok = null;
    const regT0 = Date.now();
    while (Date.now() - regT0 < 12000 && (!acctPid || !acctTok || acctPid === pidBeforeRegister)) {
      await sleep(500);
      acctPid = await evalJs("localStorage.getItem('frf_playerId')");
      acctTok = await evalJs("localStorage.getItem('frf_token')");
    }
    console.log('registered account pid:', acctPid, 'token stored:', !!acctTok);
    if (!acctPid) {
      const diag = await evalJs(`fetch('/api/v1/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'diag' + Date.now() + '@example.com', password: 'correct-horse-1' }) }).then(async r => 'status=' + r.status + ' body=' + (await r.text()).slice(0, 160)).catch(e => 'fetch-error=' + e.message)`);
      console.log('register diagnostics: banner=', await evalJs("document.getElementById('banner').textContent"), '| journal:', JSON.stringify(await evalJs("window.__regLog")), '| manual:', diag, '| errors:', errors.slice(-3).join(' | '));
    }
    if (!acctPid || !acctTok) fail('register via UI did not store identity');
  } else {
    console.log('accounts UI not present on this branch (skipped)');
  }

  // Switch to the Harbor GP track (exercises switchTrack + new track build)
  await evalJs("(() => { const s = document.getElementById('trackSelect'); s.value = 'harbor'; s.dispatchEvent(new Event('change')); return 'switched'; })()");
  await sleep(2000);
  const trackNow = await evalJs("window.__frfDebug().track");
  console.log('track after switch (expect harbor):', trackNow);
  if (trackNow !== 'harbor') fail('track switch to harbor failed');

  // Start a race: click FIND RACE (guest -> ticket -> ~6s bot fill -> WS -> countdown)
  await evalJs("document.getElementById('findRaceBtn').click(); 'clicked'");
  let stateNow = '';
  const t0 = Date.now();
  while (Date.now() - t0 < 45000) {
    await sleep(1000);
    stateNow = await evalJs("window.__frfDebug() ? window.__frfDebug().state : 'no-debug'");
    if (stateNow === 'racing') break;
  }
  console.log('state after FIND RACE:', stateNow);
  // Let the GO setTimeout(hide countdown) and a few seconds of racing elapse
  await sleep(2500);
  const dbg = await evalJs("JSON.stringify(window.__frfDebug())");
  console.log('debug during race:', dbg);
  console.log('onlineStatus:', await evalJs("document.getElementById('onlineStatus').textContent"), '| banner:', await evalJs("document.getElementById('banner').textContent"), '| page errors:', errors.slice(-4).join(' | '));
  console.log('fetch journal tail:', JSON.stringify(await evalJs("(window.__regLog || []).slice(-15)")));
  if (await evalJs("'oppArrows' in window.__frfDebug()")) {
    let arrowsSeen = 0;
    const a0 = Date.now();
    while (Date.now() - a0 < 40000 && !arrowsSeen) {
      await sleep(1000);
      arrowsSeen = await evalJs("window.__frfDebug() ? window.__frfDebug().oppArrows : 0");
    }
    console.log('opp arrows seen:', arrowsSeen);
    if (!arrowsSeen) fail('no off-screen opponent arrows appeared while bots pulled away');
  } else {
    console.log('opponent arrows not present on this branch (skipped)');
  }
  const minimap = await evalJs("document.getElementById('minimap').width");
  console.log('minimap canvas width:', minimap);
  let remoteHist = 0;
  const rhT0 = Date.now();
  while (Date.now() - rhT0 < 15000 && remoteHist < 5) {
    await sleep(700);
    remoteHist = await evalJs("window.__frfDebug().remoteHist");
  }
  console.log('remote snapshot history entries (interp buffer):', remoteHist);
  if (!remoteHist || remoteHist < 5) fail('remote interpolation buffer not filling');
  const standingsText = await evalJs("document.getElementById('standingsBox').textContent");
  console.log('standings tower:', standingsText && standingsText.replace(/\s+/g, ' ').slice(0, 60));
  if (!standingsText || !standingsText.includes('You')) fail('standings tower not populated');

  // Mid-race drop: client must refresh its token, reconnect, and resume online
  await evalJs("window.__frfDropWS(); 'dropped'");
  let reconnected = false;
  const rt0 = Date.now();
  while (Date.now() - rt0 < 40000 && !reconnected) {
    await sleep(1000);
    const d = await evalJs("window.__frfDebug() ? JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, r: window.__frfDebug().reconnecting }) : 'none'");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === true && !j.r) reconnected = true; } catch {}
  }
  console.log('reconnected after mid-race drop:', reconnected);
  if (!reconnected) fail('client did not reconnect after WS drop');

  // Mid-race join: a fresh socket joining the live room is welcomed with
  // phase=racing (client then skips its local countdown).
  const midPhase = await evalJs(`new Promise(res => {
    const raceId = window.__frfDebug().raceId;
    const ws = new WebSocket(location.origin.replace('http', 'ws') + '/race');
    const to = setTimeout(() => res('timeout'), 8000);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', raceId, playerId: localStorage.getItem('frf_playerId'), token: localStorage.getItem('frf_token'), name: 'You', mode: 'circuit', laps: 3, trackId: window.__frfDebug().track }));
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'welcome') { clearTimeout(to); const ph = m.phase; ws.close(); res(ph); } };
    ws.onerror = () => { clearTimeout(to); res('ws-error'); };
  })`);
  console.log('mid-race join welcome phase:', midPhase);
  if (midPhase !== 'racing') fail('mid-race join did not welcome with phase=racing');

  // Persistent identity: profile box shows stats; quit + FIND RACE again
  // must reuse the same stored player (no fresh guest minted).
  const pidBefore = await evalJs("localStorage.getItem('frf_playerId')");
  const profText = await evalJs("document.getElementById('profileBox').textContent");
  console.log('profile box:', profText);
  if (!profText || !profText.includes('Races')) fail('profile box not populated');
  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit'");
  await sleep(800);
  await evalJs("document.getElementById('findRaceBtn').click(); 'again'");
  let reused = false, lastReuseDbg = '';
  const u0 = Date.now();
  while (Date.now() - u0 < 45000 && !reused) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, pid: localStorage.getItem('frf_playerId'), cd: document.getElementById('countdown').textContent, vis: document.visibilityState, fps: window.__frfDebug().perf.fpsEma, cdT: window.__frfDebug().countdownT, hf: window.__frfDebug().hudFrame })");
    lastReuseDbg = d;
    if (d.includes('"countdown"')) console.log('  reuse poll:', d);
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === true && j.pid === pidBefore) reused = true; } catch {}
  }
  console.log('identity reused across races:', reused, 'pid:', pidBefore, 'last:', lastReuseDbg);
  if (!reused) fail('stored identity not reused on second FIND RACE');

  // Camera: C cycles modes (→ hood = 3 after 3 presses from chase), wheel zooms.
  if (await evalJs("'camZoom' in window.__frfDebug()")) {
    for (let i = 0; i < 3; i++) { await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', bubbles: true })); 'cyc'"); await sleep(250); }
    const camDbg = await evalJs("JSON.stringify({ m: window.__frfDebug().camMode, z: window.__frfDebug().camZoom })");
    console.log('camera after 3×C:', camDbg);
    let camOk = false;
    try { const j = JSON.parse(camDbg); camOk = j.m === 3; } catch {}
    if (!camOk) fail('camera did not cycle to hood mode after 3×C');
    await evalJs("window.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); 'zoom-in'");
    await sleep(500);
    const zoomAfter = await evalJs("window.__frfDebug().camZoom");
    console.log('camZoom after wheel up:', zoomAfter);
    if (!(zoomAfter < 1)) fail('wheel zoom-in did not reduce camZoom');
    await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', bubbles: true })); window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', bubbles: true })); 'cyc2'");
    const rotDisp = await evalJs("getComputedStyle(document.getElementById('rotateOverlay')).display");
    console.log('rotate overlay display (landscape):', rotDisp);
    if (rotDisp !== 'none') fail('rotate overlay should be hidden in landscape');
  } else {
    console.log('camera zoom/modes not present on this branch (skipped)');
  }

  if (await evalJs("'engineOn' in window.__frfDebug()")) {
    const engOn = await evalJs("window.__frfDebug().engineOn");
    console.log('layered engine running:', engOn);
    if (!engOn) fail('engine oscillator chain not running');
    const hasVol = await evalJs("!!document.getElementById('volMusicRange')");
    if (!hasVol) fail('volume sliders missing from settings');
  }

  if (await evalJs("'musicOn' in window.__frfDebug()")) {
    const musicOn = await evalJs("window.__frfDebug().musicOn");
    console.log('synth music running:', musicOn);
    if (!musicOn) fail('synth music scheduler not running during race');
  } else {
    console.log('synth music not present on this branch (skipped)');
  }

  // Gamepad: inject a fake pad (stick left + RT) and confirm polling merges it.
  const hasPad = await evalJs("'padConnected' in window.__frfDebug()");
  if (hasPad) {
    await evalJs(`window.__fakePad = { axes: [-0.9, 0, 0, 0], buttons: Array.from({ length: 10 }, () => ({ pressed: false, value: 0 })), connected: true };
      window.__fakePad.buttons[7] = { pressed: true, value: 1 };
      Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [window.__fakePad] }); 'pad-injected'`);
    await sleep(900);
    const padDbg = await evalJs("JSON.stringify({ c: window.__frfDebug().padConnected, l: window.__frfDebug().padLeft, g: window.__frfDebug().padGas })");
    console.log('fake gamepad merged:', padDbg);
    await evalJs("window.__fakePad.axes[0] = 0; window.__fakePad.buttons[7] = { pressed: false, value: 0 }; 'pad-neutral'");
    await sleep(300);
    let padOk = false;
    try { const j = JSON.parse(padDbg); padOk = j.c === true && j.l === true && j.g === true; } catch {}
    if (!padOk) fail('fake gamepad input did not merge into effective keys');
  } else {
    console.log('gamepad support not present on this branch (skipped)');
  }

  if (await evalJs("'chatCount' in window.__frfDebug()")) {
    const chatBefore = await evalJs("window.__frfDebug().chatCount");
    console.log('chat segment state:', await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online })"));
    // Server chat cooldown is 700 ms and frames can shed under software-render
    // backpressure — re-send every 1.2 s until the echo lands (10 s budget).
    let chatAfter = chatBefore;
    const chatT0 = Date.now();
    while (Date.now() - chatT0 < 10000 && !(chatAfter > chatBefore)) {
      await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit1', bubbles: true })); 'chat1'");
      await sleep(1200);
      chatAfter = await evalJs("window.__frfDebug().chatCount");
    }
    console.log('chatCount before/after Digit1:', chatBefore, chatAfter);
    if (!(chatAfter > chatBefore)) fail('quick-chat preset did not round-trip (no echo in feed)');
  } else {
    console.log('quick-chat not present on this branch (skipped)');
  }

  if (await evalJs("'touchSteer' in window.__frfDebug()")) {
    await evalJs("(() => { const w = document.getElementById('touchWheel'); const r = w.getBoundingClientRect(); const cx = r.left + r.width / 2, cy = r.top + r.height / 2; w.dispatchEvent(new PointerEvent('pointerdown', { clientX: cx - 90, clientY: cy, pointerId: 77, bubbles: true })); w.dispatchEvent(new PointerEvent('pointermove', { clientX: cx - 90, clientY: cy, pointerId: 77, bubbles: true })); return 'wheel-drag'; })()");
    await sleep(500);
    const steerVal = await evalJs("window.__frfDebug().touchSteer");
    console.log('touchSteer after wheel drag:', steerVal);
    if (!(steerVal < -0.5)) fail('touch wheel drag did not steer left');
    await evalJs("document.getElementById('touchWheel').dispatchEvent(new PointerEvent('pointerup', { pointerId: 77, bubbles: true })); 'wheel-up'");
    await sleep(300);
    const steerBack = await evalJs("window.__frfDebug().touchSteer");
    if (steerBack !== 0) fail('touch wheel did not recenter on release: ' + steerBack);
  } else {
    console.log('touch wheel not present on this branch (skipped)');
  }

  if (await evalJs("'sparksActive' in window.__frfDebug()")) {
    await evalJs("window.__frfBurstSparks(); 'burst'");
    await sleep(400);
    const sparksNow = await evalJs("window.__frfDebug().sparksActive");
    console.log('sparks active after burst:', sparksNow);
    if (!(sparksNow > 0)) fail('spark burst did not activate particles');
  } else {
    console.log('impact sparks not present on this branch (skipped)');
  }

  if (stateNow !== 'racing') fail('never reached racing (state=' + stateNow + ')');

  // Time Trial: local-only mode — quit, pick it, race offline solo
  // Spectator flow: quit to menu, open Watch list, spectate the live room.
  // (Fresh account identity first: rejoining with the racer's own identity
  // would correctly reclaim the car instead of spectating — and spectating
  // online requires an account, like racing.)
  await evalJs(`(async () => {
    const r = await fetch(location.origin + '/api/v1/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'watcher' + Date.now() + '@example.com', password: 'password-123', displayName: 'Watcher', color: '#22d3ee' }) });
    const j = await r.json();
    localStorage.setItem('frf_playerId', j.playerId);
    localStorage.setItem('frf_token', j.token);
    localStorage.setItem('frf_account', '1');
    return j.playerId;
  })()`);
  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-spec'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit-spec'");
  await sleep(800);
  await evalJs("document.getElementById('watchBtn').click(); 'watch'");
  let watchText = '';
  const watchT0 = Date.now();
  while (Date.now() - watchT0 < 15000 && !(watchText && watchText.includes('harbor'))) {
    await sleep(600);
    watchText = await evalJs("document.getElementById('watchBox').textContent");
  }
  console.log('watch list:', watchText && watchText.replace(/\s+/g, ' ').slice(0, 80));
  if (!watchText || !watchText.includes('harbor')) fail('watch list does not show the live harbor room');
  await evalJs("document.querySelector('.watch-row')?.click(); 'watch-click'");
  let specOk = false;
  const sp0 = Date.now();
  while (Date.now() - sp0 < 30000 && !specOk) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, sp: window.__frfDebug().spectator })");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === true && j.sp === true) specOk = true; } catch {}
  }
  console.log('spectating live room:', specOk);
  if (!specOk) fail('spectator join did not reach racing spectating state');
  const hasSpecTarget = await evalJs("'specTarget' in window.__frfDebug()");
  if (hasSpecTarget) {
    await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab' })); 'tab1'");
    await sleep(600);
    const specTarget1 = await evalJs("window.__frfDebug().specTarget");
    console.log('spec target after Tab:', specTarget1);
    if (!specTarget1) fail('Tab did not set spectator follow target');
  } else {
    console.log('spectator target not present on this branch (skipped)');
  }

  // Daily challenge: quit spectate to menu, daily line shows today's preset,
  // Play starts a race in exactly that seeded mode.
  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-daily'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit-daily'");
  await sleep(800);
  const hasDaily = await evalJs("!!document.getElementById('dailyLine')");
  if (!hasDaily) console.log('daily challenge not present on this branch (skipped)');
  if (hasDaily) {
  const dailyInfo = await evalJs("(() => { const t = document.getElementById('dailyLine').textContent; const m = t.match(/· (circuit|sprint|stunt|survival|elimination|drift|pursuit|timetrial) ·/); return JSON.stringify({ text: t, mode: m ? m[1] : null }); })()");
  console.log('daily line:', dailyInfo);
  let dailyMode = null;
  try { dailyMode = JSON.parse(dailyInfo).mode; } catch {}
  if (!dailyMode) fail('daily line missing/malformed: ' + dailyInfo);
  await evalJs("document.getElementById('dailyPlay')?.click(); 'daily-go'");
  let dailyOk = false;
  const d0 = Date.now();
  while (Date.now() - d0 < 45000 && !dailyOk) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, m: window.__frfDebug().mode })");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.m === dailyMode) dailyOk = true; } catch {}
  }
  console.log('daily race racing in seeded mode:', dailyOk, dailyMode);
  if (!dailyOk) fail('daily challenge did not start in seeded mode');
  }

  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-tt'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit-tt'");
  await sleep(800);
  await evalJs("document.getElementById('boardBtn').click(); 'board'");
  let boardText = '';
  const boardT0 = Date.now();
  while (Date.now() - boardT0 < 15000 && !(boardText && boardText.includes('best times'))) {
    await sleep(600);
    boardText = await evalJs("document.getElementById('boardBox').textContent");
  }
  console.log('leaderboard box:', boardText && boardText.replace(/\s+/g, ' ').slice(0, 80));
  if (!boardText || !boardText.includes('best times')) fail('leaderboard box not populated');
  if (await evalJs("!!document.getElementById('garageBtn')")) {
    await evalJs("document.getElementById('garageBtn').click(); 'garage'");
    await sleep(1500);
    const garageText = await evalJs("document.getElementById('garageBox').textContent");
    console.log('garage box:', garageText && garageText.replace(/\s+/g, ' ').slice(0, 120));
    if (!garageText || !garageText.includes('GT Spoiler')) fail('garage box not populated with decals');
    await evalJs("document.querySelector('[data-decal=\"stripe\"]').click(); 'pick-stripe'");
    await sleep(600);
    const garLocal = await evalJs("localStorage.getItem('frf_garage')");
    console.log('garage localStorage:', garLocal);
    if (!garLocal || !garLocal.includes('stripe')) fail('garage decal choice not persisted locally');
  } else {
    console.log('garage not present on this branch (skipped)');
  }
  if (await evalJs("!!document.getElementById('statsBtn')")) {
    await evalJs("document.getElementById('statsBtn').click(); 'stats'");
    let statsText = '';
    const statsT0 = Date.now();
    while (Date.now() - statsT0 < 30000 && !(statsText && statsText.includes('Achievements') && statsText.includes('Level'))) {
      await sleep(600);
      statsText = await evalJs("document.getElementById('statsBox').textContent");
    }
    console.log('stats box:', statsText && statsText.replace(/\s+/g, ' ').slice(0, 140));
    if (!statsText || !statsText.includes('Achievements') || !statsText.includes('Level')) fail('stats box not populated with level/achievements');
  } else {
    console.log('stats page not present on this branch (skipped)');
  }
  if (await evalJs("!!document.getElementById('partyBtn')")) {
    await evalJs("document.getElementById('partyBtn').click(); 'party'");
    await sleep(1200);
    await evalJs("document.querySelector('[data-party=\"create\"]').click(); 'party-create'");
    let partyText = '';
    const partyT0 = Date.now();
    while (Date.now() - partyT0 < 15000 && !(partyText && partyText.includes('code'))) {
      await sleep(600);
      partyText = await evalJs("document.getElementById('partyBox').textContent");
    }
    console.log('party box:', partyText && partyText.replace(/\s+/g, ' ').slice(0, 120));
    if (!partyText || !partyText.includes('code')) fail('party panel did not create/show a party code');
    const partyIdStored = await evalJs("localStorage.getItem('frf_party')");
    if (!partyIdStored) fail('party id not persisted to localStorage');
  } else {
    console.log('party not present on this branch (skipped)');
  }
  if (await evalJs("'careerRound' in window.__frfDebug()")) {
    await evalJs("localStorage.removeItem('frf_career_v1'); 'career-reset'");
    await evalJs("document.getElementById('careerBtn').click(); 'career-open'");
    await sleep(800);
    const careerText = await evalJs("document.getElementById('careerBox').textContent");
    console.log('career box:', careerText && careerText.replace(/\s+/g, ' ').slice(0, 130));
    if (!careerText || !careerText.includes('Round 1')) fail('career panel did not show round 1');
    await evalJs("document.querySelector('[data-career=\"next\"]').click(); 'career-go'");
    let carRacing = false;
    const car0 = Date.now();
    while (Date.now() - car0 < 45000 && !carRacing) {
      await sleep(1000);
      const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online })");
      try { const j = JSON.parse(d); if ((j.s === 'racing' || j.s === 'countdown') && j.o === false) carRacing = true; } catch {}
    }
    if (!carRacing) fail('career race did not start offline');
    await evalJs("window.__frfAutoDrive(true); 'auto-career'");
    await evalJs("window.__frfSeek(window.__frfDebug().trackLen * (parseInt(document.getElementById('lapsSelect').value, 10) - 0.03)); 'seek-career'");
    let carFin = false;
    const car1 = Date.now();
    while (Date.now() - car1 < 60000 && !carFin) {
      await sleep(1000);
      if ((await evalJs("window.__frfDebug().state")) === 'finished') carFin = true;
    }
    console.log('career race finished:', carFin);
    if (!carFin) fail('career race did not finish under autopilot');
    // showResults (which awards points) fires ~900ms after the finish state —
    // poll localStorage until the award lands instead of a fixed sleep.
    let carState = '{}';
    const car2 = Date.now();
    while (Date.now() - car2 < 10000) {
      carState = await evalJs("JSON.stringify(JSON.parse(localStorage.getItem('frf_career_v1') || '{}'))");
      try { if (JSON.parse(carState).round >= 1) break; } catch {}
      await sleep(500);
    }
    console.log('career state after finish:', carState.slice(0, 160));
    let carPtsOk = false;
    try { const j = JSON.parse(carState); carPtsOk = j.round === 1 && (j.points.You || 0) > 0; } catch {}
    if (!carPtsOk) fail('career points/round not persisted after finish: ' + carState);
    await evalJs("document.getElementById('menuBtn').click(); 'career-menu'");
    await sleep(1000);
    await evalJs("(() => { const s = document.getElementById('trackSelect'); s.value = 'harbor'; s.dispatchEvent(new Event('change')); document.querySelector('[data-mode=\"circuit\"]').click(); return 'restored'; })()");
    await sleep(600);
  } else {
    console.log('career mode not present on this branch (skipped)');
  }

  if (await evalJs("!!document.getElementById('weatherSelect')")) {
    await evalJs("(() => { const s = document.getElementById('weatherSelect'); s.value = 'rain'; s.dispatchEvent(new Event('change')); return 'weather-rain'; })()");
    await sleep(600);
    const wRain = await evalJs("window.__frfDebug() ? window.__frfDebug().weather : null");
    console.log('weather after rain select:', wRain);
    if (wRain !== 'rain') fail('weather select did not switch state.weather to rain');
    await evalJs("(() => { const s = document.getElementById('weatherSelect'); s.value = 'clear'; s.dispatchEvent(new Event('change')); return 'weather-clear'; })()");
    await sleep(300);
  } else {
    console.log('weather select not present on this branch (skipped)');
  }
  if (await evalJs("!!document.querySelector('#trackSelect option[value=\"ice\"]')")) {
    await evalJs("(() => { const s = document.getElementById('trackSelect'); s.value = 'ice'; s.dispatchEvent(new Event('change')); return 'sel-ice'; })()");
    await sleep(1200);
    const iceTrack = await evalJs("window.__frfDebug() ? window.__frfDebug().track : null");
    console.log('track after ice select:', iceTrack);
    if (iceTrack !== 'ice') fail('ice track select did not switch track');
    await evalJs("(() => { const s = document.getElementById('trackSelect'); s.value = 'harbor'; s.dispatchEvent(new Event('change')); return 'sel-harbor'; })()");
    await sleep(800);
  } else {
    console.log('ice track not present on this branch (skipped)');
  }
  await evalJs("document.querySelector('[data-mode=\"timetrial\"]').click(); 'tt-mode'");
  // Seed a ghost recording from the menu-grid car pose (best-run replay data)
  await evalJs(`(() => {
    const d = window.__frfDebug();
    const samples = [];
    for (let i = 0; i <= 40; i++) samples.push({ t: i * 0.5, x: d.x + Math.sin(d.yaw) * i * 8, y: 0, z: d.z + Math.cos(d.yaw) * i * 8, yaw: d.yaw });
    localStorage.setItem('frf_ghost_' + d.track + '_' + document.getElementById('lapsSelect').value, JSON.stringify(samples));
    return 'seeded';
  })()`);
  await evalJs("document.getElementById('findRaceBtn').click(); 'tt-go'");
  let ttOk = false;
  const tt0 = Date.now();
  while (Date.now() - tt0 < 45000 && !ttOk) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, m: window.__frfDebug().mode })");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === false && j.m === 'timetrial') ttOk = true; } catch {}
  }
  console.log('time trial racing offline solo:', ttOk);
  if (!ttOk) fail('time trial did not start as local-only racing');
  let ghostOn = false;
  const g0 = Date.now();
  while (Date.now() - g0 < 10000 && !ghostOn) {
    await sleep(700);
    ghostOn = await evalJs("window.__frfDebug().ghostActive");
  }
  const ghostN = await evalJs("window.__frfDebug().ghostSamples");
  const ghostState = await evalJs("JSON.stringify({ s: window.__frfDebug().state, rt: window.__frfDebug().raceTime, g: window.__frfDebug().ghostActive, n: window.__frfDebug().ghostSamples })");
  console.log('ghost active while racing:', ghostOn, 'samples:', ghostN, 'state:', ghostState);
  if (!ghostOn) fail('ghost not active during time trial');
  const lapTimeText = await evalJs("document.getElementById('lapTimeTxt').textContent");
  console.log('lap time HUD:', lapTimeText);
  if (!lapTimeText || !/^\d+:\d{2}/.test(lapTimeText)) fail('lap time HUD not ticking in time trial');
  if (await evalJs("'photo' in window.__frfDebug()")) {
    await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true })); 'esc-photo'");
    await sleep(700);
    await evalJs("document.getElementById('photoBtn').click(); 'open-photo'");
    await sleep(800);
    const photoState = await evalJs("JSON.stringify({ p: window.__frfDebug().photo, cls: document.body.classList.contains('photo-mode') })");
    console.log('photo mode state:', photoState);
    let photoOk = false;
    try { const j = JSON.parse(photoState); photoOk = j.p === true && j.cls === true; } catch {}
    if (!photoOk) fail('photo mode did not enter');
    await evalJs("document.getElementById('photoExitBtn').click(); 'exit-photo'");
    await sleep(500);
    if (await evalJs("window.__frfDebug().photo")) fail('photo mode did not exit');
    await evalJs("document.getElementById('resumeBtn').click(); 'resume-photo'");
    await sleep(600);
  } else {
    console.log('photo mode not present on this branch (skipped)');
  }

  // Drive the opening checkpoints under autopilot so a ghost split registers.
  await evalJs("window.__frfAutoDrive(true); 'auto-early'");
  await sleep(30000);
  const splitVal = await evalJs("window.__frfDebug().lastSplit");
  console.log('last TT split delta vs ghost:', splitVal);
  if (splitVal === null || splitVal === undefined) fail('no checkpoint split delta recorded');

  // Complete the run under autopilot from a seek near the finish (3 laps):
  // best total, best lap and the ghost recording must all be saved.
  await evalJs("window.__frfAutoDrive(true); 'auto-on'");
  await evalJs("window.__frfSeek(window.__frfDebug().trackLen * (parseInt(document.getElementById('lapsSelect').value, 10) - 0.03)); 'seeked'");
  let finished = false;
  const f0 = Date.now();
  while (Date.now() - f0 < 90000 && !finished) {
    await sleep(1000);
    const st = await evalJs("window.__frfDebug().state");
    if (st === 'finished') finished = true;
  }
  console.log('time trial finished under autopilot:', finished);
  if (!finished) fail('autopilot did not finish the time trial');
  const saved = await evalJs("JSON.stringify({ best: parseFloat(localStorage.getItem('frf_best_' + window.__frfDebug().track + '_' + document.getElementById('lapsSelect').value) || '0'), bestLap: window.__frfDebug().ttBestLap, ghostLen: (localStorage.getItem('frf_ghost_' + window.__frfDebug().track + '_' + document.getElementById('lapsSelect').value) || '').length })");
  console.log('saved after finish:', saved);
  try {
    const j = JSON.parse(saved);
    if (!(j.best > 0 && j.bestLap > 0 && j.ghostLen > 100)) fail('best/best-lap/ghost not saved after finish: ' + saved);
  } catch (e) { if (!String(e.message).includes('saved')) fail('could not parse saved-state: ' + saved); }

  // Race Again after a Time Trial finish must stay local (no matchmaking)
  await sleep(2000);
  await evalJs("document.getElementById('againBtn').click(); 'again-tt'");
  let tt2Ok = false;
  const tt2t0 = Date.now();
  while (Date.now() - tt2t0 < 45000 && !tt2Ok) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, m: window.__frfDebug().mode })");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === false && j.m === 'timetrial') tt2Ok = true; } catch {}
  }
  console.log('race again stayed in time trial:', tt2Ok);
  if (!tt2Ok) fail('Race Again left time trial / did not restart locally');

  // Elimination mode: pick the card, race online solo in elimination mode
  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-elim'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit-elim'");
  await sleep(800);
  await evalJs("document.querySelector('[data-mode=\"elimination\"]').click(); 'elim-mode'");
  await evalJs("document.getElementById('findRaceBtn').click(); 'elim-go'");
  let elimOk = false;
  const elim0 = Date.now();
  while (Date.now() - elim0 < 45000 && !elimOk) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, m: window.__frfDebug().mode })");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === true && j.m === 'elimination') elimOk = true; } catch {}
  }
  console.log('elimination online racing:', elimOk);
  if (!elimOk) fail('elimination mode did not start online');
  const elimTxt = await evalJs("document.getElementById('elimTxt').textContent");
  console.log('elimination countdown HUD:', elimTxt);
  if (!elimTxt || !/^\d+s$/.test(elimTxt)) fail('elimination countdown row not ticking');

  // Offline ghost: force offline fallback (bad ws url), finish a circuit
  // race under autopilot, verify ghost saved, relaunch and see it replay.
  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-off'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit-off'");
  await sleep(800);
  await evalJs("localStorage.setItem('frf_ws_url', 'ws://127.0.0.1:1/race'); 'bad-ws'");
  await evalJs("document.querySelector('[data-mode=\"circuit\"]').click(); 'circuit-mode'");
  await evalJs("document.getElementById('findRaceBtn').click(); 'off-go'");
  let offOk = false;
  const off0 = Date.now();
  while (Date.now() - off0 < 45000 && !offOk) {
    await sleep(1000);
    const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, m: window.__frfDebug().mode })");
    try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === false && j.m === 'circuit') offOk = true; } catch {}
  }
  console.log('offline circuit racing:', offOk);
  if (!offOk) fail('offline fallback race did not start');
  await evalJs("window.__frfAutoDrive(true); 'auto-off'");
  await evalJs("window.__frfSeek(window.__frfDebug().trackLen * (parseInt(document.getElementById('lapsSelect').value, 10) - 0.03)); 'seek-off'");
  let offFin = false;
  const off1 = Date.now();
  while (Date.now() - off1 < 60000 && !offFin) {
    await sleep(1000);
    if ((await evalJs("window.__frfDebug().state")) === 'finished') offFin = true;
  }
  console.log('offline race finished:', offFin);
  if (!offFin) fail('offline race did not finish under autopilot');
  const offSaved = await evalJs("JSON.stringify({ ghostLen: (localStorage.getItem('frf_ghost_circuit_' + window.__frfDebug().track + '_' + document.getElementById('lapsSelect').value) || '').length })");
  console.log('offline ghost saved:', offSaved);
  try { const j = JSON.parse(offSaved); if (!(j.ghostLen > 100)) fail('offline ghost recording not saved: ' + offSaved); } catch (e) { fail('offline ghost parse: ' + offSaved); }
  await sleep(1500);
  await evalJs("document.getElementById('againBtn').click(); 'again-off'");
  let ghost2 = false, lastDbg = '';
  const off2 = Date.now();
  while (Date.now() - off2 < 60000 && !ghost2) {
    await sleep(1000);
    try { lastDbg = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, g: window.__frfDebug().ghostSamples, ga: window.__frfDebug().ghostActive })"); const j = JSON.parse(lastDbg); if (j.s === 'racing' && j.g >= 2) ghost2 = true; } catch {}
  }
  console.log('offline ghost replaying after relaunch:', ghost2, 'last debug:', lastDbg);
  if (!ghost2) fail('offline ghost did not load on relaunch');
  await evalJs("localStorage.removeItem('frf_ws_url'); 'ws-restored'");

  // Track editor: enter builder, click 4 ground points, race the custom track.
  if (await evalJs("'editorPoints' in window.__frfDebug()")) {
    await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-ed'");
    await sleep(600);
    await evalJs("document.getElementById('quitBtn').click(); 'quit-ed'");
    await sleep(1000);
    await evalJs("document.getElementById('editorBtn').click(); 'open-editor'");
    await sleep(1200);
    await evalJs("document.getElementById('editorClearBtn').click(); 'editor-clear'");
    await sleep(400);
    const clickAt = async (fx, fy) => evalJs(`(() => { const c = document.querySelector('#game-container canvas'); const r = c.getBoundingClientRect(); c.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * ${fx}, clientY: r.top + r.height * ${fy}, bubbles: true })); return 'pt'; })()`);
    for (const [fx, fy] of [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]) { await clickAt(fx, fy); await sleep(500); }
    const edPts = await evalJs("window.__frfDebug().editorPoints");
    console.log('editor points after clicks:', edPts);
    if (!(edPts >= 4)) fail('editor canvas clicks did not add points');
    await evalJs("document.getElementById('editorRaceBtn').click(); 'race-custom'");
    let custOk = false;
    const c0 = Date.now();
    while (Date.now() - c0 < 45000 && !custOk) {
      await sleep(1000);
      const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, t: window.__frfDebug().track })");
      try { const j = JSON.parse(d); if ((j.s === 'racing' || j.s === 'countdown') && j.t === 'custom') custOk = true; } catch {}
    }
    console.log('custom track racing:', custOk);
    if (!custOk) fail('custom track race did not start');
  } else {
    console.log('track editor not present on this branch (skipped)');
  }

  const custOptState = await evalJs("JSON.stringify({ o: !!document.getElementById('customTrackOpt'), h: document.getElementById('customTrackOpt') ? document.getElementById('customTrackOpt').hidden : null })");
  let custOptOk = false;
  try { const j = JSON.parse(custOptState); custOptOk = j.o && j.h === false; } catch {}
  if (custOptOk) {
    await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-cust'");
    await sleep(600);
    await evalJs("document.getElementById('quitBtn').click(); 'quit-cust'");
    await sleep(1000);
    await evalJs("(() => { const s = document.getElementById('trackSelect'); s.value = 'custom'; s.dispatchEvent(new Event('change')); return 'sel-custom'; })()");
    await sleep(800);
    await evalJs("document.getElementById('findRaceBtn').click(); 'cust-online-go'");
    let custOnline = false;
    const co0 = Date.now();
    while (Date.now() - co0 < 60000 && !custOnline) {
      await sleep(1500);
      const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online, t: window.__frfDebug().track })");
      try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === true && j.t === 'custom') custOnline = true; } catch {}
    }
    console.log('custom track online racing:', custOnline);
    if (!custOnline) fail('custom track online race did not start');
  }

  if (await evalJs("'driftScore' in window.__frfDebug()")) {
    await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc-drift'");
    await sleep(600);
    await evalJs("document.getElementById('quitBtn').click(); 'quit-drift'");
    await sleep(1000);
    await evalJs("localStorage.setItem('frf_ws_url', 'ws://127.0.0.1:1/race'); 'bad-ws-drift'");
    await evalJs("document.querySelector('[data-mode=\"drift\"]').click(); 'drift-mode'");
    await sleep(300);
    await evalJs("document.getElementById('findRaceBtn').click(); 'drift-go'");
    let driftRacing = false;
    const d0 = Date.now();
    while (Date.now() - d0 < 45000 && !driftRacing) {
      await sleep(1000);
      const d = await evalJs("JSON.stringify({ s: window.__frfDebug().state, o: window.__frfDebug().online })");
      try { const j = JSON.parse(d); if (j.s === 'racing' && j.o === false) driftRacing = true; } catch {}
    }
    if (!driftRacing) fail('offline drift race did not start');
    await evalJs("window.__frfAutoDrive(true); window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true })); 'auto-drift'");
    let driftScored = 0;
    const d1 = Date.now();
    while (Date.now() - d1 < 40000 && !driftScored) {
      await sleep(1500);
      driftScored = await evalJs("window.__frfDebug().driftScore");
    }
    console.log('offline driftScore:', driftScored);
    if (!driftScored) fail('drift mode did not score under autopilot+drift key');
    await evalJs("localStorage.removeItem('frf_ws_url'); 'ws-restored-drift'");
  } else {
    console.log('drift mode not present on this branch (skipped)');
  }

  if (await evalJs("'serviceWorker' in navigator")) {
    let swOk = false;
    const sw0 = Date.now();
    while (Date.now() - sw0 < 15000 && !swOk) {
      await sleep(1000);
      swOk = await evalJs("(async () => { const r = await navigator.serviceWorker.getRegistration(); return !!(r && r.active); })()");
    }
    console.log('service worker active:', swOk);
    if (!swOk) fail('service worker did not activate');
  } else {
    console.log('service workers unsupported here (skipped)');
  }

  if (errors.length) fail('page errors captured:\n' + errors.join('\n'));
  console.log('\nBROWSER SMOKE PASSED (boot, FIND RACE, countdown/GO, racing — zero page errors)');
  server.kill(); edge.kill();
  process.exit(0);
} catch (e) {
  fail(e.stack || String(e));
}
