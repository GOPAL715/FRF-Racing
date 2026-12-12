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
    // FRF_GIT_TOKEN (e.g. read from the OS credential store) bypasses the
    // credential helper — needed where GCM/askpass hangs on refresh.
    const envToken = process.env.FRF_GIT_TOKEN || '';
    let push;
    if (envToken) {
      const urlRes = git(['remote', 'get-url', 'origin']);
      const base = urlRes.ok ? urlRes.out.split('\n')[0].trim() : '';
      const tokenUrl = base.startsWith('https://github.com/')
        ? 'https://x-access-token:' + envToken + '@github.com' + base.slice('https://github.com'.length)
        : '';
      push = tokenUrl ? git(['push', tokenUrl, 'main'], 90000) : git(['push', 'origin', 'main'], 90000);
      if (push.ok && tokenUrl) git(['update-ref', 'refs/remotes/origin/main', 'HEAD']); // URL pushes don't update tracking ref
    } else {
      push = git(['push', 'origin', 'main'], 90000);
    }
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

const cmd = process.argv[2] || 'status';
if (cmd === 'status') showStatus(loadRoadmap());
else if (cmd === 'sync') await sync();
else if (cmd === 'next') await next();
else if (cmd === 'done') await done(process.argv[3]);
else if (cmd === 'answer') answer(process.argv[3], process.argv.slice(4).join(' ').trim());
else if (cmd === 'defer') defer(process.argv[3]);
else { console.error('usage: node automation/automation.mjs <status|sync|next|done <id>|answer <id> <text>|defer <id>>'); process.exit(1); }
