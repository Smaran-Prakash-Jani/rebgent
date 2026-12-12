'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAgyModels, parseCodexCache, parseOpenAIModels, listModels } = require('../engine/models.cjs');

test('agy models: skips the "Fetching" line, keeps id and display name', () => {
  const out = 'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
  const m = parseAgyModels(out);
  assert.deepEqual(m.map((x) => x.id), ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']);
  assert.equal(m[0].label, 'Gemini 4 Hydrogen (High)');
  assert.equal(m[0].window, 1_048_576);
  assert.deepEqual(parseAgyModels('error: not signed in'), []);
});

test('codex cache: hidden models dropped, Codex order kept, context windows read', () => {
  const m = parseCodexCache({ models: [
    { slug: 'b', display_name: 'B', priority: 2, visibility: 'list', context_window: 272000 },
    { slug: 'hidden', priority: 0, visibility: 'hide' },
    { slug: 'a', display_name: 'A', priority: 1, visibility: 'list', context_window: 500000 },
  ] });
  assert.deepEqual(m, [{ id: 'a', label: 'A', window: 500000 }, { id: 'b', label: 'B', window: 272000 }]);
  assert.deepEqual(parseCodexCache(null), []);
});

test('OpenAI-style /models: ids sorted, OpenRouter context length kept', () => {
  const m = parseOpenAIModels({ data: [{ id: 'z-model' }, { id: 'a/model', name: 'A Model', context_length: 131072 }] });
  assert.deepEqual(m, [{ id: 'a/model', label: 'A Model', window: 131072 }, { id: 'z-model', label: 'z-model', window: null }]);
});

test('claude: the aliases Claude Code accepts, each with its context window', async () => {
  const r = await listModels('claude');
  assert.deepEqual(r.models.map((m) => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
  assert.ok(r.models.every((m) => m.window > 0));
});

test('API provider without a key: still offers its default model and says why', async () => {
  const r = await listModels('grok');
  if (r.source) return; // a real key is saved on this machine: nothing to check here
  assert.equal(r.models[0].id, r.current);
  assert.match(r.note, /key|list/i);
});
