'use strict';
// Connection check: is every agent installed, signed in and actually answering?
// Each check ends with a live "pong" from the agent (all agents asked at once), which also
// reports its model, context window and subscription-limit use.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS } = require('./agents.cjs');
const { PROVIDERS, getKey } = require('./providers.cjs');
const { runAgent } = require('./runner.cjs');
const { runSync, memoryCapMode } = require('./platform.cjs');
const { dataDir } = require('./workspace.cjs');

const sh = (cmd, args, timeout = 20000) => runSync(cmd, args, { timeout });
const firstLine = (s) => (s || '').split('\n').find((l) => l.trim()) || '';

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

/**
 * Money left on a pay-per-use account, where the provider reports it (DeepSeek, OpenRouter).
 * Reading it costs nothing. Others (Qwen, Grok) have no balance endpoint for API keys.
 */
async function providerBalance(id, key) {
  const auth = { authorization: `Bearer ${key}` };
  if (id === 'deepseek') {
    const j = await getJson('https://api.deepseek.com/user/balance', auth);
    const b = (j.balance_infos || [])[0];
    return b ? { text: `${b.currency === 'CNY' ? '¥' : '$'}${Number(b.total_balance).toFixed(2)} left`, available: j.is_available !== false } : null;
  }
  if (id === 'openrouter') {
    const j = (await getJson('https://openrouter.ai/api/v1/credits', auth)).data || {};
    if (j.total_credits == null) return null;
    return { text: `$${(j.total_credits - (j.total_usage || 0)).toFixed(2)} left`, available: j.total_credits - (j.total_usage || 0) > 0 };
  }
  return null;
}

/** Static checks: installed, signed in, key present. Returns { status, detail } per agent. */
async function preflight(id) {
  const a = AGENTS[id];
  switch (id) {
    case 'claude': {
      const v = sh('claude', ['--version']);
      return v.missing ? { status: 'off', detail: 'not installed' } : { status: 'ready', detail: firstLine(v.out), limits: a.limits() };
    }
    case 'codex': {
      const v = sh('codex', ['--version']);
      if (v.missing) return { status: 'off', detail: 'not installed' };
      const s = sh('codex', ['login', 'status']);
      return s.ok ? { status: 'ready', detail: `${firstLine(v.out)} · ${firstLine(s.out)}`, limits: a.limits() } : { status: 'fail', detail: 'not signed in: run `codex login`' };
    }
    case 'gemini': {
      const v = sh('agy', ['--version']);
      if (v.missing) return { status: 'off', detail: 'agy (Antigravity CLI) not installed' };
      const limits = a.limits();
      if (!limits.length) return { status: 'fail', detail: 'agy is not signed in: run `agy login`' };
      return { status: 'ready', detail: `agy ${firstLine(v.out)} · signed in`, limits };
    }
    case 'gemini-cli': {
      const v = sh('gemini', ['--version']);
      if (v.missing) return { status: 'off', detail: 'not installed (optional; Gemini already runs through agy)' };
      return { status: 'skip', detail: `gemini ${firstLine(v.out)} installed but optional; Gemini runs through agy` };
    }
    default: {
      const p = PROVIDERS[id];
      if (!p) return { status: 'off', detail: 'unknown' };
      if (p.transport === 'ollama') {
        try {
          const tags = await getJson(`${p.baseUrl}/api/tags`);
          const have = (tags.models || []).map((m) => m.name);
          if (!have.length) return { status: 'fail', detail: 'Ollama is running but has no models' };
          return { status: 'ready', detail: `Ollama · ${have.length} models (${have.filter((n) => /qwen3|gemma|phi/.test(n)).slice(0, 4).join(', ')}…)`, models: have };
        } catch {
          return { status: 'fail', detail: `Ollama is not running at ${p.baseUrl} (start: ollama serve)` };
        }
      }
      const key = getKey(id);
      if (!key) return { status: 'off', detail: `no API key (add one: rebgent key set ${id})` };
      try {
        const list = await getJson(`${p.baseUrl}/models`, { authorization: `Bearer ${key}` });
        const ids = (list.data || []).map((m) => m.id);
        const hasDefault = ids.includes(p.defaultModel);
        const balance = await providerBalance(id, key).catch(() => null);
        return { status: 'ready', detail: `key works · ${ids.length} models${hasDefault ? '' : ` · default "${p.defaultModel}" not offered, pick one with --model ${id}=…`}`, models: ids, balance };
      } catch (err) {
        return { status: 'fail', detail: `key rejected or API unreachable (${err.message})` };
      }
    }
  }
}

function ping(id, opts) {
  return new Promise((resolve) => {
    const res = { model: null, window: null, used: null, limits: {}, ms: 0, ok: false, answer: '' };
    const dir = path.join(dataDir(), 'doctor');
    fs.mkdirSync(dir, { recursive: true });
    const p = runAgent(AGENTS[id], { cwd: dir, prompt: 'Reply with exactly the word: pong', readOnly: true, runDir: dir, timeoutMs: 180000, model: opts.models?.[id] });
    p.on('event', (e) => {
      if (e.kind === 'start' && e.model) res.model = e.model;
      if (e.kind === 'context') {
        if (e.window) res.window = e.window;
        if (e.used != null) res.used = e.used;
      }
      if (e.kind === 'limit') res.limits[e.window] = e.used;
      if (e.kind === 'done') {
        res.ok = e.ok;
        res.answer = (e.summary || '').trim();
      }
    });
    p.on('exit', (x) => {
      res.ms = x.ms;
      resolve(res);
    });
  });
}

/**
 * @returns rows: { id, label, status: 'ok'|'fail'|'off'|'skip', detail, model, window, used, limits, ms }
 */
async function doctor({ agents = Object.keys(AGENTS), live = true, models = {}, onRow } = {}) {
  const rows = [];
  await Promise.all(
    agents.map(async (id) => {
      const pre = await preflight(id);
      const row = { id, label: AGENTS[id].label, ...pre };
      if (pre.status === 'ready' && live) {
        const r = await ping(id, { models });
        Object.assign(row, { model: r.model, window: r.window, used: r.used, ms: r.ms });
        for (const l of pre.limits || []) if (r.limits[l.window] == null) r.limits[l.window] = l.used;
        row.limits = r.limits;
        row.status = r.ok && /pong/i.test(r.answer) ? 'ok' : 'fail';
        if (row.status === 'fail') row.detail += ` · live test failed: ${r.answer.slice(0, 160) || 'no answer'}`;
      } else if (pre.status === 'ready') {
        row.status = 'ok';
        row.limits = Object.fromEntries((pre.limits || []).map((l) => [l.window, l.used]));
      }
      row.limitsInfo = Object.fromEntries((pre.limits || []).map((l) => [l.window, { used: l.used, resetsAt: l.resetsAt || null, asOf: l.asOf || null, reset: !!l.reset }]));
      rows.push(row);
      onRow?.(row);
    }),
  );
  const order = Object.keys(AGENTS);
  rows.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const names = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };
  return { rows, cap: memoryCapMode(), platform: `${names[process.platform] || process.platform} ${os.release()} (${process.arch})` };
}

module.exports = { doctor };
