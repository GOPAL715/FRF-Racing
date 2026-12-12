#!/usr/bin/env node
/**
 * FRF Race — development automation loop.
 *
 * Protocol (per cycle):  sync (pull + push FIRST) -> clarify (ask before
 * starting anything that needs your input) -> implement -> verify -> done.
 *
 * Commands:
 *   node automation/automation.mjs status   roadmap + git ahead/behind summary
 *   node automation/automation.mjs sync     fetch + pull --ff-only + push (bounded, non-interactive)
 *   node automation/automation.mjs next     sync, then pick the next roadmap item
 *                                           (asks its needsInput question before starting)
 *   node automation/automation.mjs done <id>  run the item's verify commands;
 *                                           on success mark it done in roadmap.json
 *   node automation/automation.mjs answer <id> <text...>  record a needsInput answer
 *   node automation/automation.mjs defer <id>             park an item (skipped by next)
 *   node automation/automation.mjs branch <id>            sync, then create+checkout feat/<id>
 *   node automation/automation.mjs land <id> [message]    verify, mark done, commit, push the
 *                                   feat/<id> branch, return to main (merge stays manual)
 *   node automation/automation.mjs batch-status           roadmap phases + their feat branches
 *
 * Failure policy: if pull/push fails (e.g. expired GitHub credential), the
 * script STOPS and asks before doing anything else. In a non-interactive
 * shell (no TTY) it cannot ask, so it exits 2 with the reason — re-run it in
 * a terminal, or fix the blocker and re-run. Nothing is force-pushed, rebased
 * or discarded automatically; a dirty tree stops the sync until committed.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROADMAP_PATH = join(ROOT, 'automation', 'roadmap.json');

function loadRoadmap() { return JSON.parse(readFileSync(ROADMAP_PATH, 'utf8')); }
function saveRoadmap(r) { r.updatedAt = new Date().toISOString().slice(0, 10); writeFileSync(ROADMAP_PATH, JSON.stringify(r, null, 2) + '\n'); }

function git(args, timeoutMs = 30000) {
  try {
    const out = execFileSync('git', args, {
      cwd: ROOT, encoding: 'utf8', timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out: String(out).trim() };
  } catch (e) {
    let out = ((e.stdout || '') + (e.stderr || '')).toString().trim();
    const hint = e.code === 'ETIMEDOUT' ? ' (timed out — likely awaiting a credential prompt; check the credential/store)' : '';
    if (process.env.FRF_GIT_TOKEN) out = out.split(process.env.FRF_GIT_TOKEN).join('***'); // never echo secrets
    return { ok: false, out: (out || e.message) + hint };
  }
}

/** Ask on stdin if interactive; null when there is no TTY to answer on. */
async function ask(question) {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim(); }
  catch { return null; }
  finally { rl.close(); }
}

/** Stop-and-ask gate: returns true only if the user explicitly says yes. */
async function stopAndAsk(reason) {
  console.error('\nSTOPPED — ' + reason);
  const a = await ask('Continue anyway (local-only, commits stay queued)? [y/N] ');
  if (a && /^y(es)?$/i.test(a)) { console.log('(continuing local-only)'); return true; }
  console.log('Re-run after fixing the issue, or run interactively to override.');
  process.exit(2);
}

/** Push a ref, bypassing the credential helper when FRF_GIT_TOKEN is set
 *  (e.g. read from the OS credential store) — needed where GCM/askpass hangs
 *  on refresh. Updates the local tracking ref after URL pushes to main. */
function pushRef(refName) {
  const envToken = process.env.FRF_GIT_TOKEN || '';
  if (envToken) {
    const urlRes = git(['remote', 'get-url', 'origin']);
    const base = urlRes.ok ? urlRes.out.split('\n')[0].trim() : '';
    const tokenUrl = base.startsWith('https://github.com/')
      ? 'https://x-access-token:' + envToken + '@github.com' + base.slice('https://github.com'.length)
      : '';
    if (tokenUrl) {
      const res = git(['push', tokenUrl, refName], 90000);
      if (res.ok && refName === 'main') git(['update-ref', 'refs/remotes/origin/main', 'HEAD']); // URL pushes don't update tracking ref
      return res;
    }
  }
  return git(['push', 'origin', refName], 90000);
}

