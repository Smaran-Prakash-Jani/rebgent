'use strict';
/* Rebgent window. Talks to the engine only through window.rebgent (desktop/preload.cjs). */

const R = window.rebgent;
let AGENT_INFO = {}; // id -> { label, bin, provider, installed }
const KNOWN = {}; // id -> latest connection-check row { status, model, window, limits, detail, ms }
const CORE = ['claude', 'codex', 'gemini', 'local'];
const API_IDS = ['deepseek', 'qwen', 'grok', 'openrouter'];
let INFO = {};
let project = store.get('project', null);
let localModels = null;
let active = null; // { kind, session, panel } while something runs (one at a time)
let historyList = [];
const panels = {};

function AGENT_LABEL(id) {
  return AGENT_INFO[id]?.label || (id === 'rebgent' ? 'Rebgent' : id);
}
const usable = (id) => AGENT_INFO[id] && AGENT_INFO[id].installed !== false && (!AGENT_INFO[id].provider?.needsKey || AGENT_INFO[id].provider.hasKey);
const candidates = () => [...CORE, ...API_IDS.filter((id) => AGENT_INFO[id]?.provider?.hasKey)].filter((id) => AGENT_INFO[id]);
const errText = (err) => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ================================================================ start
async function init() {
  const list = await R.agents();
  AGENT_INFO = Object.fromEntries(list.map((a) => [a.id, a]));
  INFO = await R.info();
  for (const s of $$('.rail .ri')) s.replaceWith(icon(s.dataset.icon, 18));
  bindChrome();
  paintProject();
  panels.work = new SessionPanel('work', $('#view-build'));
  panels.council = new SessionPanel('council', $('#view-council'));
  renderBuildCompose();
  renderCouncilCompose();
  R.onEvent(onEvent);
  R.onFinished(onFinished);
  // Older versions only stored the local model.
  if (store.get('localModel', null) && !store.get('models', {}).local) setModel('local', store.get('localModel'));
  R.onDoctorRow(onDoctorRow);
  showView(store.get('view', 'build'));
  refreshRecent();
  paintStatus();
  R.ollamaModels().then((m) => {
    localModels = m;
    paintStatus();
    renderBuildCompose();
  });
  R.lastKnown().then((k) => {
    for (const [id, v] of Object.entries(k || {})) KNOWN[id] = { ...v, ...(KNOWN[id] || {}), model: KNOWN[id]?.model || v.model, window: KNOWN[id]?.window || v.window };
    renderBuildCompose();
  });
  R.vault.index().then((v) => ((INFO.vaultCount = v.notes.length), paintStatus())).catch(() => {});
  R.doctor(false).then(() => (paintStatus(), renderBuildCompose()));
  // Limits change as you use the agents anywhere (not only in Rebgent): re-read them every 10 minutes.
  // This reads saved figures and `agy usage`; it spends no tokens.
  setInterval(() => !active && !checking && R.doctor(false).then(() => (paintStatus(), renderBuildCompose())), 10 * 60 * 1000);
  setInterval(paintLivePill, 1000);
}

function bindChrome() {
  $$('[data-win]').forEach((b) => b.addEventListener('click', () => R.window(b.dataset.win)));
  $$('.rail [data-view]').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#project-picker').addEventListener('click', chooseProject);
  $('#live-pill').addEventListener('click', () => active && showView(active.kind === 'work' ? 'build' : 'council'));
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && /^[1-5]$/.test(e.key)) {
      e.preventDefault();
      showView(['build', 'council', 'memory', 'agents', 'guide'][Number(e.key) - 1]);
    }
  });
}

