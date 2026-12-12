'use strict';
// Which models each agent can use, so the user can pick one per agent.
//
// Every agent gets its list from the place that knows best:
//   claude    the model names Claude Code accepts (its aliases always mean the latest model)
//   codex     the model list Codex itself keeps (~/.codex/models_cache.json)
//   gemini    `agy models`
//   local     the models installed in Ollama
//   API ones  the provider's own /models endpoint, with your saved key
// A blank choice means "the agent's own default" (whatever its CLI or account is set to).
// Any other model name can still be typed in, so a new model never waits for a Rebgent update.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PROVIDERS, getKey } = require('./providers.cjs');
const { which, commandFor } = require('./platform.cjs');
const { knownWindow, codexHome, codexModel, agyModel } = require('./agents.cjs');

const TTL = 10 * 60 * 1000;
const cache = new Map(); // agent id -> { at, value }

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

// Claude Code's aliases follow the newest model of each family, so this list does not go stale.
const CLAUDE = [
  { id: 'fable', label: 'Fable', note: 'most capable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku', note: 'fastest' },
];
const CLAUDE_WINDOW = { fable: 200_000, opus: 1_000_000, sonnet: 1_000_000, haiku: 200_000 };

/** Run a short command without blocking (the desktop app's main process must stay responsive). */
function run(bin, args, timeout = 20000) {
  return new Promise((resolve) => {
    if (!which(bin)) return resolve({ ok: false, out: '' });
    const c = commandFor(bin, args);
    let out = '';
    let child;
    try {
      child = spawn(c.cmd, c.args, { ...c.options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return resolve({ ok: false, out: '' });
    }
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', () => (clearTimeout(timer), resolve({ ok: false, out })));
    child.on('close', (code) => (clearTimeout(timer), resolve({ ok: code === 0, out })));
  });
}

/** `agy models` prints "id<TAB>Display name" lines after a "Fetching..." line. */
function parseAgyModels(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.split('\t'))
    .filter((p) => p.length >= 2 && /^[\w.:-]+$/.test(p[0].trim()))
    .map(([id, label]) => ({ id: id.trim(), label: label.trim(), window: knownWindow(label) || knownWindow(id) }));
}

/** Codex's own list: the models it shows in its picker, in its order. */
function parseCodexCache(json) {
  return (json?.models || [])
    .filter((m) => m.slug && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => ({ id: m.slug, label: m.display_name || m.slug, window: m.context_window || null }));
}

/** OpenAI-style /models answer: { data: [{ id, context_length? }] }. */
function parseOpenAIModels(json) {
  return (json?.data || json?.models || [])
    .map((m) => ({ id: m.id || m.name, label: m.name && m.name !== m.id ? m.name : m.id || m.name, window: m.context_length || m.context_window || null }))
    .filter((m) => m.id)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function claudeDefault() {
  const s = readJson(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'));
  return s?.model || null;
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function load(id) {
  if (id === 'claude') {
    return { current: claudeDefault(), models: CLAUDE.map((m) => ({ ...m, window: CLAUDE_WINDOW[m.id] })), source: 'Claude Code' };
  }
  if (id === 'codex') {
    const models = parseCodexCache(readJson(path.join(codexHome(), 'models_cache.json')));
    return { current: codexModel(), models, source: models.length ? 'Codex' : null };
  }
  if (id === 'gemini') {
    const r = await run('agy', ['models']);
    const models = parseAgyModels(r.out);
    return { current: agyModel(), models, source: models.length ? 'agy models' : null };
  }
  const p = PROVIDERS[id];
  if (p?.transport === 'ollama') {
    try {
      const j = await fetchJson(`${p.baseUrl}/api/tags`);
      return { current: p.defaultModel, models: (j.models || []).map((m) => ({ id: m.name, label: m.name, size: m.size })), source: 'Ollama' };
    } catch {
      return { current: p.defaultModel, models: [], source: null, note: 'Ollama is not running' };
    }
  }
  if (p) {
    const key = getKey(id);
    const fallback = { current: p.defaultModel, models: [{ id: p.defaultModel, label: p.defaultModel, window: p.contextWindow || null }], source: null };
    if (!key) return { ...fallback, note: 'Add a key to see all models' };
    try {
      const models = parseOpenAIModels(await fetchJson(`${p.baseUrl}/models`, { Authorization: `Bearer ${key}` }));
      return models.length ? { current: p.defaultModel, models, source: p.label } : fallback;
    } catch (err) {
      return { ...fallback, note: `Could not list models (${err.message})` };
    }
  }
  return { current: null, models: [], source: null }; // e.g. the optional Gemini CLI: type a name
}

/**
 * The models one agent can use.
 * @returns {Promise<{ id, current: string|null, models: {id,label,window?,note?}[], source: string|null, note?: string }>}
 */
async function listModels(id, { refresh = false } = {}) {
  const hit = cache.get(id);
  if (!refresh && hit && Date.now() - hit.at < TTL) return hit.value;
  const value = { id, ...(await load(id)) };
  if (value.source) cache.set(id, { at: Date.now(), value });
  return value;
}

module.exports = { listModels, parseAgyModels, parseCodexCache, parseOpenAIModels, CLAUDE };
