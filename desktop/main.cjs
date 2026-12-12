'use strict';
// Rebgent desktop app: the window (ui/) on top of the same engine the terminal uses.
// The engine runs here in the main process; every event is forwarded to the window.

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const platform = require('../engine/platform.cjs');

// Started from the app menu or Dock, the app gets a short PATH. Agents (and the tests they run)
// need the same PATH a terminal has.
(() => {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  const home = require('os').homedir();
  const extra = platform.IS_WIN ? [] : [path.join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/snap/bin'];
  process.env.PATH = [...new Set([...dirs, ...extra])].filter(Boolean).join(path.delimiter);
})();

const { AGENTS } = require('../engine/agents.cjs');
const { PROVIDERS, getKey, saveKey } = require('../engine/providers.cjs');
const { listModels } = require('../engine/models.cjs');
const ollama = require('../engine/ollama.cjs');
const projects = require('../engine/projects.cjs');
const { startWork } = require('../engine/work.cjs');
const { startCouncil } = require('../engine/council.cjs');
const { fork } = require('child_process');
const vault = require('../engine/vault.cjs');
const history = require('../engine/history.cjs');

let win = null;
const sessions = new Map(); // id -> { kind, handle }
let sessionCounter = 0;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 960,
    minWidth: 1180,
    minHeight: 760,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    title: 'Rebgent',
    icon: path.join(ROOT, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(ROOT, 'ui', 'index.html'));
  win.once('ready-to-show', () => win.show());
  // the window's console goes to the app log, which helps when something breaks
  win.webContents.on('console-message', (e) => {
    const { level, message, sourceId, lineNumber } = e;
    if (level === 'warning' || level === 'error' || level >= 2) console.log(`[window] ${message} (${String(sourceId || '').split('/').pop()}:${lineNumber})`);
  });
  win.on('maximize', () => send('window:state', { maximized: true }));
  win.on('unmaximize', () => send('window:state', { maximized: false }));
}

