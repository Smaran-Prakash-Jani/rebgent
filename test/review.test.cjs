'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const R = require('../engine/review.cjs');

test('review: reviewers are assigned in a ring, never to themselves', () => {
  assert.deepStrictEqual(R.assignReviewers(['claude', 'codex', 'gemini'], ['claude', 'codex', 'gemini']), [
    { author: 'claude', reviewer: 'codex' },
    { author: 'codex', reviewer: 'gemini' },
    { author: 'gemini', reviewer: 'claude' },
  ]);
  assert.deepStrictEqual(R.assignReviewers(['claude', 'codex'], ['claude', 'codex']), [
    { author: 'claude', reviewer: 'codex' },
    { author: 'codex', reviewer: 'claude' },
  ]);
  // an author that failed its own work is still reviewed, by someone who finished
  assert.deepStrictEqual(R.assignReviewers(['gemini'], ['claude', 'codex']), [{ author: 'gemini', reviewer: 'claude' }]);
  // nobody else to review
  assert.deepStrictEqual(R.assignReviewers(['claude'], ['claude']), []);
  // work is spread: two reviewers for three authors, nobody gets three
  const spread = R.assignReviewers(['a', 'b', 'c'], ['a', 'b']);
  assert.strictEqual(spread.length, 3);
  assert.ok(spread.every((p) => p.author !== p.reviewer));
});

test('review: findings are read from the JSON block and cleaned up', () => {
  const text = [
    'I read src/volume.js and the tests. Here is an example shape: {"file": "x"}.',
    '```json',
    JSON.stringify({
      verdict: 'approve',
      findings: [
        { file: 'b/src/volume.js', line: '7', severity: 'HIGH', problem: 'Divides by the wrong constant {oops}.', fix: 'Use LITRES_PER_GALLON.' },
        { path: './test/volume.test.js', line: 0, severity: 'style', issue: 'Name is vague.' },
        { file: 'src/a.js', severity: 'medium', problem: '' },
      ],
    }),
    '```',
  ].join('\n');
  const r = R.parseReview(text);
  assert.strictEqual(r.parsed, true);
  assert.strictEqual(r.findings.length, 2, 'the finding with no problem text is dropped');
  assert.deepStrictEqual(r.findings[0], { file: 'src/volume.js', line: 7, severity: 'bug', problem: 'Divides by the wrong constant {oops}.', fix: 'Use LITRES_PER_GALLON.' });
  assert.deepStrictEqual(r.findings[1], { file: 'test/volume.test.js', line: null, severity: 'nit', problem: 'Name is vague.', fix: '' });
  assert.strictEqual(r.verdict, 'changes', 'the verdict follows the findings, not what the reviewer wrote');

  const bare = R.parseReview('Looks right to me.\n{"verdict": "approve", "findings": []}');
  assert.deepStrictEqual(bare, { parsed: true, verdict: 'approve', findings: [] });
  assert.strictEqual(R.parseReview('No JSON here at all.').parsed, false);
  assert.strictEqual(R.parseReview('').parsed, false);
  // two blocks: the last one counts
  const two = R.parseReview('```json\n{"findings": [{"problem": "old"}]}\n```\nOn second thought:\n```json\n{"findings": []}\n```');
  assert.strictEqual(two.findings.length, 0);
});

test('review: the author answers every finding with FIXED or DISMISSED', () => {
  const r = R.parseResponses(['Done.', '1. FIXED: used the exact constant', '2) **DISMISSED** — the test already covers zero', '7. FIXED: out of range'].join('\n'), 3);
  assert.deepStrictEqual(r, [
    { status: 'fixed', note: 'used the exact constant' },
    { status: 'dismissed', note: 'the test already covers zero' },
    { status: 'unanswered', note: '' },
  ]);
});

