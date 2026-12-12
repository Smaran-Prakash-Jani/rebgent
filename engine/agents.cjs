'use strict';
// Agent adapters. Each adapter knows, for one AI:
//   bin, args(opts)          the command line for a headless run (opts.readOnly for discussions)
//   parser({ emit, opts })   a per-run reader that turns each JSON line into common events
//   limits()                 (optional) current subscription-limit use, from the agent's own tool
//
// Common events (dashboard, CLI and council only ever see these):
//   start   { model }                       text  { text, delta? }
//   tool    { tool, detail }                file  { files: [{path, change}] }
//   context { used, window, exact }         how full the agent's context window is (tokens)
//   limit   { window, used, resetsAt }      subscription window use, 0..1
//   usage   { input, output, cost? }        done  { ok, summary }       error { text }

const fs = require('fs');
const os = require('os');
const path = require('path');
const { PROVIDERS } = require('./providers.cjs');
const { runSync, IS_WIN } = require('./platform.cjs');

function short(value, n = 160) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if (s === undefined) return '';
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

function toolDetail(input) {
  if (!input || typeof input !== 'object') return short(input);
  return short(
    input.command || input.CommandLine || input.file_path || input.Path || input.path || input.TargetFile || input.pattern || input.url || input.description || input,
  );
}

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

// Published context windows, used only until the agent reports its own.
const KNOWN_WINDOWS = [
  [/claude-(opus|sonnet)-5/, 1_000_000],
  [/claude-(fable|haiku)/, 200_000],
  [/gemini-4|Gemini 4/i, 1_048_576],
];
const knownWindow = (model) => (KNOWN_WINDOWS.find(([re]) => re.test(model || '')) || [])[1] || null;

// ================================================================ Claude Code
const claude = {
  id: 'claude',
  limits: () => claudeSavedLimits(),
  label: 'Claude',
  bin: 'claude',
  promptVia: 'stdin',
  args({ model, mcpConfig, readOnly, permissionMode = 'auto' }) {
    const a = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (readOnly) a.push('--permission-mode', 'default', '--tools', 'Read,Grep,Glob');
    else a.push('--permission-mode', permissionMode);
    // Only the MCP servers Rebgent hands over; the user's ~40 plugin servers stay off.
    a.push('--strict-mcp-config');
    if (mcpConfig) a.push('--mcp-config', mcpConfig);
    if (model) a.push('--model', model);
    return a;
  },
  parser() {
    let window = null;
    let lastMsg = null;
    return {
      parse(e) {
        switch (e.type) {
          case 'system':
            if (e.subtype === 'init') {
              window = knownWindow(e.model);
              return [{ kind: 'start', model: e.model }];
            }
            return []; // hook_started / hook_response and friends
          case 'assistant': {
            const out = [];
            const u = e.message?.usage;
            if (u && e.message?.id !== lastMsg) {
              lastMsg = e.message?.id;
              const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
              out.push({ kind: 'context', used, window, exact: true });
            }
            for (const block of e.message?.content || []) {
              if (block.type === 'text' && block.text?.trim()) out.push({ kind: 'text', text: block.text });
              else if (block.type === 'tool_use') {
                out.push({ kind: 'tool', tool: block.name, detail: toolDetail(block.input) });
                const p = block.input?.file_path;
                if (p && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(block.name)) {
                  out.push({ kind: 'file', files: [{ path: p, change: block.name === 'Write' ? 'write' : 'edit' }] });
                }
              }
            }
            return out;
          }
          case 'rate_limit_event': {
            const w = e.rate_limit_info?.unifiedWindows || {};
            return Object.entries(w).map(([name, v]) => ({ kind: 'limit', window: name, used: v.utilization, resetsAt: v.resetsAt ? v.resetsAt * 1000 : null }));
          }
          case 'result': {
            const u = e.usage || {};
            const out = [];
            const mu = Object.values(e.modelUsage || {})[0];
            if (mu?.contextWindow && mu.contextWindow !== window) {
              window = mu.contextWindow;
              out.push({ kind: 'context', used: null, window, exact: true });
            }
            out.push(
              { kind: 'usage', input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output: u.output_tokens || 0, cost: e.total_cost_usd },
              { kind: 'done', ok: e.subtype === 'success' && !e.is_error, summary: e.result || e.subtype },
            );
            return out;
          }
          default:
            return [];
        }
      },
    };
  },
};