function showView(v) {
  store.set('view', v);
  $$('.rail [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  $$('.views > .view').forEach((s) => s.classList.toggle('hidden', s.dataset.view !== v));
  if (v === 'memory') {
    if (!Notes.mounted()) Notes.mount($('#view-memory'));
    Notes.refresh(true);
  }
  if (v === 'agents') renderAgents();
  if (v === 'guide') renderGuide();
}

// ================================================================ project
async function chooseProject() {
  const p = await R.pickFolder();
  if (!p) return;
  project = p;
  store.set('project', p);
  rememberProject(p);
  paintProject();
  renderBuildCompose();
  renderCouncilCompose();
}
function paintProject() {
  const name = project ? project.split(/[\\/]/).filter(Boolean).pop() : 'Choose a project';
  $('#pp-name').textContent = name;
  $('#pp-path').textContent = project ? homeShort(project.slice(0, project.length - name.length).replace(/[\\/]$/, '')) : '';
  $('#project-picker').classList.toggle('empty', !project);
}

// ================================================================ engine events
function onEvent(e) {
  if (!active) return;
  if (!active.session) active.session = e.session;
  if (e.session !== active.session) return;
  active.panel.event(e);
  if (e.kind === 'harness') paintLivePill();
}

function onFinished(f) {
  if (!active || (active.session && f.session !== active.session)) return;
  const done = active;
  active = null;
  done.panel.finish(f.result, Date.now());
  // the Start buttons were drawn disabled while this ran
  renderBuildCompose();
  renderCouncilCompose();
  paintLivePill();
  refreshRecent();
  paintStatus();
  // The run or council has just written to the vault: recount once the notes are re-read.
  Promise.resolve(Notes.mounted() ? Notes.refresh(true) : null)
    .then(() => R.vault.index())
    .then((v) => ((INFO.vaultCount = v.notes.length), paintStatus()))
    .catch(() => {});
  toast(done.kind === 'work' ? 'Build finished' : 'Council finished');
}

function paintLivePill() {
  const pill = $('#live-pill');
  if (!active) return pill.classList.add('hidden');
  const p = active.panel;
  pill.classList.remove('hidden');
  pill.replaceChildren(h('span', { class: 'lp-dot' }), `${active.kind === 'work' ? 'Build' : 'Council'} running`, h('span', { class: 'lp-time' }, mmss(Date.now() - p.t0)), p.phase ? h('span', { class: 'lp-phase' }, p.phase) : null);
}

// ================================================================ session panel (live and past)
class SessionPanel {
  constructor(kind, host) {
    this.kind = kind;
    this.host = host;
    this.titleEl = h('h1', { class: 'ss-title' });
    this.subEl = h('p', { class: 'ss-sub' });
    this.actions = h('div', { class: 'ss-actions' });
    this.resultEl = h('div', { class: 'ss-result hidden' });
    this.trackEl = h('div', { class: 'ss-track' });
    this.tabsEl = h('div', { class: 'ss-tabs', role: 'tablist' });
    this.paneEl = h('div', { class: 'ss-pane', onscroll: () => (this.stick = this.paneEl.scrollTop + this.paneEl.clientHeight >= this.paneEl.scrollHeight - 30) });
    this.el = h('div', { class: 'session hidden' }, h('header', { class: 'ss-head' }, h('div', { class: 'ss-titles' }, this.titleEl, this.subEl), this.actions), this.resultEl, this.trackEl, h('div', { class: 'ss-detail' }, this.tabsEl, this.paneEl));
    host.append(this.el);
    this.mt = new Multitrack(this.trackEl, { onSelect: (id) => this.onTrack(id) });
  }

  begin({ members, title, sub, t0, live }) {
    this.members = members;
    this.t0 = t0;
    this.live = live;
    this.phase = '';
    this.harness = [];
    this.streams = Object.fromEntries(members.map((id) => [id, []]));
    this.stages = [];
    this.review = null;
    this.result = null;
    this.tab = 'harness';
    this.follow = true;
    this.stick = true;
    this.titleEl.textContent = title;
    this.subEl.textContent = sub;
    this.resultEl.classList.add('hidden');
    this.mt.reset({ kind: this.kind, members, t0 });
    for (const id of members) if (KNOWN[id]) this.mt.setKnown(id, KNOWN[id]);
    this.paintActions();
    this.paintTabs();
    this.paintPane();
    this.el.classList.remove('hidden');
    this.host.querySelector('.compose')?.classList.add('hidden');
  }

  paintActions() {
    if (this.live) {
      this.actions.replaceChildren(h('button', { class: 'btn danger', onclick: () => active && R.stop(active.session) }, icon('stop', 14), 'Stop'));
    } else {
      this.actions.replaceChildren(h('button', { class: 'btn ghost', onclick: () => this.close() }, this.kind === 'work' ? 'New build' : 'New question'));
    }
  }

  close() {
    this.el.classList.add('hidden');
    this.host.querySelector('.compose')?.classList.remove('hidden');
  }

  // ---- events
  event(e) {
    this.mt.event(e);
    if (e.agent === 'rebgent') {
      this.harness.push(e);
      if (this.kind === 'work') this.reviewEvent(e);
      if (e.step === 'round') this.phase = (e.text.match(/^Round \d+ of \d+/) || [''])[0];
      else if (['summary', 'signoff', 'revise', 'merge', 'test', 'start', 'workspace', 'review', 'fix'].includes(e.step)) this.phase = { summary: 'Summary', signoff: 'Sign-off', revise: 'Revision', merge: 'Merging', test: 'Testing', start: 'Agents working', workspace: 'Setting up', review: 'Cross-review', fix: 'Fixing findings' }[e.step];
      if (this.tab === 'harness') this.schedule();
      return;
    }
    if (this.kind === 'council' && e.stage) this.stageEvent(e);
    if (this.kind === 'work' && e.stage === 'review' && e.kind === 'start') {
      const p = this.review?.pairs.find((x) => x.author === e.about && x.reviewer === e.agent);
      if (p && p.status === 'waiting') (p.status = 'reviewing'), this.tab === 'review' && this.schedule();
    }
    const s = this.streams[e.agent];
    if (!s) return;
    if (e.kind === 'text') {
      const last = s.at(-1);
      if (e.delta && last?.type === 'text' && last.delta) last.text += e.text;
      else s.push({ type: 'text', text: e.text, delta: !!e.delta, stage: e.stage });
    } else if (e.kind === 'tool') s.push({ type: 'tool', tool: e.tool, detail: e.detail });
    else if (e.kind === 'file') s.push({ type: 'file', files: e.files });
    else if (e.kind === 'error') s.push({ type: 'error', text: e.text });
    else if (e.kind === 'done') s.push({ type: 'done', ok: e.ok, summary: e.summary, stage: e.stage });
    else if (e.kind === 'start') s.push({ type: 'start', model: e.model, stage: e.stage, about: e.about });
    if (s.length > 400) s.splice(0, s.length - 400);
    if (this.tab === `agent:${e.agent}`) this.schedule();
  }

  stageEvent(e) {
    let st = this.stages.find((x) => x.key === e.stage);
    if (!st) {
      st = { key: e.stage, label: stageLabel(e.stage), answers: {} };
      this.stages.push(st);
      this.paintTabs();
      if (this.follow) this.setTab(`stage:${st.key}`, true);
    }
    const a = (st.answers[e.agent] ||= { text: '', status: 'writing' });
    if (e.kind === 'start') Object.assign(a, { text: '', status: 'writing' });
    else if (e.kind === 'text') a.text += e.delta ? e.text : (a.text ? '\n\n' : '') + e.text;
    else if (e.kind === 'done') Object.assign(a, { text: e.ok && e.summary ? e.summary : a.text, status: e.ok && e.summary ? 'done' : 'failed' });
    if (this.tab === `stage:${st.key}`) this.schedule();
  }

  finish(result, ts) {
    if (this.live) {
      this.titleEl.textContent = this.titleEl.textContent.replace(/^Building /, 'Build on ');
      if (this.t0) this.subEl.textContent = `${this.subEl.textContent}, took ${mmss(ts - this.t0)}`;
    }
    this.live = false;
    this.result = result || null;
    this.mt.finish(ts);
    this.phase = '';
    this.paintActions();
    this.paintResult();
    this.paintTabs();
    if (this.kind === 'council' && result?.summary) this.setTab('answer', true);
    else this.paintPane();
  }

  onTrack(id) {
    if (this.kind === 'work') return this.setTab(`agent:${id}`);
    const st = this.stages.at(-1);
    if (st) this.setTab(`stage:${st.key}`);
    requestAnimationFrame(() => $(`.col[data-agent="${id}"]`, this.paneEl)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }

  // ---- tabs and panes
  paintTabs() {
    const tabs = [];
    if (this.kind === 'council' && this.result?.summary) tabs.push(['answer', 'Answer']);
    tabs.push(['harness', 'Harness']);
    if (this.kind === 'work' && this.review) tabs.push(['review', 'Review']);
    if (this.kind === 'work') for (const id of this.members) tabs.push([`agent:${id}`, AGENT_LABEL(id), id]);
    else for (const st of this.stages) tabs.push([`stage:${st.key}`, st.label]);
    this.tabsEl.replaceChildren(
      ...tabs.map(([key, label, id]) =>
        h('button', { class: `tab${key === this.tab ? ' on' : ''}`, role: 'tab', 'aria-selected': String(key === this.tab), style: id ? { '--ac': agentColor(id) } : null, onclick: () => this.setTab(key) }, id ? h('span', { class: 'tab-dot' }) : null, label),
      ),
    );
  }

  setTab(key, auto) {
    if (!auto) {
      const last = this.stages.at(-1);
      this.follow = !last || key === `stage:${last.key}`;
    }
    this.tab = key;
    this.stick = true;
    this.jumpTop = true;
    this.paintTabs();
    if (this.kind === 'work' && key.startsWith('agent:')) this.mt.select(key.slice(6));
    this.paintPane();
  }

  schedule() {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = null;
      this.paintPane();
    });
  }

  paintPane() {
    const t = this.tab;
    let node;
    if (t === 'harness') node = this.paneHarness();
    else if (t === 'answer') node = this.paneAnswer();
    else if (t === 'review') node = this.paneReview();
    else if (t.startsWith('agent:')) node = this.paneAgent(t.slice(6));
    else if (t.startsWith('stage:')) node = this.paneStage(this.stages.find((s) => s.key === t.slice(6)));
    this.paneEl.replaceChildren(node || h('p', { class: 'empty' }, 'Nothing here yet.'));
    const follows = t === 'harness' || t.startsWith('agent:');
    if (follows && this.stick) this.paneEl.scrollTop = this.paneEl.scrollHeight;
    else if (this.jumpTop) this.paneEl.scrollTop = 0;
    this.jumpTop = false;
  }

  paneHarness() {
    if (!this.harness.length) return h('p', { class: 'empty' }, this.live ? 'Getting the workspace ready…' : 'No harness steps were saved for this session.');
    return h(
      'ol',
      { class: 'log' },
      this.harness.map((e) => h('li', { class: `log-item${['error', 'conflict'].includes(e.step) ? ' bad' : ''}${['memory', 'memory-saved'].includes(e.step) ? ' mem' : ''}` }, h('span', { class: 'lt' }, mmss(e.ts - this.t0)), h('span', { class: 'lx' }, e.text))),
    );
  }

  paneAgent(id) {
    const s = this.streams[id] || [];
    if (!s.length) return h('p', { class: 'empty' }, this.live ? `${AGENT_LABEL(id)} has not started yet.` : `Nothing was recorded for ${AGENT_LABEL(id)}.`);
    const out = [];
    for (const it of s) {
      if (it.type === 'start')
        out.push(
          h(
            'div',
            { class: `st-start${it.stage ? ' st-stage' : ''}` },
            it.stage === 'review' ? `Reviewing ${AGENT_LABEL(it.about)}'s branch (read-only)` : it.stage === 'fix' ? `Fixing what ${AGENT_LABEL(it.about)} found` : `Started${it.model ? ` with ${it.model}` : ''}`,
          ),
        );
      else if (it.type === 'text') out.push(h('div', { class: 'st-text' }, it.text.trim()));
      else if (it.type === 'tool') out.push(h('div', { class: 'st-tool' }, h('span', { class: 'k' }, it.tool), h('span', { class: 'v' }, it.detail || '')));
      else if (it.type === 'file') out.push(h('div', { class: 'st-file' }, h('span', { class: 'k' }, 'Edited'), h('span', { class: 'v' }, it.files.map((f) => `${f.path}${f.change && f.change !== 'modified' ? ` (${f.change})` : ''}`).join(', '))));
      else if (it.type === 'error') out.push(h('div', { class: 'st-err' }, it.text));
      else if (it.type === 'done') out.push(h('div', { class: `st-summary${it.ok ? '' : ' bad'}` }, h('h4', {}, !it.ok ? 'Did not finish' : it.stage === 'review' ? 'Review sent' : it.stage === 'fix' ? 'Answer to the review' : 'Final summary'), h('div', { class: 'md', html: window.renderMarkdown(it.summary || '') })));
    }
    return h('div', { class: 'stream', style: { '--ac': agentColor(id) } }, out);
  }

  // ---- cross-review (work mode): built from the harness steps, so live runs and replays look the same
  reviewEvent(e) {
    const d = e.data || {};
    if (e.step === 'review' && d.pairs) {
      this.review = { started: e.ts, pairs: d.pairs.map((p) => ({ ...p, status: 'waiting', findings: [] })), totals: null };
      this.paintTabs();
    }
    if (!this.review) return;
    const pair = (a) => this.review.pairs.find((p) => p.author === a);
    if (e.step === 'branch-tests') for (const p of this.review.pairs) p.testsBefore = new RegExp(`${AGENT_LABEL(p.author)}'s pass`).test(e.text) ? { ok: true } : /FAIL/.test(e.text) ? { ok: false } : null;
    if ((e.step === 'reviewed' || e.step === 'error') && d.author && pair(d.author)) Object.assign(pair(d.author), { status: d.error ? 'failed' : 'reviewed', findings: d.findings || [], verdict: d.verdict, ms: d.ms, error: d.error, testsBefore: d.testsBefore || pair(d.author).testsBefore });
    if (e.step === 'fixed' && pair(d.author)) {
      const p = pair(d.author);
      let i = 0;
      for (const f of p.findings) if (f.severity !== 'nit') f.response = d.responses?.[i++] || { status: 'unanswered', note: '' };
      Object.assign(p, { status: 'fixed', fixMs: d.ms, files: d.files, testsAfter: d.testsAfter });
    }
    if (e.step === 'fix') for (const p of this.review.pairs) if (p.findings.some((f) => f.severity !== 'nit')) p.status = 'fixing';
    if (e.step === 'review-done') this.review.totals = d.totals || null;
    if (this.tab === 'review') this.schedule();
    if (e.step === 'review-done' || e.step === 'fixed') this.paintResult();
  }

  paneReview() {
    const rv = this.review;
    if (!rv) return null;
    const sevLabel = { bug: 'Bug', risk: 'Risk', nit: 'Nit' };
    // reviewers write `code` in their findings: show it as code, everything else as plain text
    const rich = (s) => String(s || '').split(/`([^`\n]+)`/).map((part, i) => (i % 2 ? h('code', {}, part) : part));
    const respLabel = { fixed: 'Fixed', dismissed: 'Dismissed', unanswered: 'No answer' };
    const statusText = (p) =>
      ({ waiting: 'Waiting for its turn', reviewing: `${AGENT_LABEL(p.reviewer)} is reviewing`, reviewed: p.findings.some((f) => f.severity !== 'nit') ? 'Changes requested' : 'Approved', fixing: `${AGENT_LABEL(p.author)} is fixing`, fixed: 'Answered', failed: 'Review failed' })[p.status] || '';
    const cards = rv.pairs.map((p) =>
      h(
        'article',
        { class: `rv-card rv-${p.status}`, style: { '--ac': agentColor(p.reviewer), '--au': agentColor(p.author) } },
        h(
          'header',
          { class: 'rv-head' },
          h('span', { class: 'rv-who' }, h('span', { class: 'rv-dot r' }), AGENT_LABEL(p.reviewer), h('span', { class: 'rv-arrow' }, 'reviewed'), h('span', { class: 'rv-dot a' }), `${AGENT_LABEL(p.author)}'s branch`),
          h('span', { class: 'rv-status' }, statusText(p)),
        ),
        h(
          'p',
          { class: 'rv-meta' },
          [p.testsBefore ? `Tests ${p.testsBefore.ok ? 'passed' : 'failed'} before review` : null, p.ms ? `review took ${Math.round(p.ms / 1000)} s` : null, p.fixMs ? `fixes took ${Math.round(p.fixMs / 1000)} s` : null, p.testsAfter ? `tests ${p.testsAfter.ok ? 'pass' : 'FAIL'} after fixes` : null].filter(Boolean).join(' · ') || (this.live ? 'Running the branch\'s tests first…' : ''),
        ),
        p.error ? h('p', { class: 'rv-empty bad' }, `No review: ${p.error}. The branch was merged as it was.`) : null,
        p.status !== 'waiting' && !p.error && !p.findings.length ? h('p', { class: 'rv-empty' }, 'No findings. Approved as it was.') : null,
        p.findings.length
          ? h(
              'ol',
              { class: 'rv-list' },
              p.findings.map((f) =>
                h(
                  'li',
                  { class: `rv-item sev-${f.severity}` },
                  h('div', { class: 'rv-line' }, h('span', { class: 'rv-sev' }, sevLabel[f.severity] || f.severity), f.file ? h('code', { class: 'rv-loc' }, `${f.file}${f.line ? `:${f.line}` : ''}`) : null),
                  h('p', { class: 'rv-problem' }, ...rich(f.problem)),
                  f.fix ? h('p', { class: 'rv-fix' }, h('span', { class: 'k' }, 'Suggested fix'), ...rich(f.fix)) : null,
                  f.response
                    ? h('p', { class: `rv-resp ${f.response.status}` }, h('span', { class: 'k' }, `${respLabel[f.response.status]} by ${AGENT_LABEL(p.author)}`), ...rich(f.response.note))
                    : f.severity === 'nit'
                      ? h('p', { class: 'rv-resp nit' }, h('span', { class: 'k' }, 'Not sent'), 'Nits are shown here but not sent back to the author.')
                      : null,
                ),
              ),
            )
          : null,
      ),
    );
    const t = rv.totals;
    const head = t
      ? h(
          'div',
          { class: 'rv-totals' },
          [
            ['Found', t.findings],
            ['Fixed', t.fixed],
            ['Dismissed', t.dismissed],
            ['Bugs fixed', t.bugsFixed],
            ['Added before merge', mmss(t.ms)],
          ].map(([k, v]) => h('div', { class: 'rv-stat' }, h('span', { class: 'v' }, String(v)), h('span', { class: 'k' }, k))),
        )
      : h('p', { class: 'rv-intro' }, 'Each agent reads another agent\'s change, its task and its test result, and can open the code but not change it. Bugs and risks go back to the author, who fixes them or says why not. Then Rebgent merges.');
    return h('div', { class: 'review' }, head, cards);
  }

  paneStage(st) {
    if (!st) return null;
    const ids = this.members.filter((m) => st.answers[m]);
    const isSign = st.key.startsWith('signoff');
    return h(
      'div',
      { class: `stage-grid${ids.length === 1 ? ' single' : ''}` },
      ids.map((id) => {
        const a = st.answers[id];
        const verdict = isSign && a.status === 'done' ? (/^\W*AGREE/i.test(a.text) ? 'agree' : /^\W*DISAGREE/i.test(a.text) ? 'disagree' : null) : null;
        return h(
          'article',
          { class: `col ${a.status}`, dataset: { agent: id }, style: { '--ac': agentColor(id) } },
          h('header', { class: 'col-head' }, h('span', { class: 'col-name' }, AGENT_LABEL(id)), verdict ? h('span', { class: `verdict ${verdict}` }, verdict === 'agree' ? 'Agrees' : 'Disagrees') : h('span', { class: 'col-state' }, a.status === 'writing' ? 'Writing…' : a.status === 'failed' ? 'No answer' : `${wordCount(a.text)} words`)),
          a.status === 'done' ? h('div', { class: 'col-body md', html: window.renderMarkdown(a.text) }) : h('div', { class: 'col-body live' }, a.text || ''),
        );
      }),
    );
  }

  paneAnswer() {
    const r = this.result;
    if (!r?.summary) return null;
    const n = Object.keys(r.signoffs || {}).length;
    const signs = Object.entries(r.signoffs || {});
    return h(
      'div',
      { class: 'answer' },
      h('div', { class: 'answer-body md', html: window.renderMarkdown(r.summary) }),
      h(
        'aside',
        { class: 'answer-side' },
        h('h3', {}, 'Sign-off'),
        h(
          'ul',
          { class: 'signs' },
          signs.map(([id, s]) =>
            h('li', { style: { '--ac': agentColor(id) } }, h('div', { class: 'sg-top' }, h('span', { class: 'col-name' }, AGENT_LABEL(id)), h('span', { class: `verdict ${s.verdict === 'AGREE' ? 'agree' : 'disagree'}` }, s.verdict === 'AGREE' ? 'Agrees' : s.verdict === 'DISAGREE' ? 'Disagrees' : 'No answer')), s.note ? h('p', {}, s.note) : null),
          ),
        ),
        h('p', { class: 'answer-meta' }, `Written by ${AGENT_LABEL(r.writer)}.${r.history?.length > 1 ? ` Revised ${r.history.length - 1 === 1 ? 'once' : `${r.history.length - 1} times`}; agreement went ${r.history.map((x) => `${x.agree} of ${n}`).join(', then ')}.` : ''}`),
      ),
    );
  }

  paintResult() {
    const r = this.result;
    const box = this.resultEl;
    if (!r) {
      box.classList.toggle('hidden', this.live);
      box.replaceChildren(h('div', { class: 'res-line' }, h('span', { class: 'res-verdict' }, 'Stopped or saved before results were kept'), h('span', { class: 'res-fact' }, 'The timeline and the harness steps are all that was recorded.')));
      return;
    }
    const btns = [];
    if (this.kind === 'work') {
      if (r.error) {
        box.replaceChildren(h('div', { class: 'res-line bad' }, icon('cross', 16), h('span', { class: 'res-verdict' }, 'The build could not start'), h('span', { class: 'res-fact' }, r.error)));
        box.classList.remove('hidden');
        return;
      }
      const t = r.tests;
      const pass = t?.output?.match(/^# pass (\d+)/m)?.[1];
      const fail = t?.output?.match(/^# fail (\d+)/m)?.[1];
      const verdict = r.ok ? 'Merged and tested' : r.conflicts?.length ? 'Finished with merge conflicts' : t && !t.ok ? 'Merged, but the tests fail' : 'Finished with problems';
      const facts = [];
      if (r.merged?.length) facts.push(h('span', { class: 'res-fact' }, icon('branch', 14), h('code', { title: 'Copy the branch name', onclick: () => navigator.clipboard?.writeText(r.mergedBranch).then(() => toast('Branch name copied')) }, r.mergedBranch)));
      if (t) facts.push(h('span', { class: `res-fact${t.ok ? '' : ' bad'}` }, t.ok ? `Tests pass${pass ? ` (${pass} passed${fail ? `, ${fail} failed` : ''})` : ''}` : `Tests fail (exit ${t.code})`));
      else if (r.merged?.length) facts.push(h('span', { class: 'res-fact' }, 'No test command in package.json'));
      for (const c of r.conflicts || []) facts.push(h('span', { class: 'res-fact bad' }, `${AGENT_LABEL(c.agent)} conflicts in ${c.files.join(', ')}`));
      const rt = r.review?.totals || this.review?.totals;
      if (rt) facts.push(h('button', { class: 'res-fact link', title: 'Open the review', onclick: () => this.setTab('review') }, rt.findings ? `Review: ${rt.findings} found, ${rt.fixed} fixed${rt.dismissed ? `, ${rt.dismissed} dismissed` : ''}` : 'Review: nothing to fix'));
      if (r.mergedDir) btns.push(h('button', { class: 'btn ghost small', onclick: () => R.open(r.mergedDir) }, icon('folder', 14), 'Open merged copy'));
      if (r.memoryNote) btns.push(memoryButton(r.memoryNote));
      box.replaceChildren(h('div', { class: `res-line${r.ok ? ' ok' : ' bad'}` }, icon(r.ok ? 'check' : 'cross', 16), h('span', { class: 'res-verdict' }, verdict), ...facts, h('span', { class: 'fill' }), ...btns));
    } else {
      const n = Object.keys(r.signoffs || {}).length;
      const agree = Object.values(r.signoffs || {}).filter((s) => s.verdict === 'AGREE').length;
      if (r.file) btns.push(h('button', { class: 'btn ghost small', onclick: () => R.open(r.file) }, icon('open', 14), 'Full transcript'));
      if (r.memoryNote) btns.push(memoryButton(r.memoryNote));
      box.replaceChildren(
        h('div', { class: `res-line${r.summary ? (agree === n ? ' ok' : '') : ' bad'}` }, icon(r.summary ? 'check' : 'cross', 16), h('span', { class: 'res-verdict' }, r.summary ? `${agree} of ${n} members agree with the answer` : 'The council ended without an answer'), h('span', { class: 'fill' }), ...btns),
      );
    }
    box.classList.remove('hidden');
  }
}

const wordCount = (t) => String(t || '').trim().split(/\s+/).filter(Boolean).length;
function stageLabel(key) {
  let m;
  if ((m = key.match(/^round-(\d+)$/))) return m[1] === '1' ? 'Round 1, blind' : `Round ${m[1]}`;
  if (key === 'summary') return 'Summary';
  if (key === 'signoff') return 'Sign-off';
  if ((m = key.match(/^signoff-(\d+)$/))) return `Sign-off ${m[1]}`;
  if ((m = key.match(/^revision-(\d+)$/))) return `Revision ${m[1]}`;
  return key;
}
function memoryButton(rel) {
  return h('button', { class: 'btn ghost small', title: rel, onclick: () => openNote(rel) }, icon('memory', 14), 'Note in Memory');
}
async function openNote(rel) {
  showView('memory');
  await Notes.refresh(true);
  Notes.open(rel);
}

// ================================================================ Build
function renderBuildCompose() {
  const host = $('#view-build');
  const old = $('.compose', host);
  const hidden = old?.classList.contains('hidden');
  const tasks = store.get('buildTasks', {});
  const enabled = store.get('buildEnabled', CORE);
  const mode = store.get('buildMode', 'split');
  const review = store.get('buildReview', true);
  const ids = candidates();

  const lanes = ids.map((id) => {
    const info = AGENT_INFO[id];
    const ok = usable(id);
    const on = ok && enabled.includes(id);
    const ta = h('textarea', { rows: 2, spellcheck: false, placeholder: `What should ${info.label} do?`, value: tasks[id] || '', oninput: (e) => (saveField('buildTasks', id, e.target.value), project || schedulePreview()) });
    const sw = h('input', { type: 'checkbox', checked: on, disabled: !ok, 'aria-label': `Use ${info.label}`, onchange: (e) => toggleEnabled(id, e.target.checked) });
    const k = KNOWN[id] || {};
    const meta = info.installed === false ? `${info.bin} is not installed` : 'Needs an API key';
    const problem =
      id === 'local' && localModels === null
        ? h('span', { class: 'm' }, 'Ollama is off · ', h('button', { class: 'linkish', onclick: (e) => (e.preventDefault(), startOllama()) }, 'Start it'))
        : ok && k.status === 'fail'
          ? h('span', { class: 'm bad', title: k.detail || '' }, short(k.detail, 40))
          : null;
    const nameCol = h('div', { class: 'lr-name' }, h('span', { class: 'n' }, info.label), ok ? modelPicker(id) : h('span', { class: 'm' }, meta), problem || (ok ? limitsLine(id) : null));
    return h('div', { class: `lane-row${on ? '' : ' off'}`, dataset: { agent: id }, style: { '--ac': agentColor(id) } }, h('label', { class: 'switch' }, sw, h('span')), nameCol, mode === 'split' ? ta : h('div', { class: 'lr-same' }, on ? 'Works on the shared task' : 'Not taking part'));
  });

  const same = h('textarea', { class: 'same-task', spellcheck: false, rows: 4, placeholder: 'Describe the task every agent will solve on its own', value: store.get('buildSame', ''), oninput: (e) => (store.set('buildSame', e.target.value), project || schedulePreview()) });
  const count = ids.filter((id) => usable(id) && enabled.includes(id)).length;
  const compose = h(
    'div',
    { class: `compose${hidden ? ' hidden' : ''}` },
    h(
      'header',
      { class: 'c-head' },
      h('h1', {}, 'Build'),
      h('p', { class: 'lede' }, 'Each agent works in its own copy of the project, all at the same time. When they finish, Rebgent merges the copies into one branch and runs your tests.'),
    ),
    projectLine('build'),
    h('div', { class: 'c-row' }, segmented([['split', 'Give each agent its own part'], ['same', 'Same task for everyone']], mode, (v) => (store.set('buildMode', v), renderBuildCompose()))),
    mode === 'same' ? same : null,
    h('div', { class: 'lane-list' }, lanes),
    h(
      'label',
      { class: `c-check c-review${count > 1 ? '' : ' muted'}` },
      h('span', { class: 'switch' }, h('input', { type: 'checkbox', checked: review, onchange: (e) => (store.set('buildReview', e.target.checked), renderBuildCompose()) }), h('span')),
      h('span', {}, h('span', { class: 'cr-t' }, 'Cross-review before merging'), h('span', { class: 'cr-d' }, count > 1 ? 'Each agent reviews another agent\'s branch. Authors fix what is found, then Rebgent merges.' : 'Needs at least two agents.')),
    ),
    h(
      'footer',
      { class: 'compose-foot' },
      h('span', { class: 'cf-note' }, count ? `${count} agent${count === 1 ? '' : 's'} will start together${review && count > 1 ? ', then review each other' : ''}` : 'Switch on at least one agent'),
      h('button', { class: 'btn primary', disabled: !!active, onclick: startBuild }, icon('play', 14), 'Start build'),
    ),
  );
  if (old) old.replaceWith(compose);
  else host.prepend(compose);
}

function projectLine(kind) {
  if (!project && kind === 'build') return autoProjectLine();
  if (!project) {
    return h('div', { class: 'c-project empty' }, h('span', {}, 'No project chosen. The council will discuss the question on its own.'), h('button', { class: 'btn ghost small', onclick: chooseProject }, icon('folder', 14), 'Choose project'));
  }
  return h('div', { class: 'c-project' }, icon('folder', 15), h('span', { class: 'cp-name' }, project.split(/[\\/]/).filter(Boolean).pop()), h('span', { class: 'cp-path' }, homeShort(project)), kind === 'build' ? h('button', { class: 'btn ghost small', onclick: clearProject, title: 'Let Rebgent find or make the folder from the task' }, 'No folder') : null, h('button', { class: 'btn ghost small', onclick: chooseProject }, 'Change'));
}

// ---------------------------------------------------------------- building without a folder
// No folder chosen: Rebgent uses the folder whose name is typed (or appears in the task),
// or makes a new one in ~/rebgent-projects. The line under the name says which, before it starts.
let autoPick = null; // last preview { path, how, matched, isGit }
let autoTimer = 0;
function buildText() {
  return store.get('buildMode', 'split') === 'same' ? store.get('buildSame', '') : Object.values(store.get('buildTasks', {})).join('\n');
}
function recentProjects() {
  return store.get('recentProjects', []).filter(Boolean);
}
function rememberProject(p) {
  store.set('recentProjects', [p, ...recentProjects().filter((x) => x !== p)].slice(0, 12));
}
function clearProject() {
  project = null;
  store.set('project', null);
  paintProject();
  renderBuildCompose();
  renderCouncilCompose();
}
async function previewProject() {
  autoPick = await R.project.preview({ name: store.get('buildProjectName', ''), text: buildText(), known: recentProjects() }).catch(() => null);
  const el = $('#view-build .ap-result');
  if (el) el.replaceWith(autoResult());
}
function schedulePreview() {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(previewProject, 350);
}
function autoResult() {
  const p = autoPick;
  if (!p) return h('span', { class: 'ap-result' }, 'Type the task or a project name, and Rebgent picks the folder.');
  const where = h('b', {}, homeShort(p.path));
  const text =
    p.how === 'new'
      ? ['Will make a new folder ', where]
      : p.how === 'named'
        ? ['Will use ', where, p.isGit ? '' : ' (and start a git repository in it)']
        : ['Will use ', where, ' (its name is in the task)', p.isGit ? '' : ' (and start a git repository in it)'];
  return h('span', { class: `ap-result ap-${p.how}` }, ...text);
}
function autoProjectLine() {
  const name = h('input', { class: 'ap-name', spellcheck: false, placeholder: 'Project name (optional)', value: store.get('buildProjectName', ''), 'aria-label': 'Project name', oninput: (e) => (store.set('buildProjectName', e.target.value), schedulePreview()) });
  schedulePreview();
  return h('div', { class: 'c-project auto' }, icon('folder', 15), h('div', { class: 'ap-body' }, h('div', { class: 'ap-row' }, name, h('span', { class: 'ap-or' }, 'or'), h('button', { class: 'btn ghost small', onclick: chooseProject }, 'Choose a folder')), autoResult()));
}

// ---------------------------------------------------------------- model choice
// One choice per agent, shared by Build, Council and Agents. Blank = the agent's own default.
const MODEL_LISTS = {}; // id -> Promise of { current, models, source, note }
const chosenModel = (id) => store.get('models', {})[id] || '';
function setModel(id, value) {
  const m = store.get('models', {});
  if (value) m[id] = value;
  else delete m[id];
  store.set('models', m);
  for (const sel of document.querySelectorAll(`select.m-select[data-agent="${id}"]`)) if (sel.value !== (value || '')) fillPicker(sel, id);
}
function modelsFor(ids) {
  const out = {};
  for (const id of ids) if (chosenModel(id)) out[id] = chosenModel(id);
  return out;
}
function loadModels(id, refresh) {
  if (refresh || !MODEL_LISTS[id]) MODEL_LISTS[id] = R.models(id, !!refresh).catch(() => ({ current: null, models: [], source: null }));
  return MODEL_LISTS[id];
}

/** A small dropdown with the agent's models, its default, and "Other model…" for any name. */
function modelPicker(id) {
  const sel = h('select', { class: 'm-select', dataset: { agent: id }, 'aria-label': `${AGENT_LABEL(id)} model` }, h('option', { value: chosenModel(id) }, chosenModel(id) || 'Default'));
  sel.addEventListener('change', () => {
    if (sel.value === '__other') return askOther(sel, id);
    if (sel.value === '__refresh') return loadModels(id, true).then(() => fillPicker(sel, id));
    setModel(id, sel.value);
  });
  fillPicker(sel, id);
  return sel;
}

async function fillPicker(sel, id) {
  const list = await loadModels(id);
  const saved = chosenModel(id);
  const cur = list.current ? list.models.find((m) => m.id === list.current || m.label === list.current) : null;
  const curName = cur ? cur.label : list.current;
  const opts = [h('option', { value: '' }, curName ? `Default (${curName})` : 'Default')];
  for (const m of list.models) opts.push(h('option', { value: m.id, title: m.window ? `${fmtTok(m.window)} context` : '' }, `${m.label}${m.note ? ` · ${m.note}` : ''}`));
  if (saved && !list.models.some((m) => m.id === saved)) opts.push(h('option', { value: saved }, saved));
  opts.push(h('option', { value: '__other' }, 'Other model…'));
  if (list.source || list.note) opts.push(h('option', { value: '__refresh' }, 'Refresh the list'));
  sel.replaceChildren(...opts);
  sel.value = saved;
  sel.title = list.note || (list.source ? `Models from ${list.source}` : 'Type any model name with "Other model…"');
}

function askOther(sel, id) {
  const input = h('input', { class: 'm-select m-other', spellcheck: false, placeholder: 'Model name', value: chosenModel(id), 'aria-label': `${AGENT_LABEL(id)} model name` });
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) setModel(id, input.value.trim());
    const fresh = modelPicker(id);
    input.replaceWith(fresh);
  };
  input.addEventListener('keydown', (e) => (e.key === 'Enter' ? finish(true) : e.key === 'Escape' ? finish(false) : null));
  input.addEventListener('blur', () => finish(true));
  sel.replaceWith(input);
  input.focus();
  input.select();
}

