'use strict';
// Local models: start Ollama, see what is installed, find models online, download, test, remove.
//
// Everything talks to Ollama's own HTTP API (http://127.0.0.1:11434 or $OLLAMA_HOST), so it works
// the same on Linux, macOS and Windows. The online list is read from ollama.com's search page.

const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { PROVIDERS } = require('./providers.cjs');
const { which, commandFor, canUseScope, IS_MAC, IS_LINUX } = require('./platform.cjs');

const base = () => PROVIDERS.local.baseUrl;
const UNIT = 'rebgent-ollama';
let startedChild = null; // when Rebgent started `ollama serve` itself without systemd

async function api(path, { method = 'GET', body, timeout = 5000 } = {}) {
  const res = await fetch(`${base()}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim());
  return res.json();
}

// ------------------------------------------------------------------ this computer
/** RAM and GPU memory, to say which models will fit. */
function hardware() {
  const hw = { ramGB: Math.round(os.totalmem() / 2 ** 30), gpu: null, vramGB: null };
  if (which('nvidia-smi')) {
    const r = spawnSync(which('nvidia-smi'), ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const [name, mib] = String(r.stdout || '').split('\n')[0].split(',').map((s) => s && s.trim());
    if (name && Number(mib)) Object.assign(hw, { gpu: name, vramGB: Math.round((Number(mib) / 1024) * 10) / 10 });
  }
  if (IS_MAC && os.arch() === 'arm64') Object.assign(hw, { gpu: 'Apple GPU (shares RAM)', vramGB: Math.round(hw.ramGB * 0.7) });
  return hw;
}

/** Rough memory a model needs, in GB, from its file size or its parameter count ("8b", "e4b", "8x7b"). */
function needGB({ bytes, tag }) {
  if (bytes) return Math.round((bytes / 2 ** 30 + 0.8) * 10) / 10; // weights + context + runtime
  const m = /^(?:e)?(\d+)x(\d+(?:\.\d+)?)b$/i.exec(tag || '') || /^(?:e)?(\d+(?:\.\d+)?)()b$/i.exec(tag || '');
  if (!m) return null;
  const billions = m[2] ? Number(m[1]) * Number(m[2]) : Number(m[1]);
  return Math.round((billions * 0.62 + 0.8) * 10) / 10; // ~4.5 bits per weight (Ollama's default q4)
}

/** "gpu" (fast), "ram" (works, slower) or "no" (too big for this computer). */
function fit(gb, hw) {
  if (gb == null) return null;
  if (hw.vramGB && gb <= hw.vramGB * 0.95) return 'gpu';
  if (gb <= hw.ramGB * 0.8) return 'ram';
  return 'no';
}

/** Is Ollama installed, running, and who started it. */
async function status() {
  const installed = !!which('ollama');
  try {
    const v = await api('/api/version', { timeout: 2500 });
    return { installed, running: true, version: v.version, startedByRebgent: !!startedChild || unitActive(), url: base() };
  } catch {
    return { installed, running: false, url: base() };
  }
}

function unitActive() {
  if (!IS_LINUX) return false;
  return spawnSync('systemctl', ['--user', 'is-active', '--quiet', UNIT], { timeout: 3000 }).status === 0;
}

/**
 * Start Ollama and wait until it answers. Linux with systemd: its own memory-capped user service,
 * so a big model can never take the desktop down. macOS with the Ollama app: open the app.
 * Otherwise: `ollama serve` in the background.
 */
async function start({ memory = '9G' } = {}) {
  const st = await status();
  if (st.running) return st;
  if (!st.installed && !(IS_MAC && macApp())) throw new Error('Ollama is not installed. Get it from https://ollama.com/download');
  if (IS_MAC && macApp()) {
    spawn('open', ['-a', 'Ollama'], { detached: true, stdio: 'ignore' }).unref();
  } else if (IS_LINUX && canUseScope()) {
    spawnSync('systemctl', ['--user', 'reset-failed', UNIT], { timeout: 3000 });
    const env = ['OLLAMA_CONTEXT_LENGTH=16384', ...(process.env.OLLAMA_MODELS ? [`OLLAMA_MODELS=${process.env.OLLAMA_MODELS}`] : []), ...(process.env.OLLAMA_HOST ? [`OLLAMA_HOST=${process.env.OLLAMA_HOST}`] : [])];
    const r = spawnSync('systemd-run', ['--user', '--collect', '--quiet', `--unit=${UNIT}`, '-p', `MemoryMax=${memory}`, ...env.flatMap((e) => ['-E', e]), which('ollama'), 'serve'], { encoding: 'utf8', timeout: 10000 });
    if (r.status !== 0) throw new Error(`Could not start Ollama: ${(r.stderr || '').trim()}`);
  } else {
    const c = commandFor('ollama', ['serve']);
    startedChild = spawn(c.cmd, c.args, { ...c.options, detached: true, stdio: 'ignore', windowsHide: true, env: { OLLAMA_CONTEXT_LENGTH: '16384', ...process.env } });
    startedChild.on('exit', () => (startedChild = null));
    startedChild.unref();
  }
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const s = await status();
    if (s.running) return s;
  }
  throw new Error('Ollama did not answer within 20 seconds.');
}

function macApp() {
  return ['/Applications/Ollama.app', `${os.homedir()}/Applications/Ollama.app`].some((p) => require('fs').existsSync(p));
}

/** Stop Ollama, but only if Rebgent started it. */
async function stop() {
  if (unitActive()) spawnSync('systemctl', ['--user', 'stop', UNIT], { timeout: 10000 });
  if (startedChild) {
    try {
      process.kill(-startedChild.pid);
    } catch {
      startedChild.kill();
    }
    startedChild = null;
  }
  return status();
}

/** Models on this computer, with how well each fits. */
async function installed() {
  const hw = hardware();
  const [tags, ps] = await Promise.all([api('/api/tags'), api('/api/ps').catch(() => ({ models: [] }))]);
  const loaded = new Set((ps.models || []).map((m) => m.name));
  return (tags.models || [])
    .map((m) => {
      const gb = needGB({ bytes: m.size });
      return { name: m.name, bytes: m.size, params: m.details?.parameter_size || null, quant: m.details?.quantization_level || null, family: m.details?.family || null, modified: m.modified_at, loaded: loaded.has(m.name), needGB: gb, fit: fit(gb, hw) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------ online
const unescape = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));

/** Parse ollama.com/search results. Cloud-only models (they run on Ollama's servers) are marked. */
function parseLibrary(html, hw = { ramGB: 16, vramGB: null }) {
  const out = [];
  for (const [, name, body] of String(html).matchAll(/<a href="\/library\/([^"]+)"([\s\S]*?)<\/a>/g)) {
    const caps = [...body.matchAll(/rounded-md bg-(?:indigo|cyan)-50[^>]*>([^<]+)<\/span>/g)].map((m) => m[1].trim());
    const sizes = [...body.matchAll(/rounded-md bg-\[#ddf4ff\][^>]*>([^<]+)<\/span>/g)].map((m) => m[1].trim());
    const desc = /line-clamp-2[^>]*>([^<]*)<\/p>/.exec(body);
    const pulls = /title="([\d,]+) downloads"/.exec(body);
    const updated = /title="Updated ([^"]+)"/.exec(body);
    out.push({
      name,
      description: desc ? unescape(desc[1]).trim() : '',
      tools: caps.includes('tools'),
      capabilities: caps.filter((c) => c !== 'cloud'),
      cloudOnly: caps.includes('cloud') && !sizes.length,
      sizes: sizes.map((tag) => {
        const gb = needGB({ tag });
        return { tag, needGB: gb, fit: fit(gb, hw) };
      }),
      downloads: pulls ? Number(pulls[1].replace(/,/g, '')) : null,
      updated: updated ? updated[1] : null,
    });
  }
  return out;
}

/** Models you can download, most popular first. tools: only ones that can act as an agent. */
async function library({ q = '', tools = true, page = 1 } = {}) {
  const url = new URL('https://ollama.com/search');
  if (q) url.searchParams.set('q', q);
  if (tools) url.searchParams.set('c', 'tools');
  url.searchParams.set('o', 'popular');
  if (page > 1) url.searchParams.set('p', String(page));
  const res = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'Rebgent' } });
  if (!res.ok) throw new Error(`ollama.com answered ${res.status}`);
  const models = parseLibrary(await res.text(), hardware()).filter((m) => !m.cloudOnly);
  return { models, hardware: hardware() };
}

/** Parse ollama.com/library/<name>/tags: every download with its real size and context window. */
function parseTags(html, name, hw = { ramGB: 16, vramGB: null }) {
  const seen = new Set();
  const out = [];
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`href="/library/(${esc}:[^"]+)" class="md:hidden[\\s\\S]*?</span>\\s*•\\s*([^•]+?)\\s*•\\s*([^•]+?) context window`, 'g');
  for (const [, full, size, ctx] of String(html).matchAll(re)) {
    const tag = full.slice(name.length + 1);
    if (seen.has(tag) || /cloud/i.test(tag)) continue;
    seen.add(tag);
    const m = /([\d.]+)\s*(GB|MB)/i.exec(size);
    const gb = m ? Number(m[1]) / (m[2].toUpperCase() === 'MB' ? 1024 : 1) : null;
    const need = gb != null ? Math.round((gb + 0.8) * 10) / 10 : needGB({ tag });
    out.push({ tag, size: size.trim(), context: ctx.trim(), needGB: need, fit: fit(need, hw) });
  }
  return out;
}

/** Every size of one online model. */
async function tags(name) {
  const res = await fetch(`https://ollama.com/library/${encodeURIComponent(name)}/tags`, { signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'Rebgent' } });
  if (!res.ok) throw new Error(`ollama.com answered ${res.status}`);
  return parseTags(await res.text(), name, hardware());
}