async function sync() {
  const dirty = git(['status', '--porcelain']);
  if (dirty.ok && dirty.out) {
    console.error('Working tree has uncommitted changes:\n' + dirty.out.split('\n').slice(0, 10).join('\n'));
    const a = await ask('Checkpoint-commit them before syncing? type "commit" to commit-all, anything else aborts: ');
    if (a === 'commit') {
      const c = git(['add', '-A']);
      const cm = c.ok ? git(['commit', '-m', 'automation: checkpoint before sync']) : c;
      if (!cm.ok) return stopAndAsk('checkpoint commit failed: ' + cm.out);
      console.log('checkpoint committed');
    } else {
      console.log('Stopped with a dirty tree. Commit your work, then re-run.');
      process.exit(2);
    }
  }

  console.log('sync: fetch…');
  const f = git(['fetch', 'origin'], 30000);
  if (!f.ok && !(await stopAndAsk('fetch failed:\n' + f.out))) return;

  console.log('sync: pull --ff-only…');
  const p = git(['pull', '--ff-only'], 30000);
  if (!p.ok && !(await stopAndAsk('pull failed (diverged or network):\n' + p.out))) return;
  if (p.ok && p.out && !p.out.includes('Already up to date')) console.log('  pulled: ' + p.out.split('\n').pop());

  const ahead = git(['rev-list', '--count', '@{u}..HEAD']);
  const n = ahead.ok ? parseInt(ahead.out, 10) : 0;
  if (n > 0) {
    console.log(`sync: pushing ${n} commit(s)…`);
    const push = pushRef('main');
    if (!push.ok && !(await stopAndAsk('push failed (expired credential?):\n' + push.out))) return;
    if (push.ok) console.log('  pushed');
  } else {
    console.log('sync: nothing to push');
  }
  console.log('sync: OK (in sync with origin)');
}

function showStatus(r) {
  const g = { done: [], todo: [], blocked: [], deferred: [] };
  for (const it of r.items) (g[it.status] || g.todo).push(it);
  console.log(`Roadmap — ${g.done.length} done, ${g.todo.length} todo, ${g.blocked.length} blocked, ${g.deferred.length} deferred\n`);
  for (const it of g.blocked) console.log(`  BLOCKED  ${it.id}: ${it.title}\n           ${it.blocker || ''}`);
  for (const it of g.deferred) console.log(`  deferred ${it.id}: ${it.title}`);
  for (const it of g.todo) console.log(`  TODO     ${it.id}: ${it.title}${it.needsInput ? '  [needs your input]' : ''}`);
  for (const it of g.done) console.log(`  done     ${it.id}`);
  const sb = git(['status', '--short', '--branch']);
  if (sb.ok) console.log('\ngit: ' + sb.out.split('\n')[0]);
}

async function next() {
  await sync();
  const r = loadRoadmap();
  const blocked = r.items.filter(i => i.status === 'blocked');
  if (blocked.length) {
    console.log('\nBlocked item(s) first:');
    for (const b of blocked) console.log(`  ${b.id}: ${b.title}\n    ${b.blocker || ''}`);
    const a = await ask('Start the next todo item anyway? [y/N] ');
    if (!a || !/^y(es)?$/i.test(a)) { console.log('Stopped at blocked item. Unblock it, then re-run `next`.'); process.exit(2); }
  }
  const item = r.items.find(i => i.status === 'todo');
  if (!item) { console.log('\nRoadmap complete — nothing left on the list.'); return; }

  if (item.needsInput && !r.answers[item.id]) {
    console.log(`\nNext item needs your input before starting:\n  ${item.id}: ${item.title}\n  Q: ${item.needsInput}`);
    const a = await ask('Your answer (empty to defer): ');
    if (a === null) { console.log('No TTY to answer on — re-run in a terminal, or reply in chat with the answer.'); process.exit(2); }
    if (!a) { console.log('Deferred. Item stays on the roadmap; re-run `next` when ready.'); process.exit(2); }
    r.answers[item.id] = a;
    saveRoadmap(r);
    console.log(`Recorded answer for ${item.id}.`);
  }
  console.log(`\nREADY TO START: ${item.id} — ${item.title}`);
  if (item.notes) console.log('  notes: ' + item.notes);
  if (item.needsInput) console.log('  your answer: ' + r.answers[item.id]);
  if (item.verify && item.verify.length) console.log('  verify: ' + item.verify.join(' && '));
  console.log('\nImplement, run tests, then: node automation/automation.mjs done ' + item.id);
}

async function done(id) {
  if (!id) { console.error('usage: node automation/automation.mjs done <item-id>'); process.exit(1); }
  const r = loadRoadmap();
  const item = r.items.find(i => i.id === id);
  if (!item) { console.error('unknown item: ' + id); process.exit(1); }
  if (item.status === 'done') { console.log(item.id + ' is already done'); return; }
  for (const cmd of item.verify || []) {
    console.log(`verify: ${cmd}`);
    try {
      execFileSync(cmd, { cwd: ROOT, stdio: 'inherit', shell: true, timeout: 900000 });
    } catch {
      console.error(`VERIFY FAILED: ${cmd} — ${item.id} stays ${item.status}`);
      process.exit(1);
    }
  }
  item.status = 'done';
  delete item.blocker;
  item.doneAt = new Date().toISOString().slice(0, 10);
  saveRoadmap(r);
  console.log(`\n${item.id} marked done. Commit roadmap.json together with the change.`);
}

function answer(id, text) {
  if (!id || !text) { console.error('usage: node automation/automation.mjs answer <id> <answer text...>'); process.exit(1); }
  const r = loadRoadmap();
  const item = r.items.find(i => i.id === id);
  if (!item) { console.error('unknown item: ' + id); process.exit(1); }
  r.answers[id] = text;
  saveRoadmap(r);
  console.log(`recorded answer for ${id}: ${text}`);
}