function segmented(options, value, onPick) {
  return h('div', { class: 'seg', role: 'radiogroup' }, options.map(([v, label]) => h('button', { class: `seg-btn${v === value ? ' on' : ''}`, role: 'radio', 'aria-checked': String(v === value), onclick: () => onPick(v) }, label)));
}

function saveField(key, id, value) {
  const o = store.get(key, {});
  o[id] = value;
  store.set(key, o);
}
function toggleEnabled(id, on) {
  const list = new Set(store.get('buildEnabled', CORE));
  on ? list.add(id) : list.delete(id);
  store.set('buildEnabled', [...list]);
  renderBuildCompose();
}

async function startBuild() {
  if (active) return toast('Something is already running. Wait for it to finish, or stop it.', 'bad');
  const mode = store.get('buildMode', 'split');
  const ids = candidates().filter((id) => usable(id) && store.get('buildEnabled', CORE).includes(id));
  if (!ids.length) return toast('Switch on at least one agent.', 'bad');
  const tasks = {};
  for (const id of ids) {
    const t = mode === 'same' ? store.get('buildSame', '').trim() : (store.get('buildTasks', {})[id] || '').trim();
    if (!t) return toast(mode === 'same' ? 'Describe the task first.' : `${AGENT_LABEL(id)} has no task yet.`, 'bad');
    tasks[id] = t;
  }
  const models = modelsFor(ids);
  if (!project) {
    await previewProject();
    if (!autoPick) return toast('Could not pick a folder. Choose one at the top.', 'bad');
    try {
      const r = await R.project.prepare(autoPick.path);
      project = r.path;
      store.set('project', project);
      rememberProject(project);
      paintProject();
      renderBuildCompose();
      toast(`Using ${homeShort(project)}${r.did.length ? `: ${r.did.join(', ')}` : ''}`);
    } catch (err) {
      return toast(errText(err), 'bad');
    }
  } else rememberProject(project);
  const name = project.split(/[\\/]/).filter(Boolean).pop();
  active = { kind: 'work', session: null, panel: panels.work };
  const review = store.get('buildReview', true) && ids.length > 1;
  panels.work.begin({ members: ids, title: `Building ${name}`, sub: `${ids.length} agents, ${mode === 'same' ? 'all on the same task' : 'each on its own part'}${review ? ', cross-review' : ''}`, t0: Date.now(), live: true });
  renderCouncilCompose();
  try {
    active.session = await R.startWork({ repo: project, tasks, mode, models, review });
  } catch (err) {
    panels.work.finish({ error: errText(err) }, Date.now());
    active = null;
  }
  paintLivePill();
}

