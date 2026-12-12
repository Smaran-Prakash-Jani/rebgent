'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { preview, prepare, slugFor } = require('../engine/projects.cjs');

function sandbox() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-proj-')));
  for (const d of ['units', 'airly-os', 'airly-os-website', 'app', 'Projects/shop-front']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.mkdirSync(path.join(home, 'airly-os-website', '.git'));
  return home;
}

test('folder named in the task is found; longer names win; common words ignored', (t) => {
  const home = sandbox();
  t.mock.method(os, 'homedir', () => home);
  assert.equal(preview({ text: 'fix rounding in units' }).path, path.join(home, 'units'));
  const w = preview({ text: 'add dark mode to the airly os website' });
  assert.equal(w.path, path.join(home, 'airly-os-website'));
  assert.equal(w.how, 'found');
  assert.equal(preview({ text: 'speed up shop-front checkout' }).path, path.join(home, 'Projects', 'shop-front'));
  assert.equal(preview({ text: 'build an app' }).how, 'new'); // "app" alone names nothing
});

test('a typed name wins; unknown name or no match makes a new folder', (t) => {
  const home = sandbox();
  t.mock.method(os, 'homedir', () => home);
  assert.equal(preview({ name: 'Airly OS', text: 'units' }).path, path.join(home, 'airly-os'));
  const n = preview({ name: 'Snake Game' });
  assert.deepEqual([n.how, n.path], ['new', path.join(home, 'rebgent-projects', 'snake-game')]);
  assert.equal(preview({ text: 'write a todo list with tests' }).path, path.join(home, 'rebgent-projects', 'todo-list'));
  assert.match(slugFor('', 'please build it'), /^project-\d+/);
});

test('prepare: new folder becomes a git repository with a first commit; existing commits untouched', () => {
  const home = sandbox();
  const dir = path.join(home, 'rebgent-projects', 'demo');
  const r = prepare(dir);
  assert.deepEqual(r.did, ['created the folder', 'started a git repository', 'made a first commit']);
  assert.equal(spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(), '1');
  assert.deepEqual(prepare(dir).did, []);
});
