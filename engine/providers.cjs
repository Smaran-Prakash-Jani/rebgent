'use strict';
// Model providers for the built-in Rebgent agent (engine/miniagent.cjs): your local Ollama
// models and any OpenAI-compatible API (DeepSeek, Qwen, Grok, OpenRouter, ...).
//
// API keys live in keys.env in Rebgent's settings folder (Linux ~/.config/rebgent, macOS
// ~/Library/Application Support/Rebgent, Windows %APPDATA%\Rebgent), readable only by
// you. They are typed in with a hidden prompt (`rebgent key set deepseek`) and never printed.

const fs = require('fs');
const path = require('path');
const { appDirs, IS_WIN } = require('./platform.cjs');

// contextWindow: the provider's published figure, used when the API does not report one.
// defaultModel: change per run with --model <agent>=<model>; `rebgent doctor` lists
// what the key can actually use.
const PROVIDERS = {
  local: {
    label: 'Local',
    transport: 'ollama',
    baseUrl: process.env.OLLAMA_HOST ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, '')}` : 'http://127.0.0.1:11434',
    defaultModel: 'qwen3:4b',
    numCtx: 16384, // what fits a 6 GB GPU next to the model; raise with --ctx local=32768
  },
  deepseek: {
    label: 'DeepSeek',
    transport: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    keyName: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-v4-flash',
    contextWindow: 1_000_000,
    signup: 'https://platform.deepseek.com/api_keys',
  },
  qwen: {
    label: 'Qwen',
    transport: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyName: 'DASHSCOPE_API_KEY',
    defaultModel: 'qwen-plus',
    contextWindow: 131_072,
    signup: 'https://modelstudio.console.alibabacloud.com/',
  },
  grok: {
    label: 'Grok',
    transport: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    keyName: 'XAI_API_KEY',
    defaultModel: 'grok-4',
    contextWindow: 256_000,
    signup: 'https://console.x.ai/',
  },
  openrouter: {
    label: 'OpenRouter',
    transport: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyName: 'OPENROUTER_API_KEY',
    defaultModel: 'deepseek/deepseek-v4-flash',
    contextWindow: null, // OpenRouter reports it per model
    signup: 'https://openrouter.ai/keys',
  },
};

function configDir() {
  return appDirs().config;
}
function keysFile() {
  return path.join(configDir(), 'keys.env');
}

function readKeys() {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(keysFile(), 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

function getKey(providerId) {
  const p = PROVIDERS[providerId];
  if (!p?.keyName) return null;
  return process.env[p.keyName] || readKeys()[p.keyName] || null;
}

function saveKey(providerId, value) {
  const p = PROVIDERS[providerId];
  if (!p?.keyName) throw new Error(`${providerId} does not use a key`);
  const keys = readKeys();
  if (value) keys[p.keyName] = value;
  else delete keys[p.keyName];
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const body = Object.entries(keys).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  fs.writeFileSync(keysFile(), body, { mode: 0o600 });
  // On Windows the file sits in your own %APPDATA% profile folder, which only you can read.
  if (!IS_WIN) fs.chmodSync(keysFile(), 0o600);
}

function maskKey(k) {
  return k ? `${k.slice(0, 3)}…${k.slice(-4)} (${k.length} chars)` : 'not set';
}

module.exports = { PROVIDERS, getKey, saveKey, readKeys, maskKey, keysFile, configDir };