// ================================================================ Council
function renderCouncilCompose() {
  const host = $('#view-council');
  const old = $('.compose', host);
  const hidden = old?.classList.contains('hidden');
  const chosen = store.get('councilMembers', CORE);
  const ids = candidates();
  const members = ids.filter((id) => usable(id) && chosen.includes(id));
  const set = (k, v) => (store.set(k, v), renderCouncilCompose());
  const moderator = store.get('councilModerator', '');
  const chips = ids.map((id) => {
    const ok = usable(id);
    const on = ok && chosen.includes(id);
    return h(
      'button',
      { class: `member${on ? ' on' : ''}`, disabled: !ok, 'aria-pressed': String(on), style: { '--ac': agentColor(id) }, title: ok ? '' : 'Not available', onclick: () => {
        const s = new Set(chosen);
        s.has(id) ? s.delete(id) : s.add(id);
        set('councilMembers', [...s]);
      } },
      h('span', { class: 'm-dot' }),
      AGENT_LABEL(id),
    );
  });
  const q = h('textarea', { class: 'question', rows: 5, placeholder: 'Ask something worth several opinions, for example: Should this app use Postgres or SQLite, and why?', value: store.get('councilQ', ''), oninput: (e) => store.set('councilQ', e.target.value) });
  const readRepo = store.get('councilReadRepo', false) && !!project;
  const compose = h(
    'div',
    { class: `compose${hidden ? ' hidden' : ''}` },
    h('header', { class: 'c-head' }, h('h1', {}, 'Council'), h('p', { class: 'lede' }, 'Every member answers on its own first. Then they read each other and reply in rounds of equal length, write one shared answer, and say whether it represents them.')),
    q,
    h('div', { class: 'c-field' }, h('span', { class: 'c-label' }, 'Members'), h('div', { class: 'members' }, chips)),
    members.length
      ? h('div', { class: 'c-field' }, h('span', { class: 'c-label' }, 'Models'), h('div', { class: 'member-models' }, members.map((id) => h('label', { class: 'mm', style: { '--ac': agentColor(id) } }, h('span', { class: 'm-dot' }), h('span', { class: 'mm-n' }, AGENT_LABEL(id)), modelPicker(id)))))
      : null,
    h(
      'div',
      { class: 'c-grid' },
      h('div', { class: 'c-field' }, h('span', { class: 'c-label' }, 'Discussion rounds'), segmented([['1', '1'], ['2', '2'], ['3', '3']], String(store.get('councilRounds', 2)), (v) => set('councilRounds', Number(v)))),
      h('div', { class: 'c-field' }, h('span', { class: 'c-label' }, 'Words per answer'), segmented([['150', '150'], ['250', '250'], ['400', '400']], String(store.get('councilWords', 250)), (v) => set('councilWords', Number(v)))),
      h('div', { class: 'c-field' }, h('span', { class: 'c-label' }, 'Revisions of the answer'), segmented([['0', 'None'], ['1', '1'], ['2', '2']], String(store.get('councilRevisions', 2)), (v) => set('councilRevisions', Number(v)))),
      h(
        'div',
        { class: 'c-field' },
        h('span', { class: 'c-label' }, 'Who writes the answer'),
        h('select', { onchange: (e) => store.set('councilModerator', e.target.value) }, h('option', { value: '' }, 'Picked at random'), members.filter((m) => m !== 'local').map((m) => h('option', { value: m, selected: m === moderator }, AGENT_LABEL(m)))),
      ),
    ),
    project
      ? h('label', { class: 'c-check' }, h('span', { class: 'switch' }, h('input', { type: 'checkbox', checked: readRepo, onchange: (e) => store.set('councilReadRepo', e.target.checked) }), h('span')), `Let members read ${project.split(/[\\/]/).filter(Boolean).pop()} (they cannot change it)`)
      : null,
    h('footer', { class: 'compose-foot' }, h('span', { class: 'cf-note' }, members.length >= 2 ? `${members.length} members, ${1 + store.get('councilRounds', 2)} rounds, then the answer` : 'A council needs at least two members'), h('button', { class: 'btn primary', disabled: !!active || members.length < 2, onclick: startCouncil }, icon('play', 14), 'Ask the council')),
  );
  if (old) old.replaceWith(compose);
  else host.prepend(compose);
}

