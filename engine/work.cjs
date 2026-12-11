'use strict';
// Work mode: every agent gets a task, all start at the same moment in their own worktree,
// then Rebgent commits each branch, merges them into one branch and runs the tests.
//
// Emits 'event' with agent events, plus harness events { agent: 'rebgent', kind: 'harness',
// step, text } that say what the harness itself is doing, and 'finished' with the results.

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnCapped, shellCommand, linkDir, memoryCapMode } = require('./platform.cjs');
const { AGENTS } = require('./agents.cjs');
const { runAgent } = require('./runner.cjs');
const { createRun, collect, git } = require('./workspace.cjs');
const { brief, label } = require('./brief.cjs');
const vault = require('./vault.cjs');
const { crossReview } = require('./review.cjs');

const names = (ids) => ids.map(label).join(', ');

function linkNodeModules(root, wt) {
  const src = path.join(root, 'node_modules');
  const dst = path.join(wt, 'node_modules');
  if (fs.existsSync(src) && !fs.existsSync(dst)) linkDir(src, dst);
}

function testCommand(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const t = pkg.scripts?.test;
    if (t && !/no test specified/.test(t)) return 'npm test --silent';
  } catch {
    /* not a node project */
  }
  return null;
}

function runTests(dir, cmd) {
  return new Promise((resolve) => {
    const sh = shellCommand(cmd);
    const h = spawnCapped(sh.cmd, sh.args, { cwd: dir, memoryMax: '3G', label: 'tests' });
    const child = h.child;
    let buf = '';
    const add = (d) => (buf = (buf + d.toString()).slice(-6000));
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => h.stop(), 300000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, output: buf });
    });
  });
}

/**
 * @param o { repo, tasks: {agentId: text}, mode: 'split'|'same', models, memory, numCtx,
 *             review (default true: agents review each other's branches before the merge) }
 */
