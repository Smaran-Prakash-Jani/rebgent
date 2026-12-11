'use strict';
// Past builds and councils, so the app can reopen any of them as a timeline.
// Each lives in the data folder: runs/<repo>-<time>/ and councils/<time>/, with events.jsonl
// (everything that happened) and result.json (the outcome; older sessions may not have one).

const fs = require('fs');
const path = require('path');
const { dataDir } = require('./workspace.cjs');

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

function firstEvents(file, n = 40) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const len = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf
      .toString('utf8', 0, len)
      .split('\n')
      .slice(0, n)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Newest first: { id, kind: 'work'|'council', title, members, started, ok, hasResult } */
function list(limit = 40) {
  const out = [];
  const base = dataDir();
  for (const [folder, kind] of [['runs', 'work'], ['councils', 'council']]) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(base, folder));
    } catch {}
    for (const name of names) {
      const dir = path.join(base, folder, name);
      if (!fs.existsSync(path.join(dir, 'events.jsonl'))) continue;
      const result = readJson(path.join(dir, 'result.json'));
      const head = firstEvents(path.join(dir, 'events.jsonl'));
      const started = head[0]?.ts || fs.statSync(dir).mtimeMs;
      let title;
      let members;
      if (kind === 'work') {
        const run = readJson(path.join(dir, 'run.json')) || {};
        title = path.basename(run.root || name.replace(/-\d{8}-\d{6}$/, ''));
        members = Object.keys(run.tasks || run.worktrees || {});
      } else {
        let fromMd = null;
        try {
          fromMd = (fs.readFileSync(path.join(dir, 'council.md'), 'utf8').match(/^\*\*Question:\*\* (.+)$/m) || [])[1] || null;
        } catch {}
        title = result?.question || fromMd || 'Council';
        members = result?.members || [...new Set(head.filter((e) => e.kind === 'start').map((e) => e.agent))];
      }
      const ok = result ? (kind === 'work' ? !!result.ok : !!result.summary) : null;
      out.push({ id: `${folder}/${name}`, kind, title, members, started, ok, hasResult: !!result });
    }
  }
  return out.sort((a, b) => b.started - a.started).slice(0, limit);
}

/** Everything needed to show a past session: its events and its result. */
function load(id) {
  if (!/^(runs|councils)\/[\w.-]+$/.test(String(id))) throw new Error('bad session id');
  const dir = path.join(dataDir(), id);
  const events = fs
    .readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .map((e) => (e.agent === 'solar' ? { ...e, agent: 'rebgent' } : e)); // sessions from before the rename
  const result = readJson(path.join(dir, 'result.json'));
  const run = readJson(path.join(dir, 'run.json'));
  return { id, kind: id.startsWith('runs/') ? 'work' : 'council', events, result, run };
}

/** The model and context window each agent used most recently, so the app can show them before any test. */
function lastKnown(sessions = 8) {
  const out = {};
  for (const s of list(sessions)) {
    let events;
    try {
      events = load(s.id).events;
    } catch {
      continue;
    }
    for (const e of events) {
      if (!e.agent || e.agent === 'rebgent' || (out[e.agent] && out[e.agent].ts > s.started)) continue;
      const k = (out[e.agent] ||= { ts: s.started });
      if (k.ts !== s.started) continue;
      if (e.kind === 'start' && e.model) k.model = e.model;
      if (e.kind === 'context' && e.window) k.window = e.window;
    }
  }
  for (const k of Object.values(out)) delete k.ts;
  return out;
}

module.exports = { list, load, lastKnown };