// ================================================================ Codex CLI
function codexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}
function codexModel(explicit) {
  if (explicit) return explicit;
  try {
    const m = fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}
function codexWindowFromCache(model) {
  const c = readJson(path.join(codexHome(), 'models_cache.json'));
  return c?.models?.find((m) => m.slug === model)?.context_window || null;
}
function findRollout(threadId) {
  const pad = (n) => String(n).padStart(2, '0');
  for (const back of [0, 1]) {
    const d = new Date(Date.now() - back * 86400000);
    const dir = path.join(codexHome(), 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    try {
      const f = fs.readdirSync(dir).find((n) => n.endsWith(`${threadId}.jsonl`));
      if (f) return path.join(dir, f);
    } catch {
      /* no sessions that day */
    }
  }
  return null;
}
const WINDOW_NAMES = { 300: 'five_hour', 10080: 'seven_day' };

/** Codex's --json stream has no per-call token counts; its session log does. Tail it. */
function tailRollout(threadId, emit) {
  let file = null;
  let pos = 0;
  let partial = '';
  const read = () => {
    file = file || findRollout(threadId);
    if (!file) return;
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size <= pos) return;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - pos);
    fs.readSync(fd, buf, 0, buf.length, pos);
    fs.closeSync(fd);
    pos = size;
    const lines = (partial + buf.toString('utf8')).split('\n');
    partial = lines.pop();
    for (const l of lines) {
      if (!l.includes('"token_count"')) continue;
      let e;
      try {
        e = JSON.parse(l);
      } catch {
        continue;
      }
      const p = e.payload || {};
      if (p.type !== 'token_count') continue;
      const last = p.info?.last_token_usage;
      if (last) emit({ kind: 'context', used: (last.input_tokens || 0) + (last.output_tokens || 0), window: p.info.model_context_window || null, exact: true });
      for (const w of [p.rate_limits?.primary, p.rate_limits?.secondary]) {
        if (w && w.used_percent != null) {
          emit({ kind: 'limit', window: WINDOW_NAMES[w.window_minutes] || `${w.window_minutes}min`, used: w.used_percent / 100, resetsAt: w.resets_at ? w.resets_at * 1000 : null });
        }
      }
    }
  };
  const timer = setInterval(read, 1000);
  return () => {
    clearInterval(timer);
    read();
  };
}

const codex = {
  id: 'codex',
  limits: () => codexSavedLimits(),
  label: 'Codex',
  bin: 'codex',
  promptVia: 'stdin',
  args({ model, cwd, readOnly, sandbox = 'workspace-write' }) {
    const a = ['exec', '--json', '-s', readOnly ? 'read-only' : sandbox, '--skip-git-repo-check'];
    if (cwd) a.push('-C', cwd);
    if (model) a.push('-m', model);
    a.push('-'); // prompt comes on stdin
    return a;
  },
  parser({ emit, opts = {} } = {}) {
    let stopTail = null;
    const model = codexModel(opts.model);
    return {
      parse(e) {
        const it = e.item || {};
        switch (e.type) {
          case 'thread.started': {
            if (emit && e.thread_id) stopTail = tailRollout(e.thread_id, emit);
            const window = codexWindowFromCache(model);
            const out = [{ kind: 'start', model }];
            if (window) out.push({ kind: 'context', used: null, window, exact: false });
            return out;
          }
          case 'item.started':
            if (it.type === 'command_execution') return [{ kind: 'tool', tool: 'shell', detail: short(it.command) }];
            if (it.type === 'mcp_tool_call') return [{ kind: 'tool', tool: `${it.server}.${it.tool}`, detail: short(it.arguments) }];
            if (it.type === 'web_search') return [{ kind: 'tool', tool: 'web_search', detail: short(it.query) }];
            return [];
          case 'item.completed':
            if (it.type === 'agent_message' && it.text?.trim()) return [{ kind: 'text', text: it.text }];
            if (it.type === 'file_change') return [{ kind: 'file', files: (it.changes || []).map((c) => ({ path: c.path, change: c.kind })) }];
            if (it.type === 'error') return [{ kind: 'error', text: it.message || short(it) }];
            return [];
          case 'turn.completed': {
            const u = e.usage || {};
            return [{ kind: 'usage', input: u.input_tokens || 0, output: (u.output_tokens || 0) + (u.reasoning_output_tokens || 0) }];
          }
          case 'turn.failed':
            return [{ kind: 'done', ok: false, summary: e.error?.message || 'turn failed' }];
          case 'error':
            return [{ kind: 'error', text: e.message || short(e) }];
          default:
            return [];
        }
      },
      stop() {
        if (stopTail) stopTail();
      },
    };
  },
};

