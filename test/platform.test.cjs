'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../engine/platform.cjs');

test('platform: folders can be redirected (tests, portable installs)', () => {
  const old = process.env.REBGENT_HOME;
  process.env.REBGENT_HOME = path.join(os.tmpdir(), 'rebgent-home');
  const d = P.appDirs();
  assert.equal(d.data, path.join(os.tmpdir(), 'rebgent-home', 'data'));
  assert.equal(d.config, path.join(os.tmpdir(), 'rebgent-home', 'config'));
  if (old === undefined) delete process.env.REBGENT_HOME;
  else process.env.REBGENT_HOME = old;
});

test('platform: finds programs on PATH (node itself, and git)', () => {
  assert.ok(P.which(path.basename(process.execPath, path.extname(process.execPath))));
  assert.ok(P.which('git'));
  assert.equal(P.which('definitely-not-a-real-program-xyz'), null);
});

test('platform: cmd.exe quoting (Windows .cmd shims) escapes metacharacters and refuses line breaks', () => {
  assert.equal(P.escapeCmdArg('plain', false), '^"plain^"');
  assert.equal(P.escapeCmdArg('a&b', false), '^"a^&b^"');
  assert.equal(P.escapeCmdArg('say "hi"', false), '^"say^ \\^"hi\\^"^"');
  assert.match(P.escapeCmdArg('a&b', true), /\^\^\^&/); // escaped twice for npm shims
  assert.throws(() => P.escapeCmdArg('two\nlines', true), /line breaks/);
});

test('platform: sizes like 2G / 512M', () => {
  assert.equal(P.parseSize('2G'), 2 * 1024 ** 3);
  assert.equal(P.parseSize('512M'), 512 * 1024 ** 2);
  assert.equal(P.parseSize('1.5GiB'), 1.5 * 1024 ** 3);
  assert.equal(P.parseSize('nonsense'), null);
});

test('platform: shell commands run on this OS', async () => {
  const sh = P.shellCommand('echo rebgent-ok');
  const h = P.spawnCapped(sh.cmd, sh.args, { label: 't' });
  let out = '';
  h.child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((r) => h.child.on('close', r));
  assert.equal(code, 0);
  assert.match(out, /rebgent-ok/);
});

test('platform: process table sees this process and its memory', async () => {
  const table = await P.processTable();
  assert.ok(table.has(process.pid));
  assert.ok(P.treeRss(process.pid, table) > 10 * 1024 * 1024);
});

function hog(mode) {
  return new Promise((resolve) => {
    const old = process.env.REBGENT_MEMORY_CAP;
    if (mode) process.env.REBGENT_MEMORY_CAP = mode;
    // Grows to ~600 MB in a child; the cap is 150 MB.
    const code = 'const a=[];let i=0;const t=setInterval(()=>{a.push(Buffer.alloc(50*1024*1024,1));if(++i>12)clearInterval(t)},150);setTimeout(()=>{},8000)';
    const h = P.spawnCapped(process.execPath, ['-e', code], { memoryMax: '150M', label: 'hog' });
    if (old === undefined) delete process.env.REBGENT_MEMORY_CAP;
    else process.env.REBGENT_MEMORY_CAP = old;
    let over = null;
    h.onOverMemory((rss) => (over = rss));
    const started = Date.now();
    h.child.on('close', (code, signal) => resolve({ code, signal, over, mode: h.mode, ms: Date.now() - started }));
  });
}

test('platform: the watchdog stops an agent that goes over its memory cap', async () => {
  const r = await hog('watchdog');
  assert.equal(r.mode, 'watchdog');
  assert.ok(r.over > 150 * 1024 * 1024, `watchdog saw ${r.over}`);
  assert.ok(r.signal === 'SIGKILL' || r.code !== 0);
  assert.ok(r.ms < 7500, 'stopped before the hog finished on its own');
});

test('platform: systemd scopes stop a memory hog (Linux with systemd only)', { skip: !P.canUseScope() }, async () => {
  const r = await hog(null);
  assert.equal(r.mode, 'systemd');
  assert.ok(r.signal === 'SIGKILL' || r.code === 137 || r.code !== 0);
  assert.ok(r.ms < 7500);
});

test('platform: stop() ends the agent AND the processes it started', { skip: P.IS_WIN }, async () => {
  const marker = path.join(os.tmpdir(), `rebgent-tree-${process.pid}`);
  const sh = P.shellCommand(`sleep 30 & echo $! > ${marker}; sleep 30`);
  const h = P.spawnCapped(sh.cmd, sh.args, { memoryMax: '200M', label: 'tree' });
  for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
  const grandchild = Number(fs.readFileSync(marker, 'utf8'));
  h.stop();
  await new Promise((r) => h.child.on('close', r));
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(marker, { force: true });
  // A killed process can stay a zombie when nothing reaps it (PID 1 in many containers): it is not running.
  const alive = (() => {
    try {
      process.kill(grandchild, 0);
    } catch {
      return false;
    }
    try {
      return fs.readFileSync(`/proc/${grandchild}/stat`, 'utf8').split(') ').pop()[0] !== 'Z';
    } catch {
      return !fs.existsSync('/proc/self');
    }
  })();
  assert.equal(alive, false, 'background child was left running');
});