function defer(id) {
  if (!id) { console.error('usage: node automation/automation.mjs defer <item-id>'); process.exit(1); }
  const r = loadRoadmap();
  const item = r.items.find(i => i.id === id);
  if (!item) { console.error('unknown item: ' + id); process.exit(1); }
  item.status = 'deferred';
  saveRoadmap(r);
  console.log(`deferred ${id} (record an answer, then it can be undeferred by editing roadmap.json status back to todo)`);
}

/** Phase work on its own branch: sync main first, then create/checkout feat/<id>. */
async function branch(id) {
  if (!id) { console.error('usage: node automation/automation.mjs branch <phase-id>'); process.exit(1); }
  const r = loadRoadmap();
  const item = r.items.find(i => i.id === id);
  if (!item) { console.error('unknown item: ' + id); process.exit(1); }
  await sync();
  const name = 'feat/' + id;
  const exists = git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + name]);
  const co = exists.ok ? git(['checkout', name]) : git(['checkout', '-b', name]);
  if (!co.ok) { console.error('STOPPED — checkout failed:\n' + co.out); process.exit(2); }
  console.log(`\nOn ${name} — ${item.title}`);
  if (item.needsInput && !r.answers[id]) console.log('  needsInput: ' + item.needsInput + ' (answer via: node automation/automation.mjs answer ' + id + ' <text>)');
  console.log('Implement, then: node automation/automation.mjs land ' + id + ' "<commit message>"');
}

/** Verify -> mark done -> commit -> push feat branch -> back to main (merge stays manual). */
async function land(id, message) {
  if (!id) { console.error('usage: node automation/automation.mjs land <phase-id> [message...]'); process.exit(1); }
  const r = loadRoadmap();
  const item = r.items.find(i => i.id === id);
  if (!item) { console.error('unknown item: ' + id); process.exit(1); }
  const name = 'feat/' + id;
  const cur = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!cur.ok || cur.out !== name) {
    console.error(`STOPPED — expected branch ${name}, currently on ${cur.ok ? cur.out : '?'} (run: node automation/automation.mjs branch ${id})`);
    process.exit(2);
  }
  const verify = item.verify === undefined ? ['node server/test.js'] : item.verify;
  for (const cmd of verify) {
    console.log('verify: ' + cmd);
    try {
      execFileSync(cmd, { cwd: ROOT, stdio: 'inherit', shell: true, timeout: 900000 });
    } catch {
      console.error(`VERIFY FAILED: ${cmd} — ${id} stays on ${name} for fixing (re-run land after)`);
      process.exit(1);
    }
  }
  item.status = 'done';
  delete item.blocker;
  item.doneAt = new Date().toISOString().slice(0, 10);
  saveRoadmap(r);

  git(['add', '-A']);
  const staged = git(['diff', '--cached', '--name-only']);
  if (!staged.ok || !staged.out) { console.error('STOPPED — nothing to commit (no changes besides roadmap?)'); process.exit(2); }
  const msg = message && message.trim() ? message.trim() : `phase(${id}): ${item.title}`;
  const cm = git(['commit', '-m', msg]);
  if (!cm.ok) { console.error('STOPPED — commit failed:\n' + cm.out); process.exit(2); }
  console.log('committed on ' + name);

  const push = pushRef(name);
  if (!push.ok && !(await stopAndAsk('push of ' + name + ' failed:\n' + push.out))) return;
  if (push.ok) console.log('pushed ' + name + ' (merge manually when ready)');

  git(['checkout', 'main']);
  git(['branch', '-D', name]); // remote branch preserved for review/merge
  console.log(`\nLanded ${id} on ${name} (local branch removed, remote kept). Back on main.`);
}

function batchStatus() {
  const r = loadRoadmap();
  const branches = git(['branch', '-a']);
  const list = branches.ok ? branches.out : '';
  console.log('Phase branches (local/remote):');
  const feat = list.split('\n').map(s => s.trim().replace(/^\*\s*/, '')).filter(s => s.includes('feat/'));
  if (!feat.length) console.log('  (none yet)');
  for (const b of feat) console.log('  ' + b);
  console.log('');
  showStatus(r);
}

const cmd = process.argv[2] || 'status';
if (cmd === 'status') showStatus(loadRoadmap());
else if (cmd === 'sync') await sync();
else if (cmd === 'next') await next();
else if (cmd === 'done') await done(process.argv[3]);
else if (cmd === 'answer') answer(process.argv[3], process.argv.slice(4).join(' ').trim());
else if (cmd === 'defer') defer(process.argv[3]);
else if (cmd === 'branch') await branch(process.argv[3]);
else if (cmd === 'land') await land(process.argv[3], process.argv.slice(4).join(' '));
else if (cmd === 'batch-status') batchStatus();
else { console.error('usage: node automation/automation.mjs <status|sync|next|done <id>|answer <id> <text>|defer <id>|branch <id>|land <id> [msg]|batch-status>'); process.exit(1); }
