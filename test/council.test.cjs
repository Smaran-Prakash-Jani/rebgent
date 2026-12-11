'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseSignoff, capWords, rotate, transcriptText } = require('../engine/council.cjs');
const { inside, compact, estimateTokens, stripThink } = require('../engine/miniagent.cjs');

test('council: speaking order rotates every round', () => {
  const m = ['claude', 'codex', 'gemini', 'local'];
  assert.deepEqual(rotate(m, 0), m);
  assert.deepEqual(rotate(m, 1), ['codex', 'gemini', 'local', 'claude']);
  assert.deepEqual(rotate(m, 4), m);
});

test('council: nobody can flood the others: answers are cut at the word limit', () => {
  const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(' ');
  const cut = capWords(long, 250);
  assert.equal(cut.split(' ').length, 250 + 6); // 250 words + the 6-word "[… cut at the word limit]"
  assert.match(cut, /cut at the word limit\]$/);
  assert.equal(capWords('short answer', 250), 'short answer');
});

test('council: transcript marks the reader\'s own answer and missing answers', () => {
  const t = transcriptText([{ kind: 'opening answers (blind)', order: ['codex', 'claude'], answers: { codex: 'A', claude: null }, words: 250 }], 'codex');
  assert.match(t, /### Codex \(you\)\nA/);
  assert.match(t, /### Claude\n\(no answer this round\)/);
  assert.ok(t.indexOf('Codex') < t.indexOf('Claude'));
});

test('council: sign-off verdicts are read from the first word', () => {
  assert.equal(parseSignoff('AGREE. Fair summary.').verdict, 'AGREE');
  assert.deepEqual(parseSignoff('**DISAGREE** — it drops my point about cost'), { verdict: 'DISAGREE', note: 'it drops my point about cost' });
  assert.equal(parseSignoff('I mostly agree').verdict, 'UNCLEAR');
});

test('built-in agent: tools cannot reach outside the project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-root-'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  assert.equal(inside(root, 'a.txt'), path.join(root, 'a.txt'));
  assert.equal(inside(root, 'new/dir/b.txt'), path.join(root, 'new/dir/b.txt'));
  assert.throws(() => inside(root, '../etc/passwd'), /outside the project/);
  assert.throws(() => inside(root, '/etc/passwd'), /outside the project/);
  if (process.platform !== 'win32') {
    // (creating symlinks on Windows needs extra rights)
    fs.symlinkSync('/etc', path.join(root, 'link'));
    assert.throws(() => inside(root, 'link/passwd'), /outside the project/);
  }
});

test('built-in agent: old tool output is dropped first when the context window fills', () => {
  const big = 'x'.repeat(20000);
  const msgs = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'task' },
    { role: 'tool', content: big },
    { role: 'tool', content: big },
    { role: 'tool', content: 'recent small' },
  ];
  const window = 8000; // tokens
  assert.ok(estimateTokens(msgs) > window * 0.6);
  const trimmed = compact(msgs, window);
  assert.ok(trimmed >= 1);
  assert.match(msgs[2].content, /removed to stay inside the context window/);
  assert.equal(msgs[1].content, 'task'); // the task itself is never dropped
  assert.equal(msgs[4].content, 'recent small');
  assert.ok(estimateTokens(msgs) <= window * 0.6);
});

test('built-in agent: <think> blocks from local models are removed', () => {
  assert.equal(stripThink('<think>hmm</think>\nAnswer'), 'Answer');
  assert.equal(stripThink('reasoning without an opening tag\n</think>\n\n## Answer\nYes'), '## Answer\nYes');
});
