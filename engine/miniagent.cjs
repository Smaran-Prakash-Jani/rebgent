#!/usr/bin/env node
'use strict';
// The built-in Rebgent agent: a small tool-using coding agent for any model that has no CLI of
// its own (local Ollama models, DeepSeek, Qwen, Grok, OpenRouter, ...).
//
// Run as a child process by runner.cjs:  node engine/miniagent.cjs <config.json>
//   config: { provider, model, cwd, prompt, tools: 'full'|'read'|'none', numCtx?, maxSteps?, think? }
// Prints one common event per line (same shapes as agents.cjs), so it plugs into the same
// runner, dashboard and council as the CLI agents.
//
// Why not drive local models through Codex: Codex's own instructions are ~22k tokens, larger
// than the context a 6 GB GPU can hold next to the model. This agent's instructions are ~400.

const fs = require('fs');
const path = require('path');
const { PROVIDERS, getKey } = require('./providers.cjs');
const { spawnCapped, shellCommand } = require('./platform.cjs');

const out = (e) => process.stdout.write(JSON.stringify({ rebgent: 1, ...e }) + '\n');

// ------------------------------------------------------------------ tools
const TOOL_SPECS = {
  list_files: {
    description: 'List files under a directory of the project (skips .git and node_modules).',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Directory, relative to the project root. Default "."' } } },
  },
  read_file: {
    description: 'Read a text file of the project. Long files: use offset/limit (line numbers).',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } },
      required: ['path'],
    },
  },
  write_file: {
    description: 'Create or overwrite a file with the given full content.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  edit_file: {
    description: 'Replace one exact occurrence of old_text with new_text in a file.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  run_command: {
    description: 'Run a short shell command in the project root (2 minute limit), e.g. tests. No servers.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
};
const TOOLSETS = { full: Object.keys(TOOL_SPECS), read: ['list_files', 'read_file'], none: [] };

function inside(root, p) {
  const abs = path.resolve(root, p || '.');
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`path is outside the project: ${p}`);
  // Follow symlinks for paths that exist, so a link cannot point out of the project.
  // A new file's folders may not exist yet: resolve the nearest folder that does, then add the rest.
  // (Comparing an unresolved path with the resolved root breaks where temp folders are links, as on macOS.)
  let real = abs;
  for (let base = abs, rest = ''; ; ) {
    try {
      real = path.join(fs.realpathSync(base), rest);
      break;
    } catch {
      const up = path.dirname(base);
      if (up === base) break;
      rest = path.join(path.basename(base), rest);
      base = up;
    }
  }
  const rootReal = fs.realpathSync(root);
  const rel2 = path.relative(rootReal, real);
  if (rel2.startsWith('..') || path.isAbsolute(rel2)) throw new Error(`path is outside the project: ${p}`);
  return abs;
}

function listFiles(root, dir) {
  const base = inside(root, dir);
  const lines = [];
  const walk = (d, depth) => {
    if (lines.length >= 300 || depth > 4) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const p = path.join(d, ent.name);
      lines.push(path.relative(root, p) + (ent.isDirectory() ? '/' : ''));
      if (ent.isDirectory()) walk(p, depth + 1);
      if (lines.length >= 300) return lines.push('… (more files not shown)');
    }
  };
  walk(base, 0);
  return lines.join('\n') || '(empty)';
}

function runCommand(root, command) {
  return new Promise((resolve) => {
    const sh = shellCommand(command);
    // Same memory cap as an agent; the command and everything it starts is stopped together.
    const h = spawnCapped(sh.cmd, sh.args, { cwd: root, memoryMax: '2G', label: 'cmd' });
    const child = h.child;
    let buf = '';
    const add = (d) => {
      buf += d.toString();
      if (buf.length > 20000) buf = buf.slice(-20000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      h.stop();
    }, 120000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (killed) signal = 'timeout';
      const tail = buf.length > 8000 ? '…' + buf.slice(-8000) : buf;
      resolve(`exit ${signal ? 'killed (2 min limit)' : code}\n${tail}`);
    });
  });
}

