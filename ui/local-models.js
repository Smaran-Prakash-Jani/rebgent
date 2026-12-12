'use strict';
// Local models (Agents view): start Ollama, what is on this computer, what can be downloaded.
// Keeps its own state so a download keeps its progress bar while the rest of the page redraws.

const LM = {
  el: null,
  status: null, // { installed, running, version, startedByRebgent }
  hw: null,
  installed: null, // [] or null when Ollama is off
  q: '',
  toolsOnly: true,
  lib: null, // { models } | { error }
  libLoading: false,
  sizes: {}, // model name -> [{ tag, size, fit }] | 'loading' | { error }
  pulls: {}, // "name:tag" -> { completed, total, status }
  tests: {}, // installed model -> 'running' | result | { error }
  confirmRemove: null,
  busy: false,
};

const FIT = { gpu: ['Fast', 'Fits in the graphics card'], ram: ['Slower', 'Needs the computer\'s RAM as well'], no: ['Too big', 'Needs more memory than this computer has'] };
const gb = (bytes) => `${(bytes / 2 ** 30).toFixed(bytes > 10 * 2 ** 30 ? 0 : 1)} GB`;
const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

function localModelsSection() {
  if (!LM.el) {
    LM.el = h('section', { class: 'lm' });
    R.ollama.onProgress((p) => {
      if (p.status === 'finished') delete LM.pulls[p.name];
      else LM.pulls[p.name] = p;
      paintLocal();
    });
    refreshLocal();
    R.ollama.hardware().then((hw) => ((LM.hw = hw), paintLocal()));
  }
  paintLocal();
  return LM.el;
}

async function refreshLocal() {
  LM.status = await R.ollama.status().catch(() => ({ installed: false, running: false }));
  LM.installed = LM.status.running ? await R.ollama.installed().catch(() => []) : null;
  if (!LM.lib && !LM.libLoading) searchLibrary();
  paintLocal();
}

async function searchLibrary() {
  LM.libLoading = true;
  paintLocal();
  try {
    LM.lib = await R.ollama.library({ q: LM.q, tools: LM.toolsOnly });
  } catch (err) {
    LM.lib = { error: errText(err) };
  }
  LM.libLoading = false;
  paintLocal();
}

/** After Ollama starts or the installed models change, every model picker and the status bar follow. */
async function localChanged() {
  delete MODEL_LISTS.local;
  localModels = await R.ollamaModels();
  renderBuildCompose();
  renderCouncilCompose();
  if (!$('#view-agents').classList.contains('hidden')) renderAgents();
  paintStatus();
}

async function startOllama() {
  LM.busy = true;
  paintLocal();
  try {
    await R.ollama.start();
    toast('Ollama is running');
  } catch (err) {
    toast(errText(err), 'bad');
  }
  LM.busy = false;
  await refreshLocal();
  localChanged();
}

async function stopOllama() {
  LM.busy = true;
  paintLocal();
  await R.ollama.stop().catch(() => {});
  LM.busy = false;
  await refreshLocal();
  localChanged();
}

async function pullModel(name) {
  if (!LM.status?.running) return toast('Start Ollama first.', 'bad');
  LM.pulls[name] = { status: 'starting' };
  paintLocal();
  const r = await R.ollama.pull(name);
  if (r.ok) {
    toast(`${name} downloaded`);
    await refreshLocal();
    localChanged();
  } else if (r.error !== 'cancelled') toast(`${name}: ${r.error}`, 'bad');
}

async function testModel(name) {
  LM.tests[name] = 'running';
  paintLocal();
  try {
    LM.tests[name] = await R.ollama.test(name);
  } catch (err) {
    LM.tests[name] = { error: errText(err) };
  }
  paintLocal();
  refreshLocal();
}

async function removeModel(name) {
  if (LM.confirmRemove !== name) {
    LM.confirmRemove = name;
    paintLocal();
    setTimeout(() => LM.confirmRemove === name && ((LM.confirmRemove = null), paintLocal()), 4000);
    return;
  }
  LM.confirmRemove = null;
  try {
    await R.ollama.remove(name);
    if (chosenModel('local') === name) setModel('local', '');
    toast(`${name} removed`);
  } catch (err) {
    toast(errText(err), 'bad');
  }
  await refreshLocal();
  localChanged();
}