async function startCouncil() {
  if (active) return toast('Something is already running. Wait for it to finish, or stop it.', 'bad');
  const question = store.get('councilQ', '').trim();
  const members = candidates().filter((id) => usable(id) && store.get('councilMembers', CORE).includes(id));
  if (!question) return toast('Type the question first.', 'bad');
  if (members.length < 2) return toast('Choose at least two members.', 'bad');
  const models = modelsFor(members);
  const rounds = store.get('councilRounds', 2);
  active = { kind: 'council', session: null, panel: panels.council };
  panels.council.begin({ members, title: short(question, 90), sub: `${members.length} members, ${1 + rounds} rounds, ${store.get('councilWords', 250)} words each`, t0: Date.now(), live: true });
  renderBuildCompose();
  try {
    active.session = await R.startCouncil({
      question,
      members,
      rounds,
      words: store.get('councilWords', 250),
      revisions: store.get('councilRevisions', 2),
      moderator: store.get('councilModerator', '') || null,
      repo: store.get('councilReadRepo', false) && project ? project : null,
      models,
    });
  } catch (err) {
    toast(errText(err), 'bad');
    panels.council.finish(null, Date.now());
    active = null;
  }
  paintLivePill();
}

// ================================================================ past sessions
async function refreshRecent() {
  try {
    historyList = await R.history();
  } catch {
    historyList = [];
  }
  const ol = $('#recent');
  ol.replaceChildren(
    ...(historyList.length
      ? historyList.slice(0, 9).map((s) =>
          h(
            'li',
            {},
            h(
              'button',
              { title: s.title, onclick: () => openPast(s.id) },
              h('span', { class: 'rk' }, icon(s.kind === 'work' ? 'build' : 'council', 14)),
              h('span', { class: 'rt' }, s.kind === 'work' ? `Build on ${s.title}` : short(s.title, 60)),
              h('span', { class: 'ra' }, ago(s.started)),
            ),
          ),
        )
      : [h('li', { class: 'empty' }, 'Builds and councils will appear here.')]),
  );
}

