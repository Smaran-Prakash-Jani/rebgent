#!/usr/bin/env node
'use strict';
// Rebgent from the terminal.
//
//   rebgent doctor                     check every agent is installed, signed in and answering
//   rebgent run --repo ~/app --task claude="build the API" --task codex="write the UI" ...
//   rebgent run --repo ~/app --same "fix the login bug" --agents claude,codex,gemini,local
//   rebgent council "Should we use Postgres or SQLite?" --members claude,codex,gemini,local
//   rebgent key set deepseek | key list | key remove grok
//
// Shared options: --model <agent>=<model>   --ctx local=32768   --memory 2G

const path = require('path');
const { AGENTS } = require('./agents.cjs');
const { PROVIDERS, getKey, saveKey, maskKey, keysFile } = require('./providers.cjs');
const { memoryCapMode, which } = require('./platform.cjs');
const { label } = require('./brief.cjs');

const DEFAULT_TEAM = ['claude', 'codex', 'gemini', 'local'];
const COLOR = { claude: 208, codex: 78, gemini: 75, local: 177, deepseek: 69, qwen: 135, grok: 250, openrouter: 109, rebgent: 220 };
const tty = process.stdout.isTTY;
const paint = (id, s) => (tty ? `\x1b[38;5;${COLOR[id] || 250}m${s}\x1b[0m` : s);
const dim = (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const red = (s) => (tty ? `\x1b[38;5;203m${s}\x1b[0m` : s);
const clock = (ts) => new Date(ts).toTimeString().slice(0, 8);

function fmtTokens(n) {
  if (n == null) return '?';
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 2 : 0)}M`.replace(/\.?0+M$/, 'M');
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}
const pct = (u) => (u == null ? '?' : `${Math.round(u * 100)}%`);

function usage(msg) {
  if (msg) console.error(red(`rebgent: ${msg}`) + '\n');
  console.error(
    [
      'Usage:',
      '  rebgent doctor [--quick] [--agents a,b]',
      '  rebgent run [--repo <path> | --name <project>] --task <agent>="<task>" [--task ...]',
      '      (no --repo: the folder named with --name or in the task, else a new one in ~/rebgent-projects)',
      '  rebgent run --repo <path> --same "<task>" --agents claude,codex,gemini,local',
      '  rebgent council "<question>" [--members claude,codex,gemini,local] [--rounds 2] [--words 250] [--revisions 2] [--repo <path>] [--moderator <agent>]',
      '  rebgent key set|remove <provider>   |   rebgent key list',
      '  rebgent vault [list | show <note> | path]   the team memory every agent shares',
      '  rebgent models [agent ...]   the models each agent can use (pick one with --model)',
      '',
      `Agents: ${Object.keys(AGENTS).join(', ')}`,
      'Options: --model <agent>=<model>  --ctx <agent>=<tokens> (local models)  --memory <cap per agent, default 2G>  --no-vault (skip the team memory)  --no-review (merge without cross-review)',
    ].join('\n'),
  );
  process.exit(2);
}

// ------------------------------------------------------------------ arguments
function parseArgs(argv) {
  const o = { positional: [], tasks: {}, models: {}, numCtx: {}, memory: '2G' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    const pair = (s) => {
      const k = s.indexOf('=');
      if (k < 1) usage(`expected agent=value, got "${s}"`);
      return [s.slice(0, k).trim(), s.slice(k + 1).trim()];
    };
    const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
    if (a === '--repo') o.repo = next();
    else if (a === '--name') o.name = next();
    else if (a === '--task') { const [id, t] = pair(next()); o.tasks[id] = t; }
    else if (a === '--same') o.same = next();
    else if (a === '--agents' || a === '--members') o.agents = list(next());
    else if (a === '--model') { const [id, m] = pair(next()); o.models[id] = m; }
    else if (a === '--ctx') { const [id, n] = pair(next()); o.numCtx[id] = Number(n); }
    else if (a === '--memory') o.memory = next();
    else if (a === '--rounds') o.rounds = Number(next());
    else if (a === '--words') o.words = Number(next());
    else if (a === '--moderator') o.moderator = next();
    else if (a === '--revisions') o.revisions = Number(next());
    else if (a === '--quick') o.quick = true;
    else if (a === '--no-vault') o.noVault = true;
    else if (a === '--no-review') o.noReview = true;
    else if (a === '-h' || a === '--help') usage();
    else if (a.startsWith('--')) usage(`unknown option ${a}`);
    else o.positional.push(a);
  }
  for (const id of [...Object.keys(o.tasks), ...(o.agents || []), ...Object.keys(o.models)]) if (!AGENTS[id]) usage(`unknown agent "${id}"`);
  return o;
}

// ------------------------------------------------------------------ printing
function makePrinter(ids, { council = false } = {}) {
  const width = Math.max(5, ...ids.map((id) => label(id).length));
  const tag = (id) => paint(id, (id === 'rebgent' ? '◆ Rebgent' : label(id)).padEnd(width));
  const indent = ' '.repeat(width + 10);
  const ctx = {};
  const limits = {};
  const delta = {};
  const flush = (id) => {
    if (delta[id]) {
      console.log(`${dim(clock(Date.now()))} ${tag(id)} ${delta[id].trim().split('\n').join('\n' + indent)}`);
      delta[id] = '';
    }
  };
  const print = (e) => {
    const id = e.agent;
    const at = dim(clock(e.ts));
    if (e.kind === 'text' && e.delta) {
      if (!council) delta[id] = (delta[id] || '') + e.text;
      return;
    }
    flush(id);
    switch (e.kind) {
      case 'harness':
        console.log(`${at} ${tag('rebgent')} ${paint('rebgent', e.text)}`);
        break;
      case 'start':
        console.log(`${at} ${tag(id)} ${dim('started' + (e.model ? ` · ${e.model}` : '') + (e.stage ? ` · ${e.stage}` : ''))}`);
        break;
      case 'text':
        if (!council) console.log(`${at} ${tag(id)} ${e.text.trim().split('\n').join('\n' + indent)}`);
        break;
      case 'tool':
        console.log(`${at} ${tag(id)} ${dim('⚙ ' + e.tool + (e.detail ? ': ' + e.detail : ''))}`);
        break;
      case 'file':
        console.log(`${at} ${tag(id)} ✎ ${e.files.map((f) => `${path.basename(f.path)} (${f.change})`).join(', ')}`);
        break;
      case 'context': {
        const c = (ctx[id] = { ...ctx[id], ...(e.window ? { window: e.window } : {}), ...(e.used != null ? { used: e.used } : {}) });
        if (c.used != null) c.peak = Math.max(c.peak || 0, c.used);
        if (c.used == null || !c.window) break;
        const p = c.used / c.window;
        const bucket = Math.floor(p * 10);
        if (bucket !== c.bucket) {
          c.bucket = bucket;
          const warn = p >= 0.8 ? red(' — close to its context limit') : '';
          console.log(`${at} ${tag(id)} ${dim(`context ${fmtTokens(c.used)} / ${fmtTokens(c.window)} (${pct(p)})`)}${warn}`);
        }
        break;
      }
      case 'limit':
        if (limits[`${id}:${e.window}`] !== e.used) {
          limits[`${id}:${e.window}`] = e.used;
          console.log(`${at} ${tag(id)} ${dim(`${e.window.replace('_', '-')} usage limit: ${pct(e.used)} used`)}`);
        }
        break;
      case 'error':
        console.log(`${at} ${tag(id)} ${red('✖ ' + e.text)}`);
        break;
      case 'log':
        break;
      case 'done':
        if (council && e.ok && e.summary) {
          const what = e.stage?.startsWith('signoff') ? 'sign-off:' : e.stage?.startsWith('revision') ? 'revised summary:' : e.stage === 'summary' ? 'summary:' : 'says:';
          console.log(`${at} ${tag(id)} ${bold(what)}\n${indent}${e.summary.trim().split('\n').join('\n' + indent)}`);
        } else {
          console.log(`${at} ${tag(id)} ${e.ok ? bold('✔ finished') : red('✖ ' + (e.summary || 'failed'))}`);
        }
        break;
      default:
        break;
    }
  };
  return { print, tag, width, indent, ctx };
}

function showPreLimits(ids, print) {
  // Claude and Codex report their limits while they run; Gemini's come from `agy usage`.
  if (ids.includes('gemini') && AGENTS.gemini.limits) {
    for (const l of AGENTS.gemini.limits()) print({ agent: 'gemini', ts: Date.now(), ...l });
  }
}

const onPath = (bin) => !!which(bin);

// ------------------------------------------------------------------ commands
async function cmdDoctor(o) {
  const { doctor } = require('./doctor.cjs');
  const agents = o.agents || Object.keys(AGENTS);
  console.log(bold('Rebgent · connection check') + dim(o.quick ? ' (quick: no live test)' : ' · asking every connected agent for a live "pong" at the same time…'));
  const { rows, cap, platform } = await doctor({ agents, live: !o.quick, models: o.models });
  const w = Math.max(...rows.map((r) => r.label.length));
  const icon = { ok: '✔', fail: '✖', off: '·', skip: '·' };
  console.log('');
  for (const r of rows) {
    const color = r.status === 'ok' ? (s) => paint(r.id, s) : r.status === 'fail' ? red : dim;
    const parts = [];
    if (r.model) parts.push(r.model);
    if (r.window) parts.push(`context ${fmtTokens(r.window)}`);
    const lim = Object.entries(r.limits || {}).map(([k, v]) => `${k.replace('_', '-')} ${pct(v)} used`);
    if (lim.length) parts.push(lim.join(', '));
    if (r.ms) parts.push(`${(r.ms / 1000).toFixed(1)} s`);
    console.log(`${color(`${icon[r.status]} ${r.label.padEnd(w)}`)}  ${parts.join(' · ')}`);
    console.log(`  ${' '.repeat(w)}  ${dim(r.detail)}`);
  }
  const capText = { systemd: 'on (each agent in its own systemd scope)', watchdog: "on (a watchdog measures each agent's whole process tree)", off: 'OFF' }[cap];
  console.log('\n' + dim(`System: ${platform} · memory caps ${capText}.`));
  const team = rows.filter((r) => r.status === 'ok').map((r) => r.id);
  console.log(dim(`Ready to work together: ${team.map(label).join(', ') || 'none'}`));
  process.exitCode = rows.some((r) => r.status === 'fail') ? 1 : 0;
}

function cmdRun(o) {
  const { startWork } = require('./work.cjs');
  let mode = 'split';
  if (o.same) {
    mode = 'same';
    for (const id of o.agents || DEFAULT_TEAM) o.tasks[id] = o.same;
  }
  const ids = Object.keys(o.tasks);
  if (!ids.length) usage('give at least one --task, or --same');
  if (!o.repo) {
    // No folder given: the one named with --name, or whose name is in the task, or a new one.
    const projects = require('./projects.cjs');
    const pick = projects.preview({ name: o.name || '', text: Object.values(o.tasks).join('\n') });
    const r = projects.prepare(pick.path);
    o.repo = r.path;
    const why = pick.how === 'found' ? `"${pick.matched}" is in the task` : pick.how === 'named' ? 'named with --name' : 'new folder';
    console.log(dim(`Folder: ${o.repo} (${why}${r.did.length ? `; ${r.did.join(', ')}` : ''})`));
  }
  const missing = ids.filter((id) => !onPath(AGENTS[id].bin));
  if (missing.length) usage(`not installed: ${missing.map((id) => AGENTS[id].bin).join(', ')}`);

  const pr = makePrinter(ids);
  console.log(bold(`Rebgent · work · ${mode === 'same' ? 'everyone on the same task' : 'split tasks'} · ${ids.map(label).join(', ')}`));
  if (memoryCapMode() === 'off') console.log(red('note: memory caps are off (REBGENT_MEMORY_CAP=off)'));
  showPreLimits(ids, pr.print);

  const w = startWork({ repo: o.repo, tasks: o.tasks, mode, models: o.models, numCtx: o.numCtx, memory: o.memory, useVault: !o.noVault, review: !o.noReview });
  w.on('event', pr.print);
  let stopping = false;
  process.on('SIGINT', () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log(red('\nStopping all agents… (Ctrl+C again to quit now)'));
    w.stop();
  });
  w.on('finished', (r) => {
    if (r.error) return (process.exitCode = 1);
    console.log('\n' + bold('Summary'));
    for (const id of ids) {
      const s = r.state[id];
      const res = s.result || {};
      const changes = res.error ? `commit failed: ${res.error}` : res.files?.length ? `${res.files.length} file(s) · ${res.stat}` : 'no file changes';
      const c = pr.ctx[id] || {};
      const ctxText = c.window ? ` · context peak ${fmtTokens(c.peak)} / ${fmtTokens(c.window)}` : '';
      console.log(`${pr.tag(id)} ${s.done?.ok ? '✔' : '✖'} ${String(Math.round((s.ms || 0) / 1000)).padStart(4)}s  ${changes}${dim(ctxText)}`);
      if (s.done?.summary) console.log(pr.indent + dim(s.done.summary.trim().split('\n').slice(0, 6).join('\n' + pr.indent)));
    }
    console.log('');
    if (r.review?.totals) console.log(require('./review.cjs').totalsLine(r.review.totals));
    if (r.merged.length) console.log(`Combined result: branch ${bold(r.mergedBranch)} (${r.merged.map(label).join(' + ')})${r.tests ? (r.tests.ok ? ' · tests pass' : red(' · tests FAIL')) : ''}`);
    for (const c of r.conflicts) console.log(red(`Conflict: ${label(c.agent)}'s branch (${c.files.join(', ')}) still needs merging by hand.`));
    console.log(dim(`Look at it:  git -C ${r.run.root} log --oneline ${r.mergedBranch}`));
    console.log(dim(`Event log:   ${path.join(r.run.dir, 'events.jsonl')}`));
    process.exitCode = r.ok ? 0 : 1;
  });
}