test('review: prompts carry the task, the change and the test result', () => {
  const p = R.reviewPrompt({
    reviewer: 'codex',
    author: 'claude',
    tasks: { claude: 'Add src/volume.js', codex: 'Add src/area.js' },
    diff: '+const x = 1;',
    stat: ' 1 file changed, 1 insertion(+)',
    truncated: false,
    tests: { ok: false, code: 1, output: 'boom\n# pass 3\n# fail 1\n' },
  });
  assert.match(p, /You are Codex, reviewing Claude's work/);
  assert.match(p, /Add src\/volume\.js/);
  assert.match(p, /- Codex: Add src\/area\.js/);
  assert.match(p, /\+const x = 1;/);
  assert.match(p, /tests FAIL on this branch \(exit 1, # pass 3, # fail 1\)/);
  assert.match(p, /"severity": "bug"/);
  const f = R.fixPrompt({ author: 'claude', reviewer: 'codex', task: 'Add src/volume.js', findings: [{ severity: 'bug', file: 'src/volume.js', line: 7, problem: 'Wrong constant.', fix: 'Use 3.785411784.' }] });
  assert.match(f, /1\. \[bug\] src\/volume\.js:7: Wrong constant\. Suggested fix: Use 3\.785411784\./);
  assert.match(f, /1\. FIXED: what you changed/);
});

test('review: totals count what the review caught and what it cost', () => {
  const pairs = [
    {
      author: 'claude',
      reviewer: 'codex',
      reviewMs: 30000,
      fixMs: 20000,
      testsBefore: { ok: false },
      testsAfter: { ok: true },
      findings: [
        { severity: 'bug', file: 'a.js', line: 1, problem: 'p', fix: '', response: { status: 'fixed', note: 'ok' } },
        { severity: 'risk', file: 'a.js', line: 2, problem: 'q', fix: '', response: { status: 'dismissed', note: 'no' } },
        { severity: 'nit', file: 'a.js', line: 3, problem: 'r', fix: '' },
      ],
    },
    { author: 'codex', reviewer: 'claude', reviewMs: 25000, findings: [] },
  ];
  const t = R.totals(pairs, 72000);
  assert.deepStrictEqual(
    { findings: t.findings, bug: t.bug, risk: t.risk, nit: t.nit, sent: t.sent, fixed: t.fixed, dismissed: t.dismissed, bugsFixed: t.bugsFixed, testsFixed: t.testsFixed, reviewMs: t.reviewMs },
    { findings: 3, bug: 1, risk: 1, nit: 1, sent: 2, fixed: 1, dismissed: 1, bugsFixed: 1, testsFixed: 1, reviewMs: 55000 },
  );
  assert.strictEqual(R.totalsLine(t), 'Cross-review added 1:12 before the merge: 3 findings (1 bug, 1 risk, 1 nit), 1 fixed, 1 dismissed; fixes made failing tests pass on 1 branch.');
  const md = R.reviewMarkdown({ pairs, totals: t }, (id) => id.toUpperCase()).join('\n');
  assert.match(md, /## Cross-review/);
  assert.match(md, /### CODEX reviewed CLAUDE's branch \(30 s, tests failed before review\)/);
  assert.match(md, /- \*\*bug\*\* `a\.js:1`: p → \*\*fixed\*\*: ok/);
  assert.match(md, /- \*\*nit\*\* `a\.js:3`: r \(nit, not sent\)/);
  assert.match(md, /No findings: approved as it was\./);
});

test('review: the whole phase runs on a real repo with stand-in agents', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-review-'));
  const repo = path.join(home, 'units');
  process.env.REBGENT_HOME = path.join(home, 'data-home');
  const ws = require('../engine/workspace.cjs');
  const { git } = ws;
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'units', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(repo, 'test', 'base.test.js'), "require('node:test')('base', () => {});\n");
  git(repo, ['init', '-q']);
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);

  const ids = ['claude', 'codex'];
  const run = ws.createRun(repo, ids);
  // what each agent "built"
  fs.writeFileSync(path.join(run.worktrees.claude.path, 'volume.js'), 'module.exports = (l) => l / 3.8;\n');
  fs.writeFileSync(path.join(run.worktrees.codex.path, 'area.js'), 'module.exports = (m) => m * 10.7639;\n');
  const state = {};
  for (const id of ids) state[id] = { done: { ok: true }, result: ws.collect(run, id) };

  const prompts = [];
  const fakeRun = (agent, opts) => {
    const p = new EventEmitter();
    p.stop = () => {};
    prompts.push({ agent: agent.id, readOnly: !!opts.readOnly, cwd: opts.cwd, prompt: opts.prompt });
    setImmediate(() => {
      let summary;
      if (opts.readOnly) {
        // Codex finds a bug in Claude's volume.js; Claude finds nothing in Codex's area.js
        summary = opts.cwd === run.worktrees.claude.path ? '```json\n{"verdict":"changes","findings":[{"file":"volume.js","line":1,"severity":"bug","problem":"3.8 is not a US gallon.","fix":"Use 3.785411784."},{"file":"volume.js","line":1,"severity":"nit","problem":"No name."}]}\n```' : '{"verdict":"approve","findings":[]}';
      } else {
        fs.writeFileSync(path.join(opts.cwd, 'volume.js'), 'module.exports = (l) => l / 3.785411784;\n');
        summary = 'Fixed it.\n1. FIXED: used 3.785411784';
      }
      p.emit('event', { agent: agent.id, kind: 'start', ts: Date.now() });
      p.emit('event', { agent: agent.id, kind: 'done', ok: true, summary, ts: Date.now() });
      p.emit('exit', { code: 0, ms: 5, timedOut: false });
    });
    return p;
  };
  const steps = [];
  const forwarded = [];
  const work = require('../engine/work.cjs');
  const review = await R.crossReview({
    run,
    ids,
    tasks: { claude: 'Add volume.js', codex: 'Add area.js' },
    state,
    memory: '',
    o: {},
    harness: (step, text, data) => steps.push({ step, text, data }),
    forward: (e) => forwarded.push(e),
    runAgent: fakeRun,
    AGENTS: { claude: { id: 'claude' }, codex: { id: 'codex' } },
    procs: {},
    git,
    testCommand: work._testCommand,
    runTests: work._runTests,
    collect: ws.collect,
    isStopped: () => false,
  });

  assert.deepStrictEqual(
    steps.map((s) => s.step),
    ['review', 'branch-tests', 'reviewed', 'reviewed', 'fix', 'fixed', 'review-done'],
  );
  // reviewers ran read-only in the author's copy, the fix ran with write access in the author's own copy
  const reviews = prompts.filter((p) => p.readOnly);
  assert.deepStrictEqual(reviews.map((p) => [p.agent, p.cwd]).sort(), [
    ['claude', run.worktrees.codex.path],
    ['codex', run.worktrees.claude.path],
  ]);
  const fixes = prompts.filter((p) => !p.readOnly);
  assert.deepStrictEqual(fixes.map((p) => [p.agent, p.cwd]), [['claude', run.worktrees.claude.path]]);
  assert.match(fixes[0].prompt, /1\. \[bug\] volume\.js:1: 3\.8 is not a US gallon\./);
  assert.doesNotMatch(fixes[0].prompt, /No name/, 'nits are not sent back');
  // events are tagged for the app
  assert.ok(forwarded.every((e) => e.stage === 'review' || e.stage === 'fix'));

  const claudePair = review.pairs.find((p) => p.author === 'claude');
  assert.strictEqual(claudePair.findings[0].response.status, 'fixed');
  assert.strictEqual(claudePair.fixCommitFiles, 1);
  assert.strictEqual(claudePair.testsBefore.ok, true);
  assert.strictEqual(claudePair.testsAfter.ok, true);
  // the fix is committed on Claude's branch
  assert.match(git(run.root, ['show', `${run.worktrees.claude.branch}:volume.js`]), /3\.785411784/);
  assert.match(git(run.root, ['log', '-1', '--format=%s', run.worktrees.claude.branch]), /fixes from codex's review/);
  assert.strictEqual(review.totals.findings, 2);
  assert.strictEqual(review.totals.fixed, 1);
  assert.strictEqual(review.totals.bugsFixed, 1);
  delete process.env.REBGENT_HOME;
});
