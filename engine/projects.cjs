'use strict';
// Building without choosing a folder first.
//
// 1. A project name was typed: use the folder with that name.
// 2. Otherwise look for a folder whose name appears in the task ("fix the login in units" -> ~/units).
// 3. Nothing matches: make a new folder in ~/rebgent-projects, named after the project or the task.
// A folder that is not a git repository yet gets one, with everything in it as the first commit,
// because every agent works on its own branch.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SKIP = new Set(['node_modules', 'snap', 'go', 'downloads', 'music', 'pictures', 'videos', 'public', 'templates', 'applications', 'library', 'appdata', 'onedrive', 'rebgent-projects']);
// Words too common to identify a folder on their own.
const COMMON = new Set(['app', 'apps', 'src', 'test', 'tests', 'docs', 'doc', 'code', 'bin', 'lib', 'build', 'new', 'my', 'the', 'project', 'projects', 'dev', 'web', 'site', 'api', 'data', 'tmp', 'temp', 'backup', 'old', 'work', 'files', 'desktop', 'documents', 'home', 'notes', 'config', 'scripts', 'tools', 'demo', 'main']);
const STOP = new Set(['a', 'an', 'the', 'build', 'make', 'create', 'write', 'add', 'please', 'me', 'for', 'with', 'and', 'to', 'of', 'in', 'on', 'that', 'this', 'simple', 'small', 'new', 'basic', 'some', 'using', 'which', 'it', 'its', 'my', 'our', 'should', 'can', 'will', 'from', 'into', 'all', 'is', 'are', 'be', 'do', 'just', 'also', 'then', 'so', 'tests', 'test', 'fix', 'implement']);

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const home = () => os.homedir();

/** Where people keep projects. Only folders that exist. */
function searchRoots(extra = []) {
  const h = home();
  const roots = [h, ...['Projects', 'projects', 'code', 'Code', 'dev', 'Dev', 'src', 'repos', 'git', 'GitHub', 'workspace', 'Documents', 'Desktop', 'rebgent-projects'].map((d) => path.join(h, d)), ...extra];
  return [...new Set(roots.map((r) => path.resolve(r)))].filter((r) => {
    try {
      return fs.statSync(r).isDirectory();
    } catch {
      return false;
    }
  });
}

/** The folders directly inside the roots (not hidden, not system folders). */
function candidates(roots) {
  const out = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name.toLowerCase())) continue;
      const p = path.join(root, e.name);
      if (roots.includes(p)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(p).mtimeMs;
      } catch {}
      out.push({ path: p, name: e.name, key: norm(e.name), git: fs.existsSync(path.join(p, '.git')), mtime });
    }
  }
  return out;
}

/** Word groups of the task, joined without separators ("airly os" -> "airlyos"), to compare with folder names. */
function phrases(text) {
  const words = String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const out = new Set();
  for (let i = 0; i < words.length; i++) for (let n = 1; n <= 3 && i + n <= words.length; n++) out.add(words.slice(i, i + n).join(''));
  for (const raw of String(text || '').match(/[\w.-]+/g) || []) out.add(norm(raw)); // "my_app", "airly-os"
  return out;
}

/** A folder name for a new project, from the name or the task. */
function slugFor(name, text) {
  const from = name || text || '';
  const words = String(from).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && (name ? true : !STOP.has(w)));
  const slug = words.slice(0, name ? 6 : 3).join('-').slice(0, 40).replace(/-+$/, '');
  return slug || `project-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
}

/**
 * Decide which folder a build without a chosen folder will use. Nothing is changed on disk.
 * @param o { name?, text?, known?: string[] (folders used before), newRoot? }
 * @returns { path, how: 'named'|'found'|'new', matched?, isGit, others: string[] }
 */
function preview({ name = '', text = '', known = [], newRoot } = {}) {
  newRoot = newRoot || path.join(home(), 'rebgent-projects');
  const knownParents = known.filter(Boolean).map((p) => path.dirname(p));
  const all = candidates(searchRoots(knownParents));
  for (const k of known.filter(Boolean)) if (fs.existsSync(k) && !all.some((c) => c.path === k)) all.push({ path: k, name: path.basename(k), key: norm(path.basename(k)), git: fs.existsSync(path.join(k, '.git')), mtime: 0, known: true });
  const rank = (a, b) => (b.known ? 1 : 0) - (a.known ? 1 : 0) || Number(b.git) - Number(a.git) || b.mtime - a.mtime;

  if (name.trim()) {
    if (/[\\/]/.test(name) || name.startsWith('~')) {
      const p = path.resolve(name.replace(/^~(?=$|[\\/])/, home()));
      return { path: p, how: fs.existsSync(p) ? 'named' : 'new', isGit: fs.existsSync(path.join(p, '.git')), others: [] };
    }
    const hits = all.filter((c) => c.key === norm(name)).sort(rank);
    if (hits.length) return { path: hits[0].path, how: 'named', matched: hits[0].name, isGit: hits[0].git, others: hits.slice(1).map((c) => c.path) };
    return { path: unique(path.join(newRoot, slugFor(name))), how: 'new', isGit: false, others: [] };
  }

  const ph = phrases(text);
  const hits = all.filter((c) => c.key.length >= 3 && !COMMON.has(c.key) && ph.has(c.key)).sort((a, b) => b.key.length - a.key.length || rank(a, b));
  if (hits.length) return { path: hits[0].path, how: 'found', matched: hits[0].name, isGit: hits[0].git, others: hits.slice(1, 4).map((c) => c.path) };
  return { path: unique(path.join(newRoot, slugFor('', text))), how: 'new', isGit: false, others: [] };
}

function unique(p) {
  let out = p;
  for (let i = 2; fs.existsSync(out); i++) out = `${p}-${i}`;
  return out;
}

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=Rebgent', '-c', 'user.email=rebgent@localhost', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

/**
 * Make the folder ready for a build: create it if new, start a git repository if it has none,
 * and make a first commit if there is none. Returns what was done, to tell the user.
 */
function prepare(dir) {
  const did = [];
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    did.push('created the folder');
  }
  const inside = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  if (inside.status !== 0) {
    git(dir, ['init', '--quiet']);
    did.push('started a git repository');
  }
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: dir, encoding: 'utf8' });
  if (head.status !== 0) {
    if (!fs.readdirSync(dir).some((f) => f !== '.git')) fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n\nMade with Rebgent.\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '--quiet', '--no-verify', '-m', 'Starting point (before Rebgent)']);
    did.push('made a first commit');
  }
  return { path: dir, did };
}

module.exports = { preview, prepare, slugFor, phrases, searchRoots };