function cmdCouncil(o) {
  const { startCouncil } = require('./council.cjs');
  const question = o.positional.join(' ').trim();
  if (!question) usage('council needs a question');
  const members = o.agents || DEFAULT_TEAM;
  const missing = members.filter((id) => !onPath(AGENTS[id].bin));
  if (missing.length) usage(`not installed: ${missing.map((id) => AGENTS[id].bin).join(', ')}`);
  if (o.moderator && !members.includes(o.moderator)) usage('--moderator must be one of the members');

  const pr = makePrinter(members, { council: true });
  console.log(bold(`Rebgent · council · ${members.map(label).join(', ')}`));
  console.log(dim(`Question: ${question}`));
  showPreLimits(members, pr.print);
  const c = startCouncil({ question, members, rounds: o.rounds, words: o.words, revisions: o.revisions, repo: o.repo, moderator: o.moderator, models: o.models, numCtx: o.numCtx, useVault: !o.noVault });
  c.on('event', pr.print);
  let stopping = false;
  process.on('SIGINT', () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log(red('\nStopping the council… (Ctrl+C again to quit now)'));
    c.stop();
  });
  c.on('finished', (r) => {
    console.log('\n' + bold('═══ Council result ═══'));
    const revised = r.history?.length > 1 ? `, revised ${r.history.length - 1} time(s); agreement ${r.history.map((h) => `${h.agree}/${members.length}`).join(' → ')}` : '';
    if (r.summary) console.log(`${dim(`Summary by ${label(r.writer)}${revised}:`)}\n\n${r.summary.trim()}\n`);
    for (const [m, s] of Object.entries(r.signoffs)) {
      const v = s.verdict === 'AGREE' ? paint(m, 'AGREE') : red(s.verdict);
      console.log(`${pr.tag(m)} ${v}${s.note ? dim(' — ' + s.note) : ''}`);
    }
    console.log('\n' + dim(`Full transcript: ${r.file}`));
  });
}

