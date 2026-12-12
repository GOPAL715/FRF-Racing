#!/usr/bin/env node
// Captures README screenshots (menu / online race / time trial) with a real
// headless Edge via CDP against a locally spawned game server.
//   node automation/capture-screenshots.mjs
// Requires Edge at the standard Windows path; exits nonzero on any failure.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'docs', 'img');
const PORT = 3112;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fail = m => { console.error('SCREENSHOT FAIL:', m); cleanup(); process.exit(1); };

const server = spawn(process.execPath, ['server/server.js'], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore',
});
const BROWSER_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const browserExe = BROWSER_CANDIDATES.find(p => existsSync(p));
if (!browserExe) { console.error('SCREENSHOT FAIL: no Edge/Chrome found (set EDGE_PATH)'); server.kill(); process.exit(1); }
const edge = spawn(browserExe, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
  '--remote-debugging-port=9224',
  '--user-data-dir=C:/Users/gopal/AppData/Local/Temp/opencode/edge-profile-shots',
  '--window-size=1280,800', 'about:blank',
], { stdio: 'ignore' });
function cleanup() { try { server.kill(); } catch {} try { edge.kill(); } finally {} }

try {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/v1/health`); if (r.ok) break; } catch {}
    if (i === 39) fail('server did not start');
    await sleep(250);
  }
  const waitJson = async (url) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
      await sleep(300);
    }
    fail('timeout waiting for ' + url);
  };
  const targets = await waitJson('http://127.0.0.1:9224/json/list');
  const page = targets.find(t => t.type === 'page');
  if (!page) fail('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let msgId = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push('exception');
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') pageErrors.push('console');
  };
  const send = (method, params = {}) => new Promise(res => {
    const mid = ++msgId; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) fail('eval error: ' + expr);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async name => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const data = r.result && r.result.result ? r.result.result.data : (r.result && r.result.data);
    if (!data) fail('no screenshot data for ' + name);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, name), Buffer.from(data, 'base64'));
    const sz = statSync(join(OUT, name)).size;
    console.log(`captured ${name} (${Math.round(sz / 1024)} KB)`);
    if (sz < 20000) fail(name + ' suspiciously small');
  };

  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  let rows = 0;
  for (let i = 0; i < 60 && !rows; i++) { await sleep(500); rows = await evalJs("document.querySelectorAll('.lobby-row').length"); }
  if (!rows) fail('menu/lobby never rendered');
  await sleep(1500);
  await shot('menu.png');

  await evalJs("document.getElementById('findRaceBtn').click(); 'go'");
  let racing = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 60000 && !racing) {
    await sleep(1000);
    racing = (await evalJs("window.__frfDebug() ? window.__frfDebug().state : ''")) === 'racing';
  }
  if (!racing) fail('online race never reached racing');
  await evalJs("window.__frfAutoDrive(true); 'auto'");
  await sleep(6000);
  await shot('race.png');

  await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' })); 'esc'");
  await sleep(600);
  await evalJs("document.getElementById('quitBtn').click(); 'quit'");
  await sleep(800);
  await evalJs("document.querySelector('[data-mode=\"timetrial\"]').click(); 'tt'");
  await evalJs("document.getElementById('findRaceBtn').click(); 'tt-go'");
  let tt = false;
  const t1 = Date.now();
  while (Date.now() - t1 < 60000 && !tt) {
    await sleep(1000);
    tt = (await evalJs("window.__frfDebug() ? window.__frfDebug().state : ''")) === 'racing';
  }
  if (!tt) fail('time trial never reached racing');
  await evalJs("window.__frfAutoDrive(true); 'auto2'");
  await sleep(5000);
  await shot('timetrial.png');

  if (pageErrors.length) fail('page errors during capture: ' + pageErrors.join(','));
  console.log('\nSCREENSHOTS PASSED (docs/img/menu.png, race.png, timetrial.png)');
  cleanup();
  process.exit(0);
} catch (e) {
  fail(e.stack || String(e));
}