async function openPast(id) {
  let s;
  try {
    s = await R.loadSession(id);
  } catch (err) {
    return toast(errText(err), 'bad');
  }
  const kind = s.kind;
  const view = kind === 'work' ? 'build' : 'council';
  if (active && active.kind === kind) {
    showView(view);
    return toast(`A ${kind === 'work' ? 'build' : 'council'} is running; open the past one when it finishes.`);
  }
  const ev = s.events;
  const members = [...new Set(ev.filter((e) => e.agent !== 'rebgent' && e.agent).map((e) => e.agent))];
  const rank = (id) => { const i = [...CORE, ...API_IDS].indexOf(id); return i < 0 ? 99 : i; };
  members.sort((a, b) => rank(a) - rank(b));
  const meta = historyList.find((x) => x.id === id);
  const t0 = ev[0]?.ts || meta?.started || Date.now();
  const tEnd = s.result?.finished || ev.at(-1)?.ts || t0;
  const when = new Date(t0).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const title = kind === 'work' ? `Build on ${meta?.title || 'a project'}` : short(meta?.title || 'Council', 90);
  showView(view);
  const p = panels[kind];
  p.begin({ members: members.length ? members : meta?.members || [], title, sub: `${when}, took ${mmss(tEnd - t0)}`, t0, live: false });
  for (const e of ev) p.event(e);
  p.finish(s.result || (kind === 'council' ? rebuildCouncil(p) : rebuildWork(ev)), tEnd);
}