function readHidden(prompt) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      let buf = '';
      process.stdin.on('data', (d) => (buf += d));
      process.stdin.on('end', () => resolve(buf.trim()));
      return;
    }
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (d) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          return resolve(value.trim());
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function cmdKey(o) {
  const [action, provider] = o.positional;
  if (action === 'list' || !action) {
    console.log(bold('API keys') + dim(` (${keysFile()})`));
    for (const [id, p] of Object.entries(PROVIDERS)) {
      if (!p.keyName) continue;
      console.log(`  ${p.label.padEnd(11)} ${getKey(id) ? maskKey(getKey(id)) : dim('not set')}  ${dim(p.signup || '')}`);
    }
    return;
  }
  if (!PROVIDERS[provider]?.keyName) usage(`key ${action} needs one of: ${Object.keys(PROVIDERS).filter((k) => PROVIDERS[k].keyName).join(', ')}`);
  if (action === 'remove') {
    saveKey(provider, null);
    return console.log(`Removed the ${PROVIDERS[provider].label} key.`);
  }
  if (action === 'set') {
    const v = await readHidden(`${PROVIDERS[provider].label} API key (typing is hidden): `);
    if (!v) return console.log('Nothing entered; no change.');
    saveKey(provider, v);
    return console.log(`Saved ${maskKey(v)} to ${keysFile()} (only you can read it). Check it: rebgent doctor --agents ${provider}`);
  }
  usage(`unknown key action "${action}"`);
}

