'use strict';
// Starts one agent as a child process and turns its output into common events.
//
// Memory cap per agent (see platform.cjs): a systemd scope on systemd Linux, a process-tree
// watchdog everywhere else (other distros, macOS, Windows). Either way an agent that runs out of
// memory is stopped on its own; the terminal, Rebgent and the other agents keep running.
//
// Prompts go in on stdin when the agent supports it (Claude, Codex): no quoting problems, no
// command-line length limit (Windows allows ~32k characters).

const { EventEmitter } = require('events');
const readline = require('readline');
const { spawnCapped, memoryCapMode, which } = require('./platform.cjs');

const live = new Set();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Agents run in their own process groups, so they would outlive a crashed Rebgent. Don't let them.
  process.on('exit', () => {
    for (const h of live) h.stop();
  });
}

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  // When Rebgent is started from inside a Claude Code terminal these would make the
  // child think it is nested inside that session.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

/**
 * @param adapter  one of AGENTS from agents.cjs
 * @param opts     { cwd, prompt, readOnly, model, memoryMax='2G', timeoutMs, env, ... }
 * @returns EventEmitter: 'event' (common event + agent + ts), 'exit' ({code, signal, ms}),
 *          with .stop(), .pid and .capMode
 */
function runAgent(adapter, opts) {
  installExitHook();
  const { memoryMax = '2G', timeoutMs = 0, env, ...rest } = opts;
  const ev = new EventEmitter();
  const started = Date.now();
  let lastText = '';
  let gotDone = false;
  let timedOut = false;
  let overMemory = null;
  let stderrTail = '';

  const emit = (e) => {
    if (e.kind === 'text') lastText = e.delta ? lastText + e.text : e.text;
    if (e.kind === 'done') {
      if (gotDone) return;
      gotDone = true;
      if (!e.summary && lastText) e.summary = lastText;
    }
    ev.emit('event', { agent: adapter.id, ts: Date.now(), ...e });
  };

  if (!which(adapter.bin)) {
    setImmediate(() => {
      emit({ kind: 'error', text: `${adapter.bin} is not installed or not on PATH` });
      emit({ kind: 'done', ok: false, summary: `${adapter.bin} not found` });
      ev.emit('exit', { code: null, signal: null, ms: 0, timedOut: false, stderr: '' });
    });
    ev.stop = () => {};
    return ev;
  }

  const parser = adapter.parser({ emit, opts: rest });
  const viaStdin = adapter.promptVia === 'stdin';
  const args = adapter.args(rest);

  const h = spawnCapped(adapter.bin, args, {
    cwd: rest.cwd,
    env: cleanEnv({ ...(adapter.env || {}), ...(env || {}) }),
    memoryMax,
    stdin: viaStdin ? 'pipe' : 'ignore', // stdin must be closed: `codex exec` otherwise waits for more input
    label: adapter.id,
  });
  const child = h.child;
  live.add(h);
  ev.pid = child.pid;
  ev.capMode = h.mode;
  h.onOverMemory((rss) => {
    overMemory = rss;
    emit({ kind: 'error', text: `used ${Math.round(rss / 1048576)} MB, over its ${memoryMax} memory cap; stopped` });
  });

  if (viaStdin) {
    child.stdin.on('error', () => {}); // agent exited before reading everything
    child.stdin.end(rest.prompt);
  }

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      return emit({ kind: 'log', text: t });
    }
    let events;
    try {
      events = parser.parse(obj) || [];
    } catch (err) {
      events = [{ kind: 'error', text: `parser: ${err.message}` }];
    }
    for (const e of events) emit(e);
  });

  child.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-4000);
  });

  child.on('error', (err) => {
    emit({ kind: 'error', text: `could not start ${adapter.bin}: ${err.message}` });
  });

  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        emit({ kind: 'error', text: `no answer after ${Math.round(timeoutMs / 1000)} s; stopping` });
        h.stop();
      }, timeoutMs)
    : null;

  child.on('close', (code, signal) => {
    if (timer) clearTimeout(timer);
    live.delete(h);
    try {
      parser.stop?.();
    } catch {
      /* ignore */
    }
    const ms = Date.now() - started;
    if (!gotDone) {
      const ok = code === 0 && !signal && !timedOut && !overMemory;
      let summary = lastText || null;
      if (!ok) {
        const why = timedOut
          ? 'timed out'
          : overMemory || code === 137 || signal === 'SIGKILL'
            ? `stopped (over the ${memoryMax} memory cap, or killed)`
            : `exit ${code ?? signal}`;
        const tail = stderrTail
          .trim()
          .split('\n')
          .filter((l) => !/^\d{4}-\d\d-\d\dT.*(WARN|INFO|ERROR codex_mcp)/.test(l))
          .slice(-3)
          .join(' | ');
        summary = `${why}${tail ? ' — ' + tail : ''}`;
      }
      emit({ kind: 'done', ok, summary, timedOut });
    }
    ev.emit('exit', { code, signal, ms, timedOut, stderr: stderrTail });
  });

  ev.stop = h.stop;
  return ev;
}

module.exports = { runAgent, memoryCapMode };
