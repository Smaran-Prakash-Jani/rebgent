'use strict';
// Team memory: a vault of plain Markdown notes (Obsidian-compatible: [[wikilinks]], YAML front
// matter), shared by every agent and kept between sessions.
//
//   READ   before an agent starts, Rebgent puts the relevant notes into its brief: the standing
//          notes (things every agent must always know), the project's note, and recent decisions.
//          Every agent gets the same memory, whatever model it is, with no file access needed.
//   WRITE  after a run or council, Rebgent writes what happened: a note per run / council, the
//          project's run history, decisions, and the lessons agents hand back under
//          "Notes for the team memory:".
//
// Layout (Rebgent's Memory view shows it with links, backlinks and a graph; the files are plain
// Markdown, so any editor, Obsidian included, can open them too):
//   Home.md                      start here; recent activity
//   Standing notes.md            you write this: rules and preferences every agent must follow
//   Projects/<repo>.md           per project: decisions, lessons, run history
//   Runs/<date time> <repo>.md   one note per build run
//   Councils/<date time> <q>.md  one note per council, with the whole discussion
//   Agents/<Agent>.md            what each agent took part in

const fs = require('fs');
const os = require('os');
const path = require('path');

function vaultDir() {
  return path.resolve(process.env.REBGENT_VAULT || path.join(os.homedir(), 'RebgentVault'));
}

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}${p(d.getMinutes())}`, iso: d.toISOString() };
};
const safeName = (s, n = 60) =>
  String(s || 'untitled')
    .replace(/[\\/:*?"<>|#^[\]\n\r\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)
    .trim() || 'untitled';
const linkTo = (rel) => `[[${rel.replace(/\.md$/, '')}]]`;

function full(rel) {
  const p = path.resolve(vaultDir(), rel);
  const r = path.relative(vaultDir(), p);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`outside the vault: ${rel}`);
  return p;
}
function read(rel) {
  try {
    return fs.readFileSync(full(rel), 'utf8');
  } catch {
    return null;
  }
}
function write(rel, text) {
  const p = full(rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return rel;
}

/** Append lines under a "## Heading" (creating the heading at the end if missing). */
function appendUnder(rel, heading, lines) {
  let text = read(rel) || '';
  const h = `## ${heading}`;
  const add = lines.filter(Boolean).join('\n');
  if (!add) return;
  const i = text.indexOf(`\n${h}\n`) >= 0 ? text.indexOf(`\n${h}\n`) + 1 : text.startsWith(`${h}\n`) ? 0 : -1;
  if (i < 0) {
    text = `${text.replace(/\s*$/, '')}\n\n${h}\n${add}\n`;
  } else {
    const after = i + h.length + 1;
    const next = text.indexOf('\n## ', after);
    const end = next < 0 ? text.length : next + 1;
    const body = text.slice(after, end).replace(/\s*$/, '');
    text = `${text.slice(0, after)}${body ? body + '\n' : ''}${add}\n${next < 0 ? '' : '\n'}${text.slice(end)}`;
  }
  write(rel, text);
}

// ------------------------------------------------------------------ setup
function ensure() {
  const dir = vaultDir();
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['Projects', 'Runs', 'Councils', 'Agents']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  if (!read('Home.md')) {
    write(
      'Home.md',
      [
        '---',
        'type: home',
        '---',
        '# Rebgent team memory',
        '',
        'Everything the agents have done and decided lives here, so no session starts from zero.',
        '',
        '- [[Standing notes]]: rules every agent must follow (edit this one yourself)',
        '- Projects: one note per project, with decisions, lessons and run history',
        '- Runs and Councils: one note per build run and per council discussion',
        '- Agents: what each agent took part in',
        '',
        'How agents use it: before any agent starts, Rebgent adds the standing notes, the',
        "project's note and recent decisions to its brief. Afterwards Rebgent writes back what happened",
        'and the lessons the agents report.',
        '',
        '## Recent',
      ].join('\n') + '\n',
    );
  }
  if (!read('Standing notes.md')) {
    write(
      'Standing notes.md',
      [
        '---',
        'type: standing-notes',
        '---',
        '# Standing notes',
        '',
        'Every agent reads this note before it starts, in every run and every council.',
        'Write your rules and preferences here, one per line.',
        '',
        '- Keep changes small and focused; do not reformat code you did not change.',
        '- Explain decisions in plain words.',
        '',
      ].join('\n'),
    );
  }
  return dir;
}