async function cmdModels(o) {
  const { listModels } = require('./models.cjs');
  const ids = o.positional?.length ? o.positional : Object.keys(AGENTS).filter((id) => id !== 'gemini-cli');
  for (const id of ids) {
    if (!AGENTS[id]) usage(`unknown agent "${id}"`);
    const r = await listModels(id, { refresh: true });
    console.log(`${bold(label(id))}  ${dim(r.current ? `default: ${r.current}` : 'default: set by the tool')}${r.note ? dim(`  (${r.note})`) : ''}`);
    for (const m of r.models) console.log(`  ${m.id}${m.label !== m.id ? dim(`  ${m.label}`) : ''}${m.window ? dim(`  ${fmtTokens(m.window)} context`) : ''}`);
  }
  console.log(dim('\nUse one with --model <agent>=<model>. Any other name the tool accepts works too.'));
}

function cmdVault(o) {
  const vault = require('./vault.cjs');
  const [action = 'list', ...rest] = o.positional;
  const dir = vault.ensure();
  if (action === 'path') return console.log(dir);
  if (action === 'show') {
    const want = rest.join(' ').replace(/\.md$/, '').toLowerCase();
    if (!want) usage('vault show needs a note name');
    const n = vault.listNotes().find((x) => x.path.replace(/\.md$/, '').toLowerCase() === want || x.title.toLowerCase() === want);
    if (!n) usage(`no note called "${rest.join(' ')}" (try: rebgent vault list)`);
    return console.log(vault.read(n.path));
  }
  if (action !== 'list') usage(`unknown vault action "${action}"`);
  const notes = vault.listNotes();
  console.log(bold('Team memory') + dim(` (${dir}, ${notes.length} notes; open the folder in Obsidian as a vault)`));
  let folder = null;
  for (const n of notes) {
    if (n.folder !== folder) console.log(`\n  ${bold((folder = n.folder) || 'Vault')}`);
    console.log(`    ${n.title}`);
  }
}

// ------------------------------------------------------------------ main
const argv = process.argv.slice(2);
const sub = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'run';
const o = parseArgs(argv);
const commands = { doctor: cmdDoctor, run: cmdRun, council: cmdCouncil, key: cmdKey, vault: cmdVault, models: cmdModels, help: () => usage() };
if (!commands[sub]) usage(`unknown command "${sub}"`);
Promise.resolve(commands[sub](o)).catch((err) => {
  console.error(red(`rebgent: ${err.stack || err.message}`));
  process.exit(1);
});