async function callTool(root, name, args, emit) {
  switch (name) {
    case 'list_files':
      return listFiles(root, args.path);
    case 'read_file': {
      const lines = fs.readFileSync(inside(root, args.path), 'utf8').split('\n');
      const from = Math.max(0, (args.offset || 1) - 1);
      const n = Math.min(args.limit || 400, 2000);
      const chunk = lines.slice(from, from + n).map((l, i) => `${from + i + 1}\t${l}`).join('\n');
      return chunk + (from + n < lines.length ? `\n… (${lines.length - from - n} more lines; use offset)` : '');
    }
    case 'write_file': {
      const p = inside(root, args.path);
      const existed = fs.existsSync(p);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, String(args.content ?? ''));
      emit({ kind: 'file', files: [{ path: p, change: existed ? 'write' : 'add' }] });
      return `wrote ${args.path}`;
    }
    case 'edit_file': {
      const p = inside(root, args.path);
      const text = fs.readFileSync(p, 'utf8');
      const count = text.split(args.old_text).length - 1;
      if (count !== 1) return `edit failed: old_text found ${count} times (must be exactly once)`;
      fs.writeFileSync(p, text.replace(args.old_text, () => args.new_text));
      emit({ kind: 'file', files: [{ path: p, change: 'edit' }] });
      return `edited ${args.path}`;
    }
    case 'run_command':
      return runCommand(root, args.command);
    default:
      return `unknown tool ${name}`;
  }
}

// ------------------------------------------------------------------ model calls
async function post(url, body, headers, timeoutMs = 600000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Reasoning models sometimes leave their thinking in the answer: whole <think>…</think> blocks, or
// only the closing tag when the opening one was part of the prompt template.
const stripThink = (s) => {
  let t = (s || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const end = t.lastIndexOf('</think>');
  if (end !== -1) t = t.slice(end + '</think>'.length);
  return t.trim();
};

async function chatOllama(p, cfg, messages, tools) {
  const body = {
    model: cfg.model,
    messages: messages.map((m) => (m.role === 'tool' ? { role: 'tool', content: m.content, tool_name: m.name } : { role: m.role, content: m.content || '', ...(m.tool_calls ? { tool_calls: m.tool_calls.map((t) => ({ function: { name: t.name, arguments: t.args } })) } : {}) })),
    stream: false,
    options: { num_ctx: cfg.numCtx },
  };
  if (tools.length) body.tools = tools;
  // Thinking ON for reasoning models: Ollama then returns the reasoning in its own field and a
  // clean answer. (With thinking "off", qwen3 still reasons, just inside the answer text.)
  const think = cfg.think ?? (/^(qwen3|deepseek-r1|qwq|magistral)/i.test(cfg.model) ? true : undefined);
  if (think !== undefined) body.think = think;
  const r = await post(`${p.baseUrl}/api/chat`, body, {});
  return {
    text: stripThink(r.message?.content),
    calls: (r.message?.tool_calls || []).map((t, i) => ({ id: `call_${Date.now()}_${i}`, name: t.function?.name, args: t.function?.arguments || {} })),
    promptTokens: r.prompt_eval_count || 0,
    outputTokens: r.eval_count || 0,
  };
}

async function chatOpenAI(p, cfg, messages, tools) {
  const key = getKey(cfg.provider);
  if (!key) throw new Error(`no API key for ${p.label}; run: rebgent key set ${cfg.provider}`);
  const body = {
    model: cfg.model,
    messages: messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id, content: m.content };
      if (m.tool_calls) return { role: 'assistant', content: m.content || null, tool_calls: m.tool_calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) };
      return { role: m.role, content: m.content };
    }),
  };
  if (tools.length) body.tools = tools;
  const r = await post(`${p.baseUrl}/chat/completions`, body, { authorization: `Bearer ${key}`, 'x-title': 'Rebgent' });
  const msg = r.choices?.[0]?.message || {};
  return {
    text: stripThink(msg.content),
    calls: (msg.tool_calls || []).map((t) => {
      let args = {};
      try {
        args = JSON.parse(t.function?.arguments || '{}');
      } catch {
        args = { _raw: t.function?.arguments };
      }
      return { id: t.id, name: t.function?.name, args };
    }),
    promptTokens: r.usage?.prompt_tokens || 0,
    outputTokens: r.usage?.completion_tokens || 0,
  };
}

// ------------------------------------------------------------------ context window
const estimateTokens = (messages) => Math.ceil(JSON.stringify(messages).length / 3.5);