// ------------------------------------------------------------------ read (into briefs)
function tail(text, max) {
  if (!text) return '';
  const t = text.replace(/^---[\s\S]*?\n---\n/, '').trim(); // drop front matter
  return t.length <= max ? t : '…' + t.slice(t.length - max);
}

function recentNotes(folder, n, filter) {
  try {
    return fs
      .readdirSync(full(folder))
      .filter((f) => f.endsWith('.md'))
      .sort()
      .reverse()
      .map((f) => `${folder}/${f}`)
      .filter((rel) => !filter || filter(read(rel) || ''))
      .slice(0, n);
  } catch {
    return [];
  }
}

function decisionOf(councilText) {
  const m = (councilText || '').match(/## Answer\s*\n([\s\S]*?)(\n## |\n---|$)/);
  return m ? m[1].trim() : null;
}

/**
 * The memory every agent gets in its brief. Capped so it never crowds the context window
 * (the local model has 16k tokens in total).
 */
function memoryFor({ repoName, budget = 6000 } = {}) {
  ensure();
  const parts = [];
  const standing = tail(read('Standing notes.md'), Math.floor(budget * 0.3));
  if (standing) parts.push(`### Standing notes (from the user)\n${standing}`);
  if (repoName) {
    const proj = tail(read(`Projects/${safeName(repoName)}.md`), Math.floor(budget * 0.45));
    if (proj) parts.push(`### Project: ${repoName}\n${proj}`);
  }
  const decisions = recentNotes('Councils', 3, (t) => !repoName || t.includes(`project: "${repoName}"`) || !/project: "/.test(t))
    .map((rel) => {
      const t = read(rel);
      const q = (t.match(/^question: "(.*)"$/m) || [])[1];
      const d = decisionOf(t);
      return d ? `- ${q ? `**${q.slice(0, 120)}**: ` : ''}${d.replace(/\s+/g, ' ').slice(0, 400)}` : null;
    })
    .filter(Boolean);
  if (decisions.length) parts.push(`### Recent council decisions\n${decisions.join('\n')}`);
  const text = parts.join('\n\n');
  return text.length > budget ? text.slice(0, budget) + '\n…' : text;
}

// ------------------------------------------------------------------ write (after runs)
/** Lessons an agent hands back: the lines under "Notes for the team memory:". */
function extractLessons(summary) {
  const m = (summary || '').match(/notes? for the team memory\**:?\**\s*\n?([\s\S]*)$/i);
  if (!m) return [];
  return m[1]
    .split('\n')
    .map((l) => l.replace(/^\s*([-*•]|\d+\.)\s*/, '').trim())
    .filter((l) => l && !/^none\.?$/i.test(l) && !/^#/.test(l))
    .slice(0, 5)
    .map((l) => l.slice(0, 300));
}

function touchHome(line) {
  appendUnder('Home.md', 'Recent', [line]);
  // keep the Recent list to the latest 25
  const text = read('Home.md');
  const i = text.indexOf('\n## Recent\n');
  if (i < 0) return;
  const head = text.slice(0, i + 11);
  const items = text.slice(i + 11).split('\n').filter((l) => l.startsWith('- '));
  write('Home.md', `${head}${items.slice(-25).join('\n')}\n`);
}

function touchAgent(id, label, line) {
  const rel = `Agents/${safeName(label)}.md`;
  if (!read(rel)) write(rel, `---\ntype: agent\nagent: ${id}\n---\n# ${label}\n\n## Took part in\n`);
  appendUnder(rel, 'Took part in', [line]);
}

function ensureProject(repoName, repoPath) {
  const rel = `Projects/${safeName(repoName)}.md`;
  if (!read(rel)) {
    write(rel, [`---`, `type: project`, `repo: "${repoPath || ''}"`, `---`, `# ${repoName}`, '', '## Decisions', '', '## Lessons', '', '## Run history', ''].join('\n'));
  }
  return rel;
}

/** After a build run. */
function recordRun({ run, tasks, mode, state, merged, conflicts, tests, mergedBranch, labels, review }) {
  ensure();
  const s = stamp();
  const repoName = path.basename(run.root);
  const projRel = ensureProject(repoName, run.root);
  const ids = Object.keys(tasks);
  const rel = `Runs/${s.date} ${s.time} ${safeName(repoName, 40)}.md`;
  const L = (id) => labels[id] || id;
  const ok = ids.every((id) => state[id]?.done?.ok) && !conflicts.length && (!tests || tests.ok);
  const body = [
    '---',
    'type: run',
    `project: "${repoName}"`,
    `date: ${s.iso}`,
    `agents: [${ids.join(', ')}]`,
    `result: ${ok ? 'ok' : 'problems'}`,
    `branch: "${mergedBranch}"`,
    '---',
    `# Run on ${repoName}, ${s.date}`,
    '',
    `Project: ${linkTo(projRel)} · mode: ${mode === 'same' ? 'everyone on the same task' : 'split tasks'} · agents: ${ids.map((id) => linkTo(`Agents/${safeName(L(id))}`)).join(', ')}`,
    '',
    `**Result:** ${merged.length ? `merged ${merged.map(L).join(' + ')} into \`${mergedBranch}\`` : 'nothing merged'}${tests ? (tests.ok ? ', tests pass' : ', tests FAIL') : ''}${conflicts.length ? `; conflicts: ${conflicts.map((c) => `${L(c.agent)} (${c.files.join(', ')})`).join('; ')}` : ''}.`,
    '',
  ];
  const lessons = [];
  for (const id of ids) {
    const st = state[id] || {};
    body.push(`## ${L(id)}`, '', `**Task:** ${tasks[id]}`, '', `**Outcome:** ${st.done?.ok ? 'finished' : 'failed'} in ${Math.round((st.ms || 0) / 1000)} s · ${st.result?.files?.length || 0} file(s)`, '');
    if (st.done?.summary) body.push(st.done.summary.trim(), '');
    for (const l of extractLessons(st.done?.summary)) lessons.push(`- ${l} (${L(id)}, ${linkTo(rel)})`);
  }
  if (review?.pairs?.length) body.push(...require('./review.cjs').reviewMarkdown(review, L));
  write(rel, body.join('\n'));
  const rv = review?.totals ? ` · review: ${review.totals.findings} found, ${review.totals.fixed} fixed` : '';
  appendUnder(projRel, 'Run history', [`- ${s.date} ${linkTo(rel)}: ${ids.map(L).join(', ')} · ${ok ? 'ok' : 'problems'}${rv}`]);
  if (lessons.length) appendUnder(projRel, 'Lessons', lessons);
  for (const id of ids) touchAgent(id, L(id), `- ${s.date} ${linkTo(rel)} (${state[id]?.done?.ok ? 'ok' : 'failed'})`);
  touchHome(`- ${s.date} ${s.time} · run on ${linkTo(projRel)} · ${linkTo(rel)}`);
  return rel;
}

/** After a council. */
function recordCouncil({ question, members, summary, writer, signoffs, transcript, repoPath, labels }) {
  ensure();
  const s = stamp();
  const L = (id) => labels[id] || id;
  const repoName = repoPath ? path.basename(repoPath) : null;
  const rel = `Councils/${s.date} ${s.time} ${safeName(question, 50)}.md`;
  const agree = Object.values(signoffs || {}).filter((x) => x.verdict === 'AGREE').length;
  const body = [
    '---',
    'type: council',
    `question: "${String(question).replace(/"/g, "'").replace(/\n/g, ' ').slice(0, 300)}"`,
    repoName ? `project: "${repoName}"` : null,
    `date: ${s.iso}`,
    `members: [${members.join(', ')}]`,
    `agreement: "${agree}/${members.length}"`,
    '---',
    `# Council: ${safeName(question, 90)}`,
    '',
    `Members: ${members.map((m) => linkTo(`Agents/${safeName(L(m))}`)).join(', ')}${repoName ? ` · project ${linkTo(`Projects/${safeName(repoName)}`)}` : ''} · summary by ${L(writer)} · ${agree} of ${members.length} agree`,
    '',
    summary ? summary.trim() : '(no summary)',
    '',
    '## Sign-off',
    ...Object.entries(signoffs || {}).map(([m, x]) => `- ${L(m)}: ${x.verdict}${x.note ? ` · ${x.note}` : ''}`),
    '',
    '---',
    '',
    '## Full discussion',
    '',
    (transcript || '').replace(/^# .*\n/, '').trim(),
    '',
  ].filter((l) => l !== null);
  write(rel, body.join('\n'));
  if (repoName) {
    const projRel = ensureProject(repoName, repoPath);
    const d = decisionOf(summary);
    appendUnder(projRel, 'Decisions', [`- ${s.date} ${linkTo(rel)}: ${(d || '').replace(/\s+/g, ' ').slice(0, 300)}`]);
  }
  for (const m of members) touchAgent(m, L(m), `- ${s.date} ${linkTo(rel)} (${signoffs?.[m]?.verdict || 'no sign-off'})`);
  touchHome(`- ${s.date} ${s.time} · council ${linkTo(rel)} · ${agree}/${members.length} agree`);
  return rel;
}

/** For the app's Memory tab. */
function listNotes() {
  ensure();
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(path.join(vaultDir(), d), { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const rel = d ? `${d}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(rel);
      else if (ent.name.endsWith('.md')) out.push({ path: rel, folder: d.split('/')[0] || '', title: ent.name.replace(/\.md$/, '') });
    }
  };
  walk('');
  return out.sort((a, b) => (a.folder === b.folder ? b.path.localeCompare(a.path) : a.folder.localeCompare(b.folder)));
}

// ------------------------------------------------------------------ the notes app (Memory view)
// Links work like Obsidian's: [[Note]], [[Folder/Note]], [[Note|shown text]], [[Note#Heading]].
// A bare name matches any note with that file name; the shortest path wins.

const WIKI = /\[\[([^\]|#\n]+)(#[^\]|\n]*)?(\|[^\]\n]*)?\]\]/g;

function parseLinks(text) {
  const out = [];
  for (const m of String(text || '').matchAll(WIKI)) out.push(m[1].trim());
  return out;
}

function parseTags(text) {
  const tags = new Set();
  const fm = String(text || '').match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    const t = fm[1].match(/^tags:\s*\[?([^\]\n]*)\]?/m);
    if (t) for (const x of t[1].split(',')) if (x.trim()) tags.add(x.trim().replace(/^#/, ''));
    const type = fm[1].match(/^type:\s*(\S+)/m);
    if (type) tags.add(type[1]);
  }
  const body = String(text || '').replace(/^---\n[\s\S]*?\n---/, '').replace(/```[\s\S]*?```/g, '');
  for (const m of body.matchAll(/(^|\s)#([A-Za-z][\w/-]*)/g)) tags.add(m[2]);
  return [...tags];
}

function resolveLink(target, notes) {
  const t = String(target).trim().replace(/\.md$/i, '').toLowerCase();
  const exact = notes.find((n) => n.path.replace(/\.md$/, '').toLowerCase() === t);
  if (exact) return exact.path;
  const base = t.split('/').pop();
  const byName = notes.filter((n) => n.title.toLowerCase() === base).sort((a, b) => a.path.length - b.path.length);
  return byName[0]?.path || null;
}

/** Every note with its links, tags and time: what the notes app, backlinks and graph are built from. */
function index() {
  const notes = listNotes();
  for (const n of notes) {
    const text = read(n.path) || '';
    const st = fs.statSync(full(n.path));
    n.mtime = st.mtimeMs;
    n.size = st.size;
    n.tags = parseTags(text);
    n.rawLinks = parseLinks(text);
    const h = text.replace(/^---\n[\s\S]*?\n---\n/, '').match(/^#\s+(.+)$/m);
    n.heading = h ? h[1].trim() : n.title;
  }
  for (const n of notes) {
    const links = new Set();
    const unresolved = new Set();
    for (const l of n.rawLinks) {
      const p = resolveLink(l, notes);
      if (p && p !== n.path) links.add(p);
      else if (!p) unresolved.add(l);
    }
    n.links = [...links];
    n.unresolved = [...unresolved];
    delete n.rawLinks;
  }
  return notes;
}

/** Notes that link to `rel`, with the line the link sits on. */
function backlinks(rel) {
  const notes = index();
  const out = [];
  for (const n of notes) {
    if (n.path === rel || !n.links.includes(rel)) continue;
    const lines = (read(n.path) || '').split('\n');
    const hits = lines.filter((l) => [...l.matchAll(WIKI)].some((m) => resolveLink(m[1], notes) === rel)).slice(0, 3);
    out.push({ path: n.path, title: n.title, folder: n.folder, lines: hits.map((l) => l.trim().slice(0, 240)) });
  }
  return out;
}

/** Plain text search over titles and contents. */
function search(query, limit = 40) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const n of listNotes()) {
    const text = read(n.path) || '';
    const inTitle = n.title.toLowerCase().includes(q);
    const lines = text.split('\n').filter((l) => l.toLowerCase().includes(q) && !/^---$|^\w+:/.test(l)).slice(0, 3);
    if (inTitle || lines.length) out.push({ path: n.path, title: n.title, folder: n.folder, inTitle, lines: lines.map((l) => l.trim().slice(0, 200)) });
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => Number(b.inTitle) - Number(a.inTitle));
}

function uniquePath(folder, title) {
  const base = safeName(title, 80);
  let rel = folder ? `${folder}/${base}.md` : `${base}.md`;
  for (let i = 2; read(rel) !== null; i++) rel = folder ? `${folder}/${base} ${i}.md` : `${base} ${i}.md`;
  return rel;
}

/** New note; returns its path. */
function create(title, folder = '') {
  ensure();
  const f = String(folder || '').replace(/^\/+|\/+$/g, '');
  const rel = uniquePath(f, title || 'Untitled');
  write(rel, `# ${path.basename(rel, '.md')}\n\n`);
  return rel;
}

/** Rename a note and update every [[link]] to it, like Obsidian does. Returns the new path. */
function rename(rel, newTitle) {
  const notes = listNotes();
  if (read(rel) === null) throw new Error(`no such note: ${rel}`);
  const folder = path.dirname(rel) === '.' ? '' : path.dirname(rel);
  const target = folder ? `${folder}/${safeName(newTitle, 80)}.md` : `${safeName(newTitle, 80)}.md`;
  if (target === rel) return rel;
  if (read(target) !== null) throw new Error(`a note called "${newTitle}" already exists here`);
  const newNoExt = target.replace(/\.md$/, '');
  const newTitleText = path.basename(target, '.md');
  for (const n of notes) {
    const text = read(n.path);
    if (!text || !text.includes('[[')) continue;
    const next = text.replace(WIKI, (all, t, heading = '', alias = '') => {
      if (resolveLink(t, notes) !== rel) return all;
      const keepPath = t.includes('/');
      return `[[${keepPath ? newNoExt : newTitleText}${heading}${alias}]]`;
    });
    if (next !== text) write(n.path, next);
  }
  fs.renameSync(full(rel), full(target));
  // keep the first heading in step with the name when it matched the old name
  const text = read(target);
  const oldTitle = path.basename(rel, '.md');
  if (text.startsWith(`# ${oldTitle}\n`)) write(target, text.replace(`# ${oldTitle}\n`, `# ${newTitleText}\n`));
  return target;
}

/** Move a note to the vault's .trash folder (as Obsidian does). Nothing is deleted. */
function trash(rel) {
  if (read(rel) === null) throw new Error(`no such note: ${rel}`);
  const s = stamp();
  const dest = `.trash/${s.date} ${s.time} ${rel.replace(/\//g, ' - ')}`;
  fs.mkdirSync(path.dirname(full(dest)), { recursive: true });
  fs.renameSync(full(rel), full(dest));
  return dest;
}

module.exports = {
  vaultDir, ensure, memoryFor, recordRun, recordCouncil, extractLessons, listNotes, read, write, appendUnder, safeName,
  parseLinks, parseTags, resolveLink, index, backlinks, search, create, rename, trash,
};
