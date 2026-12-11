'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-vault-'));
process.env.REBGENT_VAULT = tmp;
const vault = require('../engine/vault.cjs');
const { brief } = require('../engine/brief.cjs');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('ensure() sets up an Obsidian-style vault', () => {
  vault.ensure();
  for (const f of ['Home.md', 'Standing notes.md']) assert.ok(fs.existsSync(path.join(tmp, f)), f);
  for (const d of ['Projects', 'Runs', 'Councils', 'Agents']) assert.ok(fs.statSync(path.join(tmp, d)).isDirectory(), d);
  assert.match(vault.read('Home.md'), /\[\[Standing notes\]\]/);
});

test('appendUnder adds to the right section and keeps the rest', () => {
  fs.writeFileSync(path.join(tmp, 'a.md'), '# A\n\n## One\n- x\n\n## Two\n- y\n');
  vault.appendUnder('a.md', 'One', ['- x2']);
  vault.appendUnder('a.md', 'Three', ['- z']);
  const t = vault.read('a.md');
  assert.ok(t.indexOf('- x2') > t.indexOf('- x') && t.indexOf('- x2') < t.indexOf('## Two'), t);
  assert.match(t, /## Two\n- y\n/);
  assert.match(t, /## Three\n- z\n$/);
});

test('notes cannot be read or written outside the vault', () => {
  assert.strictEqual(vault.read('../../etc/passwd'), null);
  assert.throws(() => vault.appendUnder('../escape.md', 'X', ['- y']), /outside the vault/);
});

test('extractLessons reads the bullets agents hand back', () => {
  const s = 'Changed a.js.\n\n**Notes for the team memory:**\n- Tests use node:test, not jest\n- Dates are UTC everywhere\n';
  assert.deepStrictEqual(vault.extractLessons(s), ['Tests use node:test, not jest', 'Dates are UTC everywhere']);
  assert.deepStrictEqual(vault.extractLessons('Done.\nNotes for the team memory: none'), []);
  assert.deepStrictEqual(vault.extractLessons('Done.'), []);
});

test('a run is written to the vault and comes back in the next brief', () => {
  const labels = { claude: 'Claude', codex: 'Codex' };
  const rel = vault.recordRun({
    run: { root: '/home/x/shop' },
    tasks: { claude: 'add cart', codex: 'test cart' },
    mode: 'split',
    state: {
      claude: { ms: 21000, done: { ok: true, summary: 'Added cart.js.\nNotes for the team memory:\n- Prices are stored in cents' }, result: { files: ['cart.js'] } },
      codex: { ms: 40000, done: { ok: true, summary: 'Wrote tests.\nNotes for the team memory: none' }, result: { files: ['cart.test.js'] } },
    },
    merged: ['claude', 'codex'],
    conflicts: [],
    tests: { ok: true },
    mergedBranch: 'rebgent/1/merged',
    labels,
  });
  assert.match(rel, /^Runs\/.* shop\.md$/);
  const note = vault.read(rel);
  assert.match(note, /type: run/);
  assert.match(note, /\[\[Projects\/shop\]\]/);
  assert.match(note, /\[\[Agents\/Claude\]\]/);
  const proj = vault.read('Projects/shop.md');
  assert.match(proj, /## Lessons\n- Prices are stored in cents \(Claude/);
  assert.match(proj, /## Run history\n- .*Claude, Codex · ok/);
  assert.match(vault.read('Agents/Codex.md'), /## Took part in\n- /);
  assert.match(vault.read('Home.md'), /## Recent\n- .*run on \[\[Projects\/shop\]\]/);

  const mem = vault.memoryFor({ repoName: 'shop' });
  assert.match(mem, /Standing notes/);
  assert.match(mem, /Prices are stored in cents/);
  const b = brief('claude', { claude: 'add checkout', codex: 'test checkout' }, 'split', mem);
  assert.match(b, /Team memory/);
  assert.match(b, /Prices are stored in cents/);
  assert.match(b, /Notes for the team memory:/);
});

test('a council decision is saved and every later agent sees it', () => {
  const rel = vault.recordCouncil({
    question: 'Postgres or SQLite for shop?',
    members: ['claude', 'codex'],
    summary: '## Answer\nSQLite for now (2 of 2).\n## Agreed by everyone\nSmall data.\n## Still disagreed\nNone\n## Confidence\nhigh',
    writer: 'claude',
    signoffs: { claude: { verdict: 'AGREE', note: '' }, codex: { verdict: 'AGREE', note: '' } },
    transcript: '## Round 1\n...',
    repoPath: '/home/x/shop',
    labels: { claude: 'Claude', codex: 'Codex' },
  });
  assert.match(rel, /^Councils\/.*Postgres or SQLite for shop\.md$/);
  assert.match(vault.read(rel), /agreement: "2\/2"/);
  assert.match(vault.read('Projects/shop.md'), /## Decisions\n- .*SQLite for now/);
  const mem = vault.memoryFor({ repoName: 'shop' });
  assert.match(mem, /Recent council decisions\n- \*\*Postgres or SQLite for shop\?\*\*: SQLite for now/);
});

test('memoryFor stays inside its budget', () => {
  vault.appendUnder('Standing notes.md', 'Long', Array.from({ length: 400 }, (_, i) => `- rule number ${i} with some words`));
  const mem = vault.memoryFor({ repoName: 'shop', budget: 1500 });
  assert.ok(mem.length <= 1502, mem.length);
});

test('notes app: links resolve like Obsidian, backlinks find the linking line', () => {
  vault.create('Ideas', 'Projects');
  fs.writeFileSync(path.join(tmp, 'Projects', 'Ideas.md'), '# Ideas\n\nSee [[shop]] and [[Projects/shop|the shop]] and [[Nowhere]]. #idea\n');
  const notes = vault.index();
  const ideas = notes.find((n) => n.path === 'Projects/Ideas.md');
  assert.deepStrictEqual(ideas.links, ['Projects/shop.md']);
  assert.deepStrictEqual(ideas.unresolved, ['Nowhere']);
  assert.ok(ideas.tags.includes('idea'));
  const back = vault.backlinks('Projects/shop.md').find((b) => b.path === 'Projects/Ideas.md');
  assert.ok(back && /See \[\[shop\]\]/.test(back.lines[0]));
});

test('notes app: search finds titles and lines', () => {
  const r = vault.search('stored in cents');
  assert.ok(r.some((x) => x.path === 'Projects/shop.md' && /cents/.test(x.lines[0])));
  assert.ok(vault.search('ideas')[0].inTitle);
  assert.deepStrictEqual(vault.search('   '), []);
});

test('notes app: rename updates every link; trash keeps the file', () => {
  const p = vault.rename('Projects/Ideas.md', 'Idea board');
  assert.strictEqual(p, 'Projects/Idea board.md');
  assert.match(vault.read(p), /^# Idea board\n/);
  fs.writeFileSync(path.join(tmp, 'Linker.md'), 'Go to [[Idea board#Top|board]] or [[Projects/Idea board]].\n');
  const p2 = vault.rename('Projects/Idea board.md', 'Board');
  assert.strictEqual(vault.read('Linker.md'), 'Go to [[Board#Top|board]] or [[Projects/Board]].\n');
  assert.throws(() => vault.rename(p2, 'shop'), /already exists/);
  const dest = vault.trash(p2);
  assert.match(dest, /^\.trash\//);
  assert.ok(fs.existsSync(path.join(tmp, dest)));
  assert.ok(!vault.listNotes().some((n) => n.path === p2));
  assert.strictEqual(vault.create('Board', 'Projects'), 'Projects/Board.md');
  assert.strictEqual(vault.create('Board', 'Projects'), 'Projects/Board 2.md');
});