// ================================================================ Gemini (Antigravity CLI, `agy`)
function agyModel(explicit) {
  if (explicit) return explicit;
  return readJson(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'))?.model || 'Gemini';
}

const gemini = {
  id: 'gemini',
  label: 'Gemini',
  bin: 'agy',
  promptVia: 'arg', // agy has no plain-text stdin prompt (`-p -` sends a literal "-")
  args({ prompt, model, readOnly, mode = 'auto', runDir, cwd }) {
    // Windows caps a command line at ~32k characters. Past that, hand agy a file to read.
    if (IS_WIN && prompt.length > 24000) {
      const file = path.join(runDir || cwd || os.tmpdir(), `.rebgent-gemini-prompt-${Date.now()}.md`);
      fs.writeFileSync(file, prompt);
      prompt = `Your full instructions are in the file ${file}. Read that whole file first, then follow it exactly.`;
    }
    const a = ['-p', prompt, '--output-format', 'stream-json', '--mode', readOnly ? 'plan' : mode, '--disable-slash-commands'];
    if (model) a.push('--model', model);
    return a;
  },
  parser({ opts = {} } = {}) {
    const model = agyModel(opts.model);
    const window = knownWindow(model);
    let textStep = null;
    const stepText = {}; // step_index -> text, so the final answer can be rebuilt
    return {
      parse(e) {
        if (e.event === 'init') {
          const out = [{ kind: 'start', model }];
          if (window) out.push({ kind: 'context', used: null, window, exact: false });
          return out;
        }
        if (e.event === 'step_update') {
          const s = e.step_update || {};
          const out = [];
          if (s.step_type === 'agent_response') {
            if (s.text_delta) {
              const sep = textStep !== null && textStep !== s.step_index ? '\n\n' : '';
              textStep = s.step_index;
              stepText[s.step_index] = (stepText[s.step_index] || '') + s.text_delta;
              out.push({ kind: 'text', text: sep + s.text_delta, delta: true });
            }
            if (s.state === 'DONE' && s.usage) {
              const u = s.usage;
              out.push({ kind: 'context', used: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0), window, exact: true });
            }
          } else if (s.step_type === 'tool') {
            const params = s.tool_info?.parameters || {};
            if (s.state === 'ACTIVE') out.push({ kind: 'tool', tool: s.tool_name, detail: toolDetail(params) });
            const p = params.Path || params.TargetFile || params.file_path;
            if (s.state === 'DONE' && p && /write|edit|replace|create/i.test(s.tool_name || '')) {
              out.push({ kind: 'file', files: [{ path: p, change: /write|create/i.test(s.tool_name) ? 'write' : 'edit' }] });
            }
          }
          return out;
        }
        if (e.event === 'result') {
          const r = e.result || {};
          const u = r.usage || {};
          return [
            { kind: 'usage', input: (u.input_tokens || 0) + (u.cache_read_tokens || 0), output: (u.output_tokens || 0) + (u.thinking_tokens || 0) },
            // agy leaves `response` empty when its last step was a tool call; the answer is then the
            // text of its last speaking step. Never use the status word as the answer.
            { kind: 'done', ok: r.status === 'SUCCESS', summary: (r.response || '').trim() || (stepText[textStep] || '').trim() || null },
          ];
        }
        if (e.event === 'error' || e.error) return [{ kind: 'error', text: e.error?.message || short(e) }];
        return [];
      },
    };
  },
  /** `agy usage` prints "Gemini Models<TAB>Weekly Limit Remaining<TAB>72%<TAB><reset time>". */
  limits() {
    const r = runSync('agy', ['usage'], { timeout: 30000 });
    const out = [];
    for (const line of (r.out || '').split(/\r?\n/)) {
      const [, what, pct, reset] = line.split('\t');
      const m = pct && pct.match(/([\d.]+)%/);
      if (!m) continue;
      const window = /week/i.test(what) ? 'seven_day' : /five|5/i.test(what) ? 'five_hour' : what.trim();
      out.push({ kind: 'limit', window, used: 1 - Number(m[1]) / 100, resetsAt: reset ? Date.parse(reset) : null, asOf: Date.now() });
    }
    return out;
  },
};

// ================================================================ saved subscription limits
// Read what Claude Code and Codex last saved about your plan's usage. Nothing is sent anywhere
// and no tokens are spent. A window whose reset time has passed counts as unused again.
function limitRow(window, usedFraction, resetsAt, asOf) {
  const passed = resetsAt && resetsAt < Date.now();
  return { kind: 'limit', window, used: passed ? 0 : usedFraction, resetsAt: passed ? null : resetsAt, asOf, reset: !!passed };
}