async function showSizes(name) {
  LM.sizes[name] = 'loading';
  paintLocal();
  try {
    LM.sizes[name] = await R.ollama.tags(name);
  } catch (err) {
    LM.sizes[name] = { error: errText(err) };
  }
  paintLocal();
}

function fitBadge(fit) {
  if (!fit) return null;
  const [t, why] = FIT[fit];
  return h('span', { class: `fit fit-${fit}`, title: why }, t);
}

function sizeChip(model, s) {
  const full = `${model}:${s.tag}`;
  const have = (LM.installed || []).some((m) => m.name === full || (s.tag === 'latest' && m.name === model));
  const p = LM.pulls[full];
  return h(
    'button',
    { class: `size-chip fit-${s.fit || 'none'}${have ? ' have' : ''}`, disabled: have || !!p, title: have ? 'Already on this computer' : `${s.size ? `${s.size}, ` : ''}${s.fit ? FIT[s.fit][1] : 'Size unknown'}. Click to download.`, onclick: () => pullModel(full) },
    s.tag,
    s.size ? h('span', { class: 'sc-size' }, s.size.replace(/\s*-\s*[\d.]+\s*GB/, '')) : null,
    have ? icon('check', 11) : null,
  );
}

function paintLocal() {
  if (!LM.el) return;
  const st = LM.status;
  const hw = LM.hw;
  const hwLine = hw ? [hw.gpu ? `${hw.gpu}${hw.vramGB ? `, ${hw.vramGB} GB graphics memory` : ''}` : 'No graphics card found (models run on the processor)', `${hw.ramGB} GB RAM`].join(' · ') : '';

  const statusRow = !st
    ? h('div', { class: 'lm-status' }, h('span', { class: 'st unknown' }, h('i'), 'Checking Ollama…'))
    : st.running
      ? h('div', { class: 'lm-status' }, h('span', { class: 'st ok' }, h('i'), `Ollama ${st.version || ''} is running`), st.startedByRebgent ? h('button', { class: 'btn ghost small', disabled: LM.busy, onclick: stopOllama }, icon('stop', 12), 'Stop Ollama') : h('span', { class: 'lm-dim' }, 'Started outside Rebgent'), h('button', { class: 'btn ghost small', onclick: refreshLocal }, icon('refresh', 12), 'Refresh'))
      : st.installed
        ? h('div', { class: 'lm-status' }, h('span', { class: 'st fail' }, h('i'), 'Ollama is not running'), h('button', { class: 'btn primary small', disabled: LM.busy, onclick: startOllama }, icon('play', 12), LM.busy ? 'Starting…' : 'Start Ollama'))
        : h('div', { class: 'lm-status' }, h('span', { class: 'st fail' }, h('i'), 'Ollama is not installed'), h('button', { class: 'btn primary small', onclick: () => R.openExternal('https://ollama.com/download') }, icon('open', 12), 'Get Ollama'), h('button', { class: 'btn ghost small', onclick: refreshLocal }, 'Check again'));

  const downloads = Object.entries(LM.pulls).map(([name, p]) => {
    const frac = p.total ? (p.completed || 0) / p.total : null;
    return h(
      'div',
      { class: 'lm-dl' },
      h('span', { class: 'lm-dl-n' }, name),
      h('div', { class: 'minibar' }, h('div', { class: 'mb' }, h('i', { style: { width: `${Math.round((frac || 0) * 100)}%` } }))),
      h('span', { class: 'lm-dim' }, frac != null ? `${gb(p.completed || 0)} of ${gb(p.total)}` : p.status || 'Starting…'),
      h('button', { class: 'btn ghost small', onclick: () => R.ollama.cancelPull(name) }, 'Cancel'),
    );
  });

  const inUse = chosenModel('local') || 'qwen3:4b';
  const installedRows = (LM.installed || []).map((m) => {
    const t = LM.tests[m.name];
    const testText = t === 'running' ? 'Testing…' : t?.error ? short(t.error, 60) : t ? `Works · ${t.seconds} s${t.tokensPerSecond ? ` · ${t.tokensPerSecond} tokens/s` : ''}` : '';
    return h(
      'tr',
      {},
      h('td', { class: 'lm-name' }, m.name, m.loaded ? h('span', { class: 'lm-loaded', title: 'Loaded in memory now' }, 'loaded') : null),
      h('td', { class: 'lm-dim' }, [m.params, m.quant].filter(Boolean).join(' · ')),
      h('td', { class: 'num' }, gb(m.bytes)),
      h('td', {}, fitBadge(m.fit)),
      h('td', { class: 'lm-actions' },
        m.name === inUse ? h('span', { class: 'lm-inuse' }, icon('check', 12), 'Used by Local') : h('button', { class: 'btn ghost small', onclick: () => (setModel('local', m.name), paintLocal(), toast(`Local now uses ${m.name}`)) }, 'Use'),
        h('button', { class: 'btn ghost small', disabled: t === 'running', onclick: () => testModel(m.name), title: 'One short answer on this computer: no account, no usage limits' }, 'Test'),
        h('button', { class: `btn small ${LM.confirmRemove === m.name ? 'danger' : 'ghost'}`, onclick: () => removeModel(m.name) }, LM.confirmRemove === m.name ? 'Click again to remove' : icon('trash', 12)),
      ),
      h('td', { class: `lm-test${t?.error ? ' bad' : ''}` }, testText),
    );
  });

  const search = h('input', { type: 'search', class: 'lm-search', placeholder: 'Search ollama.com, for example qwen3, gemma, coder', value: LM.q, 'aria-label': 'Search models on ollama.com' });
  search.addEventListener('keydown', (e) => e.key === 'Enter' && ((LM.q = search.value.trim()), searchLibrary()));
  const libModels = LM.lib?.models || [];
  const cards = libModels.map((m) => {
    const sizes = LM.sizes[m.name];
    const chips = Array.isArray(sizes) ? sizes : m.sizes.length ? m.sizes : null;
    return h(
      'div',
      { class: 'lm-card' },
      h('div', { class: 'lm-card-head' }, h('button', { class: 'lm-card-n linkish', onclick: () => R.openExternal(`https://ollama.com/library/${m.name}`) }, m.name), m.capabilities.map((c) => h('span', { class: 'cap' }, c)), m.downloads ? h('span', { class: 'lm-dim' }, `${count(m.downloads)} downloads`) : null),
      h('p', { class: 'lm-desc' }, m.description),
      h(
        'div',
        { class: 'lm-sizes' },
        chips ? chips.map((s) => sizeChip(m.name, s)) : sizeChip(m.name, { tag: 'latest' }),
        sizes === 'loading' ? h('span', { class: 'lm-dim' }, 'Loading sizes…') : sizes?.error ? h('span', { class: 'lm-dim' }, short(sizes.error, 50)) : !Array.isArray(sizes) ? h('button', { class: 'linkish small', onclick: () => showSizes(m.name) }, 'All sizes') : null,
      ),
    );
  });

  LM.el.replaceChildren(
    ...[
    h('h2', {}, 'Local models'),
    h('p', { class: 'note' }, 'Models that run on this computer through Ollama: no account, no usage limits, nothing leaves the computer. ', hwLine ? h('span', { class: 'lm-hw' }, hwLine) : null),
    statusRow,
    downloads.length ? h('div', { class: 'lm-dls' }, downloads) : null,
    h('h3', { class: 'lm-h3' }, `On this computer${LM.installed ? ` (${LM.installed.length})` : ''}`),
    LM.installed
      ? LM.installed.length
        ? h('table', { class: 'lm-table' }, h('tbody', {}, installedRows))
        : h('p', { class: 'note' }, 'No models yet. Download one below; a small one that fits the graphics card is the best start.')
      : h('p', { class: 'note' }, st?.running === false ? 'Start Ollama to see the models on this computer.' : 'Checking…'),
    h('h3', { class: 'lm-h3' }, 'Download from ollama.com'),
    h(
      'div',
      { class: 'lm-find' },
      search,
      h('label', { class: 'c-check lm-tools' }, h('span', { class: 'switch' }, h('input', { type: 'checkbox', checked: LM.toolsOnly, onchange: (e) => ((LM.toolsOnly = e.target.checked), searchLibrary()) }), h('span')), 'Only models that can use tools (needed to build)'),
      h('span', { class: 'lm-legend' }, fitBadge('gpu'), fitBadge('ram'), fitBadge('no')),
    ),
    LM.libLoading ? h('p', { class: 'note' }, 'Loading models from ollama.com…') : LM.lib?.error ? h('p', { class: 'note bad' }, `Could not reach ollama.com: ${LM.lib.error}`) : libModels.length ? h('div', { class: 'lm-cards' }, cards) : LM.lib ? h('p', { class: 'note' }, 'No models found.') : null,
    ].filter(Boolean),
  );
}