/** Keep the conversation inside the window: blank out the oldest tool outputs first. */
function compact(messages, window) {
  if (!window) return 0;
  let trimmed = 0;
  for (let i = 0; i < messages.length && estimateTokens(messages) > window * 0.6; i++) {
    const m = messages[i];
    if (m.role === 'tool' && m.content.length > 200) {
      m.content = '[older tool output removed to stay inside the context window]';
      trimmed++;
    }
  }
  return trimmed;
}

// ------------------------------------------------------------------ main loop
const SYSTEM = (cfg, toolNames) =>
  [
    `You are ${cfg.label || 'an AI agent'}, running inside Rebgent on the user's machine.`,
    toolNames.length
      ? `You work in the project at the current directory using these tools: ${toolNames.join(', ')}. Paths are relative to the project root. Look before you change things; keep changes small and focused.`
      : 'You have no tools in this conversation: answer from your own knowledge and reasoning.',
    toolNames.includes('write_file') ? 'When the task is done, stop calling tools and reply with a short summary of what you changed.' : '',
  ]
    .filter(Boolean)
    .join('\n');

async function main() {
  const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (path.basename(process.argv[2]).startsWith('.rebgent-')) fs.rmSync(process.argv[2], { force: true });
  const p = PROVIDERS[cfg.provider];
  if (!p) throw new Error(`unknown provider ${cfg.provider}`);
  cfg.model = cfg.model || p.defaultModel;
  cfg.numCtx = cfg.numCtx || p.numCtx;
  const window = p.transport === 'ollama' ? cfg.numCtx : cfg.contextWindow || p.contextWindow || null;
  const root = path.resolve(cfg.cwd || '.');
  const toolNames = TOOLSETS[cfg.tools || 'full'] || [];
  const tools = toolNames.map((n) => ({ type: 'function', function: { name: n, ...TOOL_SPECS[n] } }));
  const chat = p.transport === 'ollama' ? chatOllama : chatOpenAI;

  const messages = [
    { role: 'system', content: SYSTEM(cfg, toolNames) },
    { role: 'user', content: cfg.prompt },
  ];
  out({ kind: 'start', model: `${cfg.model}${p.transport === 'ollama' ? ' (local)' : ''}` });

  let inTok = 0;
  let outTok = 0;
  const maxSteps = cfg.maxSteps || 40;
  for (let step = 0; step < maxSteps; step++) {
    const trimmed = compact(messages, window);
    if (trimmed) out({ kind: 'log', text: `trimmed ${trimmed} old tool output(s) to stay inside the ${window}-token context window` });

    const r = await chat(p, cfg, messages, tools);
    inTok += r.promptTokens;
    outTok += r.outputTokens;
    const est = estimateTokens(messages);
    const used = r.promptTokens >= est * 0.5 ? r.promptTokens + r.outputTokens : est + r.outputTokens;
    out({ kind: 'context', used, window, exact: r.promptTokens >= est * 0.5 });

    if (!r.calls.length) {
      if (r.text) out({ kind: 'text', text: r.text });
      out({ kind: 'usage', input: inTok, output: outTok });
      out({ kind: 'done', ok: true, summary: r.text || '(no answer)' });
      return;
    }
    if (r.text) out({ kind: 'text', text: r.text });
    messages.push({ role: 'assistant', content: r.text, tool_calls: r.calls });
    for (const call of r.calls) {
      const detail = call.args.command || call.args.path || '';
      out({ kind: 'tool', tool: call.name, detail: String(detail).slice(0, 160) });
      let result;
      try {
        if (!toolNames.includes(call.name)) throw new Error(`tool ${call.name} is not available in this mode`);
        result = await callTool(root, call.name, call.args, out);
      } catch (err) {
        result = `error: ${err.message}`;
      }
      messages.push({ role: 'tool', id: call.id, name: call.name, content: String(result).slice(0, 12000) });
    }
  }
  out({ kind: 'usage', input: inTok, output: outTok });
  out({ kind: 'done', ok: false, summary: `stopped after ${maxSteps} steps without finishing` });
}

if (require.main === module) {
  process.on('SIGTERM', () => process.exit(143));
  main().catch((err) => {
    out({ kind: 'error', text: err.message });
    out({ kind: 'done', ok: false, summary: err.message });
    process.exit(1);
  });
}

module.exports = { inside, compact, estimateTokens, stripThink, TOOLSETS };
