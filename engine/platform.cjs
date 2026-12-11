'use strict';
// Everything that differs between Linux distros, Windows and macOS lives here:
//   - where Rebgent keeps its data and settings
//   - finding a program on PATH (incl. Windows .exe/.cmd and the short PATH macOS gives GUI apps)
//   - starting a program (Windows .cmd shims need cmd.exe and careful quoting)
//   - running a shell command (bash, plain sh on distros without bash, cmd.exe on Windows)
//   - memory caps: systemd scopes where systemd exists, otherwise a watchdog that measures the
//     agent's whole process tree and stops it when it goes over the cap
//   - stopping an agent together with every process it started

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

// ------------------------------------------------------------------ folders
function appDirs() {
  if (process.env.REBGENT_HOME) {
    const h = path.resolve(process.env.REBGENT_HOME);
    return { data: path.join(h, 'data'), config: path.join(h, 'config') };
  }
  const home = os.homedir();
  if (IS_WIN) {
    return {
      data: path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Rebgent'),
      config: path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Rebgent'),
    };
  }
  if (IS_MAC) {
    const base = path.join(home, 'Library', 'Application Support', 'Rebgent');
    return { data: base, config: base };
  }
  return {
    data: path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'rebgent'),
    config: path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'rebgent'),
  };
}

// ------------------------------------------------------------------ finding programs
function searchDirs() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (!IS_WIN) {
    // A desktop app started from the dock/menu (macOS especially) gets a minimal PATH.
    const home = os.homedir();
    dirs.push(path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), path.join(home, 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/snap/bin');
  } else {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    dirs.push(path.join(appData, 'npm'), path.join(os.homedir(), '.local', 'bin'), path.join(local, 'Programs', 'Ollama'));
  }
  return [...new Set(dirs)];
}

/** Full path of a program, or null. */
function which(bin) {
  if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
  const exts = IS_WIN ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const names = IS_WIN && path.extname(bin) ? [bin] : exts.map((e) => bin + e.toLowerCase());
  for (const d of searchDirs()) {
    for (const n of names) {
      const p = path.join(d, n);
      try {
        if (!fs.statSync(p).isFile()) continue;
        if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ starting programs
// cmd.exe quoting, as done by the widely used cross-spawn package. npm's .cmd shims re-parse
// their arguments, so metacharacters are escaped twice.
const META = /([()\][%!^"`<>&|;, *?])/g;
function escapeCmdArg(arg, twice) {
  let a = `${arg}`;
  if (/[\r\n]/.test(a)) throw new Error('arguments for .cmd programs cannot contain line breaks');
  a = a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  a = `"${a}"`.replace(META, '^$1');
  return twice ? a.replace(META, '^$1') : a;
}

/** How to start `bin args` on this OS: { cmd, args, options } for child_process.spawn. */
function commandFor(bin, args) {
  const file = which(bin) || bin;
  if (IS_WIN && /\.(cmd|bat)$/i.test(file)) {
    const line = [file.replace(META, '^$1'), ...args.map((a) => escapeCmdArg(a, true))].join(' ');
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
  }
  return { cmd: file, args, options: {} };
}

/** Run a short program and wait (used by checks such as `codex login status`). */
function runSync(bin, args, { timeout = 20000 } = {}) {
  if (!which(bin)) return { ok: false, out: '', missing: true };
  const c = commandFor(bin, args);
  const r = spawnSync(c.cmd, c.args, { ...c.options, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim(), missing: false };
}

/** A shell command line (tests, the built-in agent's run_command). */
function shellCommand(line) {
  if (IS_WIN) return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', line], options: { windowsVerbatimArguments: true } };
  if (which('bash')) return { cmd: which('bash'), args: ['-lc', line], options: {} };
  return { cmd: which('sh') || '/bin/sh', args: ['-c', line], options: {} }; // Alpine & co. have no bash
}

/** Link a folder (node_modules into a worktree). Windows junctions need no admin rights. */
function linkDir(src, dst) {
  fs.symlinkSync(src, dst, IS_WIN ? 'junction' : 'dir');
}

// ------------------------------------------------------------------ memory caps
let scopeOk;
function canUseScope() {
  if (scopeOk === undefined) {
    scopeOk = false;
    if (IS_LINUX && which('systemd-run')) {
      const r = spawnSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], { stdio: 'ignore', timeout: 10000 });
      scopeOk = r.status === 0;
    }
  }
  return scopeOk;
}

/** 'systemd' | 'watchdog' | 'off'. Override with REBGENT_MEMORY_CAP=watchdog|off. */
function memoryCapMode() {
  const forced = process.env.REBGENT_MEMORY_CAP;
  if (forced === 'watchdog' || forced === 'off') return forced;
  return canUseScope() ? 'systemd' : 'watchdog';
}

function parseSize(s) {
  const m = String(s).trim().match(/^([\d.]+)\s*([KMGT]?)i?B?$/i);
  if (!m) return null;
  return Math.round(Number(m[1]) * 1024 ** ' KMGT'.indexOf((m[2] || ' ').toUpperCase()));
}

let pageSize;
/** pid -> { ppid, rss (bytes) } for every process on the machine. */
function processTable() {
  return new Promise((resolve) => {
    const table = new Map();
    if (IS_LINUX) {
      if (!pageSize) pageSize = Number(spawnSync('getconf', ['PAGESIZE'], { encoding: 'utf8' }).stdout) || 4096;
      for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
          const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          table.set(Number(name), { ppid: Number(f[1]), rss: Number(f[21]) * pageSize });
        } catch {
          /* process ended while reading */
        }
      }
      return resolve(table);
    }
    if (IS_WIN) {
      const ps = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }';
      return execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 8 << 20 }, (err, out) => {
        for (const l of (out || '').split(/\r?\n/)) {
          const [pid, ppid, rss] = l.trim().split(/\s+/).map(Number);
          if (pid) table.set(pid, { ppid, rss });
        }
        resolve(table);
      });
    }
    execFile('ps', ['-A', '-o', 'pid=,ppid=,rss='], { maxBuffer: 8 << 20 }, (err, out) => {
      for (const l of (out || '').split('\n')) {
        const [pid, ppid, rssKb] = l.trim().split(/\s+/).map(Number);
        if (pid) table.set(pid, { ppid, rss: rssKb * 1024 });
      }
      resolve(table);
    });
  });
}