// ------------------------------------------------------------------ IPC
ipcMain.handle('window:control', (_e, action) => {
  if (!win) return;
  if (action === 'minimize') win.minimize();
  else if (action === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
  else if (action === 'close') win.close();
});

ipcMain.handle('app:agents', () =>
  Object.entries(AGENTS).map(([id, a]) => ({
    id,
    label: a.label,
    bin: a.bin === process.execPath ? 'built-in' : a.bin,
    provider: PROVIDERS[id] ? { transport: PROVIDERS[id].transport, defaultModel: PROVIDERS[id].defaultModel, needsKey: !!PROVIDERS[id].keyName, hasKey: !!getKey(id), signup: PROVIDERS[id].signup || null } : null,
    installed: !!platform.which(a.bin),
  })),
);

ipcMain.handle('app:info', () => ({
  platform: process.platform,
  vaultDir: vault.vaultDir(),
  capMode: platform.memoryCapMode(),
  dataDir: platform.appDirs().data,
  version: require('../package.json').version,
}));

ipcMain.handle('app:doc', () => fs.readFileSync(path.join(ROOT, 'docs', 'HOW-IT-WORKS.md'), 'utf8'));

ipcMain.handle('app:pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose the project (a git repository)' });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('app:open', (_e, p) => (p && fs.existsSync(p) ? shell.openPath(p) : 'not found'));
ipcMain.handle('app:openExternal', (_e, url) => (/^https?:\/\//i.test(String(url)) ? shell.openExternal(String(url)) : 'only web links'));

ipcMain.handle('ollama:models', async () => {
  try {
    const res = await fetch(`${PROVIDERS.local.baseUrl}/api/tags`, { signal: AbortSignal.timeout(4000) });
    const j = await res.json();
    return (j.models || []).map((m) => ({ name: m.name, size: m.size }));
  } catch {
    return null; // Ollama not running
  }
});

// Building without choosing a folder: find one by name, or make a new one.
ipcMain.handle('project:preview', (_e, o) => projects.preview(o || {}));
ipcMain.handle('project:prepare', (_e, dir) => projects.prepare(String(dir)));

// Local models (Agents view): start Ollama, installed models, the online catalogue, download, test.
const pulls = new Map(); // model name -> AbortController
ipcMain.handle('ollama:status', () => ollama.status());
ipcMain.handle('ollama:start', () => ollama.start());
ipcMain.handle('ollama:stop', () => ollama.stop());
ipcMain.handle('ollama:installed', () => ollama.installed());
ipcMain.handle('ollama:library', (_e, o) => ollama.library(o || {}));
ipcMain.handle('ollama:tags', (_e, name) => ollama.tags(String(name)));
ipcMain.handle('ollama:hardware', () => ollama.hardware());
ipcMain.handle('ollama:remove', (_e, name) => ollama.remove(String(name)));
ipcMain.handle('ollama:test', (_e, name) => ollama.test(String(name)));
ipcMain.handle('ollama:pull', async (_e, name) => {
  name = String(name);
  if (pulls.has(name)) return { ok: false, error: 'already downloading' };
  const ac = new AbortController();
  pulls.set(name, ac);
  try {
    await ollama.pull(name, (p) => send('ollama:progress', { name, ...p }), ac.signal);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: ac.signal.aborted ? 'cancelled' : err.message };
  } finally {
    pulls.delete(name);
    send('ollama:progress', { name, status: 'finished' });
  }
});
ipcMain.handle('ollama:cancelPull', (_e, name) => (pulls.get(String(name))?.abort(), true));

// The models each agent can use (Build, Council and Agents let the user pick one per agent).
ipcMain.handle('models:list', (_e, id, refresh) => listModels(String(id), { refresh: !!refresh }));

ipcMain.handle('keys:list', () =>
  Object.entries(PROVIDERS)
    .filter(([, p]) => p.keyName)
    .map(([id, p]) => ({ id, label: p.label, set: !!getKey(id), signup: p.signup })),
);
ipcMain.handle('keys:set', (_e, { id, value }) => {
  saveKey(id, value ? String(value).trim() : null);
  return !!getKey(id);
});

ipcMain.handle(
  'doctor:run',
  (_e, { live }) =>
    new Promise((resolve, reject) => {
      const child = fork(path.join(__dirname, 'doctor-worker.cjs'), [], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      child.on('message', (m) => {
        if (m.row) send('doctor:row', m.row);
        if (m.done) resolve(m.res);
        if (m.error) reject(new Error(m.error));
      });
      child.on('exit', () => resolve(null));
      child.send({ live: !!live });
    }),
);

// ---- the notes app (Memory view): every note is a Markdown file in the vault folder
const noteArg = (rel) => {
  if (typeof rel !== 'string' || !rel.endsWith('.md')) throw new Error('notes are .md files');
  return rel;
};
ipcMain.handle('vault:index', () => {
  vault.ensure();
  return { dir: vault.vaultDir(), notes: vault.index() };
});
ipcMain.handle('vault:read', (_e, rel) => vault.read(noteArg(rel)));
ipcMain.handle('vault:write', (_e, rel, text) => {
  if (typeof text !== 'string') throw new Error('note text must be a string');
  vault.write(noteArg(rel), text);
  return true;
});
ipcMain.handle('vault:create', (_e, title, folder) => vault.create(String(title || 'Untitled'), String(folder || '')));
ipcMain.handle('vault:rename', (_e, rel, title) => vault.rename(noteArg(rel), String(title)));
ipcMain.handle('vault:trash', (_e, rel) => vault.trash(noteArg(rel)));
ipcMain.handle('vault:search', (_e, q) => vault.search(String(q || '')));
ipcMain.handle('vault:backlinks', (_e, rel) => vault.backlinks(noteArg(rel)));
ipcMain.handle('vault:openFolder', () => shell.openPath(vault.ensure()));

ipcMain.handle('history:list', () => history.list());
ipcMain.handle('history:lastKnown', () => history.lastKnown());
ipcMain.handle('history:load', (_e, id) => history.load(id));

ipcMain.handle('agy:limits', () => {
  try {
    return AGENTS.gemini.limits();
  } catch {
    return [];
  }
});

function track(kind, handle) {
  const id = `s${++sessionCounter}`;
  sessions.set(id, { kind, handle });
  handle.on('event', (e) => send('rebgent:event', { session: id, ...e }));
  handle.on('finished', (r) => {
    sessions.delete(id);
    send('rebgent:finished', { session: id, kind, result: JSON.parse(JSON.stringify(r)) });
  });
  return id;
}

ipcMain.handle('work:start', (_e, o) => {
  const handle = startWork({ repo: o.repo, tasks: o.tasks, mode: o.mode, models: o.models || {}, numCtx: o.numCtx || {}, memory: o.memory || '2G', review: o.review !== false });
  return track('work', handle);
});

ipcMain.handle('council:start', (_e, o) => {
  const handle = startCouncil({
    question: o.question,
    members: o.members,
    rounds: o.rounds,
    words: o.words,
    revisions: o.revisions,
    repo: o.repo || undefined,
    moderator: o.moderator || undefined,
    models: o.models || {},
    numCtx: o.numCtx || {},
  });
  return track('council', handle);
});

ipcMain.handle('session:stop', (_e, id) => {
  const s = sessions.get(id);
  if (s) s.handle.stop();
  return !!s;
});

// ------------------------------------------------------------------ lifecycle
app.setName('Rebgent');
// A separate profile (window state, chosen project) for demos and screenshots.
if (process.env.REBGENT_USER_DATA) app.setPath('userData', process.env.REBGENT_USER_DATA);
if (process.platform === 'linux') app.commandLine.appendSwitch('enable-transparent-visuals');
// One window only: opening the app again brings the existing window to the front.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(createWindow);
}
app.on('window-all-closed', () => {
  for (const s of sessions.values()) s.handle.stop();
  app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