// Builds saved before results were kept: the harness steps still say how the merge and the tests went.
function rebuildWork(ev) {
  const step = (name) => ev.filter((e) => e.agent === 'rebgent' && e.step === name).pop();
  const merged = step('merged');
  const tested = step('tested');
  if (!merged && !tested) return null;
  const names = merged?.text.match(/^Merged: (.*)\.$/)?.[1]?.split(', ') || [];
  const branch = ev.find((e) => e.agent === 'rebgent' && e.step === 'merge')?.text.match(/into (\S+?)\.?$/)?.[1];
  const pass = tested?.text.match(/# pass (\d+)/)?.[1];
  const fail = tested?.text.match(/# fail (\d+)/)?.[1];
  const ok = !!tested && /^Tests pass/.test(tested.text);
  return {
    ok,
    merged: names,
    mergedBranch: branch,
    conflicts: [],
    tests: tested ? { ok, code: ok ? 0 : 1, output: `${pass ? `# pass ${pass}\n` : ''}${fail ? `# fail ${fail}\n` : ''}` } : null,
  };
}

// Councils saved before results were kept: rebuild the answer and the sign-off from the events.
function rebuildCouncil(p) {
  const last = [...p.stages].reverse().find((st) => (st.key === 'summary' || st.key.startsWith('revision')) && Object.values(st.answers).some((a) => a.status === 'done'));
  if (!last) return null;
  const [writer, a] = Object.entries(last.answers).find(([, x]) => x.status === 'done');
  const sign = [...p.stages].reverse().find((st) => st.key.startsWith('signoff'));
  const signoffs = {};
  for (const id of p.members) {
    const t = sign?.answers[id]?.status === 'done' ? sign.answers[id].text : '';
    const m = t.match(/^\W*(AGREE|DISAGREE)\b[*_`"\s:.,—–-]*([\s\S]*)/i);
    signoffs[id] = m ? { verdict: m[1].toUpperCase(), note: short(m[2], 400) } : { verdict: 'NO ANSWER', note: '' };
  }
  return { summary: a.text, writer, signoffs, history: [], rebuilt: true };
}

// ================================================================ Agents
let checking = false;
function onDoctorRow(r) {
  KNOWN[r.id] = { ...(KNOWN[r.id] || {}), ...r };
  if (!$('#view-agents').classList.contains('hidden')) renderAgents();
  for (const p of Object.values(panels)) p.mt.setKnown?.(r.id, r);
  paintStatus();
}

async function runCheck(live) {
  if (checking) return;
  checking = true;
  for (const id of Object.keys(AGENT_INFO)) KNOWN[id] = { ...(KNOWN[id] || {}), status: 'checking' };
  renderAgents();
  try {
    await R.doctor(live);
  } catch (err) {
    toast(errText(err), 'bad');
  }
  checking = false;
  const list = await R.agents();
  AGENT_INFO = Object.fromEntries(list.map((a) => [a.id, a]));
  renderAgents();
  renderBuildCompose();
  renderCouncilCompose();
  paintStatus();
  if (live) toast('Live test finished');
}

const TOOL_NAME = { claude: 'Claude Code CLI', codex: 'Codex CLI', gemini: 'Antigravity CLI', 'gemini-cli': 'Gemini CLI' };
const STATUS_TEXT = { ok: 'Connected', ready: 'Ready', fail: 'Problem', off: 'Not set up', skip: 'Optional', checking: 'Checking…' };

// Limits: when the window resets, and how old the figure is (Claude and Codex save theirs as they run).
const clockTime = (t) => new Date(t).toLocaleString([], { weekday: new Date(t).toDateString() === new Date().toDateString() ? undefined : 'short', hour: '2-digit', minute: '2-digit' });
function limitTitle(i) {
  if (!i) return '';
  const parts = [];
  if (i.reset) parts.push('This window has reset since the last figure');
  else if (i.resetsAt) parts.push(`Resets ${clockTime(i.resetsAt)}`);
  if (i.asOf) parts.push(`figure from ${clockTime(i.asOf)}`);
  return parts.join(' · ');
}
function limitNote(i) {
  if (!i) return null;
  if (i.resetsAt) return h('span', { class: 'lim-reset' }, `resets ${clockTime(i.resetsAt)}`);
  if (i.reset) return h('span', { class: 'lim-reset' }, 'reset since');
  return null;
}
function limitsLine(id) {
  const l = KNOWN[id]?.limits || {};
  const parts = [];
  if (l.five_hour != null) parts.push(`5h ${pct(l.five_hour)}`);
  if (l.seven_day != null) parts.push(`week ${pct(l.seven_day)}`);
  if (!parts.length && KNOWN[id]?.balance) parts.push(KNOWN[id].balance.text);
  if (!parts.length) return null;
  const hot = Math.max(l.five_hour || 0, l.seven_day || 0) >= 0.85;
  return h('span', { class: `m lim-line${hot ? ' hot' : ''}`, title: limitTitle((KNOWN[id].limitsInfo || {}).five_hour) }, `${parts.join(' · ')} used`);
}

function renderAgents() {
  const host = $('#view-agents');
  const rows = Object.keys(AGENT_INFO)
    .filter((id) => id !== 'gemini-cli' || KNOWN[id]?.status === 'ok')
    .map((id) => {
      const a = AGENT_INFO[id];
      const k = KNOWN[id] || {};
      const lim = k.limits || {};
      const isApi = a.provider && a.provider.transport !== 'ollama';
      const info = k.limitsInfo || {};
      const limitCell = (w) => {
        const v = lim[w];
        if (v == null) {
          if (isApi && w === 'five_hour' && k.balance) return h('span', { class: k.balance.available === false ? 'bal empty' : 'bal' }, k.balance.text);
          return h('span', { class: 'na' }, id === 'local' ? 'No limit' : isApi ? 'Pay per use' : '–');
        }
        return h('div', { title: limitTitle(info[w]) }, h('div', { class: 'minibar' }, h('div', { class: `mb${v >= 0.85 ? ' hot' : ''}` }, h('i', { style: { width: `${Math.round(v * 100)}%` } })), h('span', {}, `${pct(v)} used`)), limitNote(info[w]));
      };
      return h(
        'tr',
        { style: { '--ac': agentColor(id) } },
        h('td', { class: 'at-name' }, h('span', { class: 'bar' }), h('div', {}, h('div', { class: 'n' }, a.label), h('div', { class: 'b' }, id === 'local' ? 'Ollama on this computer' : a.provider?.needsKey ? 'API model, run by Rebgent' : TOOL_NAME[id] || a.bin))),
        h('td', { class: 'at-model' }, usable(id) ? modelPicker(id) : k.model || a.provider?.defaultModel || h('span', { class: 'na' }, '–')),
        h('td', {}, h('span', { class: `st ${k.status || 'unknown'}`, title: k.detail || '' }, h('i'), STATUS_TEXT[k.status] || 'Not checked'), k.status === 'off' && a.provider?.needsKey ? h('div', { class: 'at-detail' }, 'Add a key below to use it') : id === 'local' && localModels ? h('div', { class: 'at-detail' }, `${localModels.length} models in Ollama`) : k.detail ? h('div', { class: 'at-detail' }, short(k.detail.replace(/ \(add one: [^)]*\)/, ''), 64)) : null),
        h('td', { class: 'num' }, k.window ? fmtTok(k.window) : id === 'local' ? '16k' : h('span', { class: 'na' }, '–')),
        h('td', {}, limitCell('five_hour')),
        h('td', {}, limitCell('seven_day')),
        h('td', { class: 'num' }, k.ms ? `${(k.ms / 1000).toFixed(1)} s` : h('span', { class: 'na' }, '–')),
      );
    });
  const keyRows = API_IDS.filter((id) => AGENT_INFO[id]).map((id) => {
    const a = AGENT_INFO[id];
    const input = h('input', { type: 'password', autocomplete: 'off', placeholder: a.provider?.hasKey ? 'A key is saved. Paste a new one to replace it.' : 'Paste the API key', 'aria-label': `${a.label} API key` });
    const save = async () => {
      if (!input.value.trim()) return;
      await R.setKey(id, input.value.trim());
      delete MODEL_LISTS[id]; // the key unlocks the provider's full model list
      input.value = '';
      const list = await R.agents();
      AGENT_INFO = Object.fromEntries(list.map((x) => [x.id, x]));
      toast(`${a.label} key saved`);
      renderAgents();
      renderBuildCompose();
      renderCouncilCompose();
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && save());
    return h(
      'div',
      { class: 'key-row', style: { '--ac': agentColor(id) } },
      h('div', { class: 'kr-name' }, h('span', { class: 'bar' }), a.label, a.provider?.hasKey ? h('span', { class: 'kr-set' }, 'Key saved') : null),
      input,
      h('button', { class: 'btn ghost small', onclick: save }, a.provider?.hasKey ? 'Replace key' : 'Save key'),
      a.provider?.signup ? h('button', { class: 'linkish', onclick: () => R.openExternal(a.provider.signup) }, 'Get a key') : h('span'),
    );
  });
  const cap = { systemd: 'Each agent runs in its own systemd scope with a memory limit', watchdog: 'A watchdog stops any agent that goes over its memory limit', off: 'Memory limits are off' }[INFO.capMode] || '';
  host.replaceChildren(
    h(
      'div',
      { class: 'page' },
      h('header', { class: 'c-head' }, h('h1', {}, 'Agents'), h('p', { class: 'lede' }, 'Which agents are installed and signed in, how big their context windows are, and how much of their usage limits is used. The live test asks every agent for a short reply at the same time.')),
      h('div', { class: 'c-row' }, h('button', { class: 'btn primary', disabled: checking, onclick: () => runCheck(true) }, icon('play', 14), 'Test all agents live'), h('button', { class: 'btn ghost', disabled: checking, onclick: () => runCheck(false) }, icon('refresh', 14), 'Check again')),
      h('table', { class: 'agents-table' }, h('thead', {}, h('tr', {}, ['Agent', 'Model', 'Status', 'Context', '5-hour use', 'Weekly use', 'Reply'].map((t) => h('th', {}, t)))), h('tbody', {}, rows)),
      localModelsSection(),
      h('h2', {}, 'Keys for API models'),
      h('p', { class: 'note' }, 'Keys stay on this computer, in a file only you can read. They are never shown again after you save them.'),
      h('div', { class: 'keys' }, keyRows),
      h('h2', {}, 'This computer'),
      h(
        'dl',
        { class: 'sys' },
        h('dt', {}, 'Memory limits'),
        h('dd', {}, cap),
        h('dt', {}, 'Team memory'),
        h('dd', {}, h('button', { class: 'linkish', onclick: () => showView('memory') }, homeShort(INFO.vaultDir))),
        h('dt', {}, 'Sessions and copies'),
        h('dd', {}, h('button', { class: 'linkish', onclick: () => R.open(INFO.dataDir) }, homeShort(INFO.dataDir))),
        h('dt', {}, 'Version'),
        h('dd', {}, `Rebgent ${INFO.version} on ${{ linux: 'Linux', darwin: 'macOS', win32: 'Windows' }[INFO.platform] || INFO.platform}`),
      ),
    ),
  );
}

// ================================================================ Guide
let guideDone = false;
async function renderGuide() {
  if (guideDone) return;
  guideDone = true;
  const md = await R.doc();
  const body = h('article', { class: 'guide-body md', html: window.renderMarkdown(md) });
  const toc = h('nav', { class: 'guide-toc', 'aria-label': 'Contents' }, h('h3', {}, 'Contents'), $$('h2', body).map((hd) => h('button', { onclick: () => hd.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }) }, hd.textContent)));
  body.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.ext) R.openExternal(a.getAttribute('href'));
  });
  $('#view-guide').replaceChildren(h('div', { class: 'guide' }, body, toc));
}

// ================================================================ status bar
function paintStatus() {
  const ready = Object.keys(AGENT_INFO).filter((id) => ['ok', 'ready'].includes(KNOWN[id]?.status) && id !== 'gemini-cli');
  const cap = { systemd: 'systemd scopes', watchdog: 'watchdog', off: 'off' }[INFO.capMode] || '–';
  const notes = Notes.mounted() ? Notes.index.length : INFO.vaultCount;
  $('#statusbar').replaceChildren(
    h('button', { class: 'sb-item', onclick: () => showView('agents') }, h('span', { class: 'sb-dots' }, ready.map((id) => h('i', { style: { background: agentColor(id) }, title: AGENT_LABEL(id) }))), ready.length ? `${ready.length} agents ready` : 'Checking agents…'),
    h('span', { class: 'sb-item' }, h('span', { class: 'k' }, 'Memory limits'), cap),
    h('button', { class: 'sb-item', onclick: () => showView('memory') }, h('span', { class: 'k' }, 'Vault'), notes != null ? `${notes} notes` : homeShort(INFO.vaultDir)),
    h('span', { class: 'sb-item' }, h('span', { class: 'k' }, 'Ollama'), localModels ? `${localModels.length} models` : localModels === null ? 'not running' : '…'),
    h('span', { class: 'fill' }),
    h('span', { class: 'sb-item faint' }, `Rebgent ${INFO.version || ''}`),
  );
}

init().catch((err) => {
  document.body.append(h('pre', { class: 'fatal' }, `Rebgent could not start its window:\n${err.stack || err}`));
});