function treePids(root, table) {
  const kids = new Map();
  for (const [pid, p] of table) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(pid);
  }
  const out = [];
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop();
    if (out.includes(pid)) continue;
    out.push(pid);
    stack.push(...(kids.get(pid) || []));
  }
  return out;
}

function treeRss(root, table) {
  return treePids(root, table).reduce((sum, pid) => sum + (table.get(pid)?.rss || 0), 0);
}

/** Poll the process tree's memory; call onOver(rssBytes) once if it passes the cap. */
function watchMemory(pid, capBytes, onOver, intervalMs = IS_WIN ? 4000 : 2000) {
  let stopped = false;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const rss = treeRss(pid, await processTable());
      if (!stopped && rss > capBytes) {
        stopped = true;
        clearInterval(timer);
        onOver(rss);
      }
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// ------------------------------------------------------------------ capped start + stop
let unitCounter = 0;
/**
 * Start a program with a memory cap. Returns { child, stop(), mode, onOverMemory(cb) }.
 * opts: { cwd, env, memoryMax: '2G', stdin: 'pipe'|'ignore', label }
 */
function spawnCapped(bin, args, opts = {}) {
  const mode = opts.memoryMax ? memoryCapMode() : 'off';
  const base = commandFor(bin, args);
  let cmd = base.cmd;
  let argv = base.args;
  let unit = null;
  if (mode === 'systemd') {
    unit = `rebgent-${(opts.label || 'agent').replace(/[^a-z0-9-]/gi, '')}-${process.pid}-${++unitCounter}-${Date.now().toString(36)}`;
    argv = ['--user', '--scope', '--quiet', `--unit=${unit}`, '-p', `MemoryMax=${opts.memoryMax}`, '-p', 'MemorySwapMax=0', '--', base.cmd, ...base.args];
    cmd = 'systemd-run';
  }
  const child = spawn(cmd, argv, {
    ...base.options,
    cwd: opts.cwd,
    env: opts.env,
    stdio: [opts.stdin || 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: !IS_WIN, // own process group on Unix, so the whole tree can be stopped
  });

  const alive = () => child.exitCode === null && child.signalCode === null;
  const signalTree = (sig) => {
    if (IS_WIN) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    }
    if (unit) spawnSync('systemctl', ['--user', 'kill', `--signal=${sig}`, `${unit}.scope`], { stdio: 'ignore' });
    try {
      process.kill(-child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* already gone */
      }
    }
  };
  const stop = () => {
    if (!alive()) return;
    signalTree('SIGTERM');
    setTimeout(() => alive() && signalTree('SIGKILL'), 5000).unref();
  };

  let overCb = null;
  let stopWatch = null;
  if (mode === 'watchdog' && child.pid) {
    const cap = parseSize(opts.memoryMax);
    if (cap) {
      stopWatch = watchMemory(child.pid, cap, (rss) => {
        overCb?.(rss);
        signalTree('SIGKILL');
      });
    }
  }
  child.on('close', () => stopWatch?.());
  return { child, stop, mode, onOverMemory: (cb) => (overCb = cb) };
}

module.exports = {
  IS_WIN,
  IS_MAC,
  IS_LINUX,
  appDirs,
  which,
  commandFor,
  escapeCmdArg,
  runSync,
  shellCommand,
  linkDir,
  canUseScope,
  memoryCapMode,
  parseSize,
  processTable,
  treeRss,
  treePids,
  watchMemory,
  spawnCapped,
};
