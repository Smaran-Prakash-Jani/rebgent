'use strict';
// One run = one git worktree per agent, all branched from the same commit, so agents
// working at the same time never write into each other's files. Rebgent commits each
// agent's work to its own branch when the agent finishes.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { appDirs } = require('./platform.cjs');

const IDENTITY = ['-c', 'user.name=Rebgent', '-c', 'user.email=rebgent@localhost'];

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return (r.stdout || '').trim();
}

function dataDir() {
  return appDirs().data;
}

function runStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function createRun(repoPath, agentIds) {
  const root = git(path.resolve(repoPath), ['rev-parse', '--show-toplevel']);
  const base = git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], { allowFail: true });
  if (!base) throw new Error(`${root} has no commits yet; make a first commit so agents have something to branch from`);

  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']);
  const id = runStamp();
  const dir = path.join(dataDir(), 'runs', `${path.basename(root)}-${id}`);
  fs.mkdirSync(dir, { recursive: true });

  const worktrees = {};
  for (const agent of agentIds) {
    const branch = `rebgent/${id}/${agent}`;
    const wt = path.join(dir, agent);
    git(root, ['worktree', 'add', '--quiet', '-b', branch, wt, base]);
    worktrees[agent] = { path: wt, branch };
  }
  return { id, root, base, dir, worktrees, dirty: dirty ? dirty.split('\n') : [] };
}

/** Commit whatever the agent left in its worktree; returns the change summary. */
function collect(run, agent, message) {
  const { path: wt, branch } = run.worktrees[agent];
  git(wt, ['add', '-A']);
  const staged = git(wt, ['diff', '--cached', '--name-only']);
  if (staged) git(wt, [...IDENTITY, 'commit', '--quiet', '--no-verify', '-m', message || `${agent}: work from Rebgent run ${run.id}`]);
  const files = git(run.root, ['diff', '--name-status', run.base, branch]).split('\n').filter(Boolean);
  const stat = git(run.root, ['diff', '--shortstat', run.base, branch]);
  return { branch, files, stat };
}

module.exports = { createRun, collect, dataDir, git, runStamp };