/** Download a model ("qwen3:8b"), reporting progress. Returns when it is done. */
async function pull(name, onProgress = () => {}, signal) {
  const res = await fetch(`${base()}/api/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: name, stream: true }), signal });
  if (!res.ok) throw new Error(`Ollama: ${res.status} ${await res.text().catch(() => '')}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.error) throw new Error(e.error);
      const now = Date.now();
      if (e.total || e.status === 'success' || now - last > 400) {
        last = now;
        onProgress({ status: e.status, total: e.total || null, completed: e.completed || null });
      }
    }
  }
  return { ok: true, name };
}

async function remove(name) {
  await api('/api/delete', { method: 'DELETE', body: { model: name } });
  return { ok: true };
}

/**
 * Check a model really works on this computer: one short answer, timed. Runs locally (no account,
 * no tokens). Reports load time and generation speed.
 */
async function test(name) {
  const t0 = Date.now();
  const r = await api('/api/chat', { method: 'POST', timeout: 180000, body: { model: name, stream: false, think: false, messages: [{ role: 'user', content: 'Reply with the single word: ready' }], options: { num_predict: 16 } } });
  const ns = (v) => (v || 0) / 1e9;
  return {
    ok: !!r.message,
    reply: String(r.message?.content || '').trim().slice(0, 80),
    seconds: Math.round((Date.now() - t0) / 100) / 10,
    loadSeconds: Math.round(ns(r.load_duration) * 10) / 10,
    tokensPerSecond: r.eval_count && r.eval_duration ? Math.round(r.eval_count / ns(r.eval_duration)) : null,
  };
}

module.exports = { status, start, stop, installed, library, parseLibrary, tags, parseTags, pull, remove, test, hardware, needGB, fit };