/** Claude Code keeps its last usage check in ~/.claude.json (cachedUsageUtilization). */
function claudeSavedLimits(file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json')) {
  const u = readJson(file)?.cachedUsageUtilization;
  if (!u?.utilization) return [];
  const out = [];
  for (const w of ['five_hour', 'seven_day']) {
    const v = u.utilization[w];
    if (v && v.utilization != null) out.push(limitRow(w, (v.utilization_precise ?? v.utilization) / 100, v.resets_at ? Date.parse(v.resets_at) : null, u.fetchedAtMs || null));
  }
  return out;
}

/** Codex writes rate limits into its session logs; the newest one has the latest figures. */
function codexSavedLimits(home = codexHome()) {
  const root = path.join(home, 'sessions');
  let newest = null;
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Year/month/day folders: only the newest few of each level need looking at.
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse().slice(0, depth < 2 ? 2 : 3);
    for (const d of dirs) walk(path.join(dir, d), depth + 1);
    for (const e of entries) {
      if (!e.isFile() || !/^rollout-.*\.jsonl$/.test(e.name)) continue;
      const f = path.join(dir, e.name);
      const m = fs.statSync(f).mtimeMs;
      if (!newest || m > newest.m) newest = { f, m };
    }
  };
  walk(root, 0);
  if (!newest) return [];
  const lines = fs.readFileSync(newest.f, 'utf8').trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const rl = e.payload?.rate_limits || e.payload?.info?.rate_limits;
    if (!rl) continue;
    const asOf = Date.parse(e.timestamp) || newest.m;
    return [rl.primary, rl.secondary]
      .filter((w) => w && w.used_percent != null)
      .map((w) => limitRow(WINDOW_NAMES[w.window_minutes] || `${w.window_minutes}m`, w.used_percent / 100, w.resets_at ? w.resets_at * 1000 : w.resets_in_seconds ? asOf + w.resets_in_seconds * 1000 : null, asOf));
  }
  return [];
}

// ================================================================ Gemini CLI (optional; needs its own Google sign-in)
const geminiCli = {
  id: 'gemini-cli',
  label: 'Gemini CLI',
  bin: 'gemini',
  promptVia: 'arg',
  args({ prompt, model, readOnly, approvalMode = 'auto_edit' }) {
    const a = ['-p', prompt, '-o', 'stream-json', '--approval-mode', readOnly ? 'plan' : approvalMode];
    if (model) a.push('-m', model);
    return a;
  },
  parser() {
    return {
      parse(e) {
        switch (e.type) {
          case 'init':
            return [{ kind: 'start', model: e.model }];
          case 'message':
            return e.role === 'assistant' && e.content ? [{ kind: 'text', text: e.content, delta: !!e.delta }] : [];
          case 'tool_use':
            return [{ kind: 'tool', tool: e.tool_name, detail: toolDetail(e.parameters) }];
          case 'error':
            return [{ kind: 'error', text: e.message || short(e) }];
          case 'result':
            return [{ kind: 'done', ok: e.status === 'success', summary: e.error?.message || null }];
          default:
            return [];
        }
      },
    };
  },
};

// ================================================================ built-in Rebgent agent (local + API models)
const MINIAGENT = path.join(__dirname, 'miniagent.cjs');

function apiAgent(id) {
  const p = PROVIDERS[id];
  return {
    id,
    label: p.label,
    bin: process.execPath, // node (or the Electron binary inside the desktop app)
    env: { ELECTRON_RUN_AS_NODE: '1' }, // makes the Electron binary behave as plain Node
    promptVia: 'file',
    provider: id,
    args({ prompt, model, cwd, readOnly, noTools, numCtx, runDir }) {
      const dir = runDir || os.tmpdir();
      const file = path.join(dir, `.rebgent-${id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
      fs.writeFileSync(file, JSON.stringify({ provider: id, label: p.label, model, cwd, prompt, numCtx, tools: noTools ? 'none' : readOnly ? 'read' : 'full' }), { mode: 0o600 });
      return [MINIAGENT, file];
    },
    parser() {
      return {
        parse(e) {
          if (e.rebgent !== 1) return [];
          const { rebgent, ...ev } = e;
          return [ev];
        },
      };
    },
  };
}

const AGENTS = { claude, codex, gemini, 'gemini-cli': geminiCli };
for (const id of Object.keys(PROVIDERS)) AGENTS[id] = apiAgent(id);

/** Default parser for adapters (tests use this for one-off lines). */
function parseOnce(id, obj, opts) {
  return AGENTS[id].parser({ opts }).parse(obj);
}

module.exports = { AGENTS, short, parseOnce, knownWindow, tailRollout, findRollout, codexHome, codexModel, agyModel, claudeSavedLimits, codexSavedLimits };
