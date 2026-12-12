'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLibrary, parseTags, needGB, fit } = require('../engine/ollama.cjs');

const card = (name, caps, sizes, downloads) => `<li><a href="/library/${name}" class="group">
  <h2 title="${name}"><span >${name}</span></h2>
  <div>${caps.map((c) => `<span  class="inline-flex items-center rounded-md bg-${c === 'cloud' ? 'cyan' : 'indigo'}-50 px-2">${c}</span>`).join('')}</div>
  <p class="mt-1 line-clamp-2 text-[15px]">It&#39;s a model.</p>
  <div>${downloads ? `<span class="x" title="${downloads} downloads"><span >1K</span></span>` : ''}
  ${sizes.map((s) => `<span class="inline-flex items-center rounded-md bg-[#ddf4ff] px-2 py-0.5">${s}</span>`).join(' ')}</div></a></li>`;

test('ollama.com search page: sizes, tools, downloads; cloud-only models marked', () => {
  const html = card('qwen3', ['tools', 'thinking'], ['4b', '8b'], '1,234') + card('big-cloud', ['tools', 'cloud'], [], null);
  const [q, c] = parseLibrary(html, { ramGB: 16, vramGB: 6 });
  assert.equal(q.name, 'qwen3');
  assert.equal(q.description, "It's a model.");
  assert.equal(q.tools, true);
  assert.equal(q.downloads, 1234);
  assert.deepEqual(q.sizes.map((s) => [s.tag, s.fit]), [['4b', 'gpu'], ['8b', 'ram']]);
  assert.equal(c.cloudOnly, true);
});

test('tags page: real sizes per download, cloud tags skipped, duplicates dropped', () => {
  const row = (tag, size) => `<a href="/library/qwen3:${tag}" class="md:hidden flex"><span>qwen3:${tag}</span></span> </div></div></div><div><span><span class="font-mono"> abc</span> • ${size} • 40K context window • Text • 1 week ago</span></a>`;
  const t = parseTags(row('4b', '2.5GB') + row('4b', '2.5GB') + row('480b-cloud', '-') + row('0.6b', '523MB'), 'qwen3', { ramGB: 16, vramGB: 6 });
  assert.deepEqual(t.map((x) => [x.tag, x.fit]), [['4b', 'gpu'], ['0.6b', 'gpu']]);
  assert.equal(t[0].context, '40K');
});

test('memory estimate and fit', () => {
  assert.equal(needGB({ tag: '8b' }), 5.8);
  assert.equal(needGB({ tag: 'e4b' }), 3.3);
  assert.equal(needGB({ tag: '8x7b' }), 35.5);
  assert.equal(needGB({ tag: 'latest' }), null);
  assert.equal(fit(5, { vramGB: 6, ramGB: 16 }), 'gpu');
  assert.equal(fit(10, { vramGB: 6, ramGB: 16 }), 'ram');
  assert.equal(fit(40, { vramGB: 6, ramGB: 16 }), 'no');
});