function startWork(o) {
  const ev = new EventEmitter();
  const harness = (step, text, data) => ev.emit('event', { agent: 'rebgent', kind: 'harness', step, text, data, ts: Date.now() });
  const ids = Object.keys(o.tasks);
  const procs = {};
  let stopped = false;

  setImmediate(async () => {
    let run;
    try {
      run = createRun(o.repo, ids);
    } catch (err) {
      harness('error', err.message);
      return ev.emit('finished', { ok: false, error: err.message });
    }
    ev.run = run;
    fs.writeFileSync(path.join(run.dir, 'run.json'), JSON.stringify({ ...run, mode: o.mode, tasks: o.tasks, models: o.models, review: o.review !== false, started: Date.now() }, null, 2));
    const log = fs.createWriteStream(path.join(run.dir, 'events.jsonl'), { flags: 'a' });
    const forward = (e) => {
      log.write(JSON.stringify(e) + '\n');
      ev.emit('event', e);
    };
    ev.on('event', (e) => e.agent === 'rebgent' && log.write(JSON.stringify(e) + '\n'));

    harness(
      'workspace',
      `Made ${ids.length} separate copies of ${path.basename(run.root)} (git worktrees), all from commit ${run.base.slice(0, 7)}, one branch each: ${ids.map((id) => run.worktrees[id].branch.split('/').pop()).join(', ')}.`,
    );
    if (run.dirty.length) harness('note', `${run.dirty.length} uncommitted change(s) in the repo are not in the copies; agents start from the last commit.`);
    for (const id of ids) linkNodeModules(run.root, run.worktrees[id].path);
    harness(
      'brief',
      o.mode === 'same'
        ? `Everyone gets the same task and solves it alone.`
        : `Each agent gets its task plus the list of what every teammate is doing, so it stays out of their part.`,
    );
    let memory = '';
    if (o.useVault !== false) {
      try {
        memory = vault.memoryFor({ repoName: path.basename(run.root) });
        harness('memory', memory ? `Gave every agent the same team memory from the vault (${memory.length} characters: standing notes, this project's note, recent decisions).` : 'The team vault has no notes for this project yet; it will after this run.');
      } catch (err) {
        harness('note', `Could not read the team vault: ${err.message}`);
      }
    }
    const cap = memoryCapMode();
    harness(
      'start',
      `Starting ${names(ids)} at the same moment. ` +
        (cap === 'off' ? 'Memory caps are off.' : `Each has a ${o.memory || '2G'} memory cap (${cap === 'systemd' ? 'systemd scope' : 'watchdog on its whole process tree'}).`),
    );

    const state = Object.fromEntries(ids.map((id) => [id, { started: Date.now() }]));
    const waiting = new Set(ids);

    await Promise.all(
      ids.map(
        (id) =>
          new Promise((resolve) => {
            const p = runAgent(AGENTS[id], {
              cwd: run.worktrees[id].path,
              prompt: brief(id, o.tasks, o.mode, memory),
              model: o.models?.[id],
              numCtx: o.numCtx?.[id],
              runDir: run.dir,
              memoryMax: o.memory,
              timeoutMs: o.timeoutMs || 45 * 60000,
            });
            procs[id] = p;
            p.on('event', (e) => {
              if (e.kind === 'done') state[id].done = e;
              if (e.kind === 'context' && e.used != null) state[id].context = e;
              if (e.kind === 'context' && e.window) state[id].window = e.window;
              forward(e);
            });
            p.on('exit', (x) => {
              state[id].ms = x.ms;
              waiting.delete(id);
              try {
                state[id].result = collect(run, id);
              } catch (err) {
                state[id].result = { error: err.message };
              }
              const r = state[id].result;
              harness(
                'agent-finished',
                (state[id].done?.ok === false || x.signal || (x.code != null && x.code !== 0)
                  ? `${label(id)} stopped without finishing after ${Math.round(x.ms / 1000)} s${x.signal ? ` (${x.signal})` : x.code ? ` (exit ${x.code})` : ''}; ${r.files?.length ? `kept ${r.files.length} changed file(s) on its branch` : 'nothing to merge from it'}.`
                  : `${label(id)} finished in ${Math.round(x.ms / 1000)} s; committed ${r.files?.length || 0} changed file(s) to its branch.`) +
                  (waiting.size ? ` Still working: ${names([...waiting])}.` : ''),
              );
              resolve();
            });
          }),
      ),
    );

    // ---- cross-review: every branch is checked by another agent, and fixed, before the merge
    let review = null;
    if (o.review !== false && ids.length > 1 && !stopped) {
      try {
        review = await crossReview({
          run, ids, tasks: o.tasks, state, memory, o, harness, forward, runAgent, AGENTS, procs, git, testCommand, runTests, collect,
          isStopped: () => stopped,
        });
      } catch (err) {
        harness('error', `Cross-review stopped with an error: ${err.message}. Merging without it.`);
      }
    }

    // ---- merge every branch into one, so you get a single combined result
    const mergedBranch = `rebgent/${run.id}/merged`;
    const mergedDir = path.join(run.dir, 'merged');
    git(run.root, ['worktree', 'add', '--quiet', '-b', mergedBranch, mergedDir, run.base]);
    const withWork = ids.filter((id) => state[id].result?.files?.length);
    harness(
      'merge',
      withWork.length === ids.length
        ? `Merging the ${ids.length} branches into ${mergedBranch}.`
        : `Merging the ${withWork.length} branch${withWork.length === 1 ? '' : 'es'} with changes (${names(withWork) || 'none'}) into ${mergedBranch}.`,
    );
    const merged = [];
    const conflicts = [];
    for (const id of ids) {
      if (!state[id].result?.files?.length) continue;
      const b = run.worktrees[id].branch;
      git(mergedDir, ['-c', 'user.name=Rebgent', '-c', 'user.email=rebgent@localhost', 'merge', '--no-ff', '--no-edit', '-m', `Merge ${label(id)}'s work`, b], { allowFail: true });
      const unmerged = git(mergedDir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true });
      if (unmerged) {
        git(mergedDir, ['merge', '--abort'], { allowFail: true });
        conflicts.push({ agent: id, files: unmerged.split('\n') });
        harness('conflict', `${label(id)}'s branch conflicts with work already merged (${unmerged.split('\n').join(', ')}); left out of the merge for now.`);
      } else {
        merged.push(id);
      }
    }
    if (merged.length) harness('merged', `Merged: ${names(merged)}.`);

    // ---- run the project's tests on the combined result
    let tests = null;
    const cmd = testCommand(mergedDir);
    if (cmd && merged.length) {
      linkNodeModules(run.root, mergedDir);
      harness('test', `Running "${cmd}" on the merged result.`);
      tests = await runTests(mergedDir, cmd);
      const summary = (tests.output.match(/^# (pass|fail) \d+/gm) || []).join(', ');
      harness('tested', tests.ok ? `Tests pass on the merged result${summary ? ` (${summary})` : ''}.` : `Tests FAIL on the merged result (exit ${tests.code}).`);
    } else if (!cmd) {
      harness('test', 'No test command found in package.json; skipped the test run.');
    }

    let memoryNote = null;
    if (o.useVault !== false) {
      try {
        const labels = Object.fromEntries(ids.map((id) => [id, label(id)]));
        const note = (memoryNote = vault.recordRun({ run, tasks: o.tasks, mode: o.mode, state, merged, conflicts, tests, mergedBranch, labels, review }));
        harness('memory-saved', `Saved this run to the team memory: ${note} (plus the project's run history and the lessons the agents reported).`);
      } catch (err) {
        harness('note', `Could not write to the team vault: ${err.message}`);
      }
    }

    const result = { ok: ids.every((id) => state[id].done?.ok) && !conflicts.length && (!tests || tests.ok), run, state, merged, conflicts, tests, mergedBranch, mergedDir, memoryNote, review, finished: Date.now() };
    try {
      const saved = { ...result, tests: tests && { ...tests, output: String(tests.output || '').slice(-4000) } };
      fs.writeFileSync(path.join(run.dir, 'result.json'), JSON.stringify(saved, null, 2));
    } catch {}
    log.end();
    ev.emit('finished', result);
  });

  ev.stop = () => {
    stopped = true;
    for (const p of Object.values(procs)) p.stop();
  };
  return ev;
}

module.exports = { startWork, _testCommand: testCommand, _runTests: runTests };
