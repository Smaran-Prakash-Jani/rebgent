'use strict';
/* The multitrack: every agent on one shared clock.
   - each agent is a track; a bar is one stretch of work (a council has one per round)
   - marks on a bar: tool calls (thin), file edits (solid), messages (dots), errors (red)
   - the harness draws phases as bands (Setup, Agents working, Merge… or Round 1, Round 2, Summary…)
     and its other steps as thin lines across every track
   - the "now" line moves while something runs */

const PHASES = {
  work: { workspace: 'Setup', start: 'Agents working', review: 'Cross-review', fix: 'Fixes', merge: 'Merge', test: 'Tests' },
  council: { council: 'Setup', summary: 'Summary', signoff: 'Sign-off', revise: 'Revision' },
};
const MARKER_STEPS = new Set(['memory', 'memory-saved', 'conflict', 'merged', 'tested', 'signed', 'best', 'retry', 'error', 'branch-tests', 'reviewed', 'fixed', 'review-done']);

class Multitrack {
  constructor(root, { onSelect } = {}) {
    this.root = root;
    this.onSelect = onSelect;
    root.classList.add('mt');
    this.clock = h('div', { class: 'mt-clock' }, '0:00');
    this.phaseRow = h('div', { class: 'mt-phases' });
    this.tickRow = h('div', { class: 'mt-ticks' });
    this.sizeBtn = h('button', { class: 'mt-size', onclick: () => this.setCompact(!this.compact, true) });
    this.ruler = h('div', { class: 'mt-ruler' }, h('div', { class: 'mt-gutter' }, this.clock, this.sizeBtn), h('div', { class: 'mt-scale' }, this.phaseRow, this.tickRow));
    this.rows = h('div', { class: 'mt-rows' });
    this.overlay = h('div', { class: 'mt-overlay' });
    this.playhead = h('div', { class: 'mt-playhead' });
    this.body = h('div', { class: 'mt-body' }, this.rows, this.overlay);
    root.replaceChildren(this.ruler, this.body);
    this.timer = null;
    this.selected = null;
    this.setCompact(store.get('mtCompact', false));
  }

  setCompact(on, fromUser) {
    this.compact = !!on;
    this.root.classList.toggle('compact', this.compact);
    this.sizeBtn.textContent = this.compact ? 'Show details' : 'Compact';
    this.sizeBtn.title = this.compact ? 'Show model, context window and limits on every track' : 'One line per track, more room below';
    if (fromUser) store.set('mtCompact', this.compact);
  }

  reset({ kind, members, t0 }) {
    this.kind = kind;
    this.t0 = t0;
    this.tEnd = null;
    this.lanes = {};
    this.bands = [];
    this.markers = [];
    this.roundN = 0;
    this.signN = 0;
    this.revN = 0;
    this.rows.replaceChildren();
    this.overlay.replaceChildren(this.playhead);
    this.phaseRow.replaceChildren();
    for (const id of members) this.addLane(id);
    this.playhead.classList.remove('hidden');
    this.startTimer();
    this.render();
  }

  addLane(id) {
    const name = h('span', { class: 'mh-name' }, AGENT_LABEL(id));
    const status = h('span', { class: 'mh-status' }, 'Waiting');
    const model = h('div', { class: 'mh-model' }, '');
    const ctxFill = h('i');
    const ctxBar = h('div', { class: 'mh-bar' }, ctxFill);
    const ctxText = h('span', { class: 'mh-ctx' }, 'Context –');
    const limText = h('span', { class: 'mh-lim' }, '');
    const head = h('div', { class: 'mt-head' }, h('div', { class: 'mh-top' }, name, status), model, ctxBar, h('div', { class: 'mh-nums' }, ctxText, limText));
    const lane = h('div', { class: 'mt-lane' });
    const row = h('div', { class: 'mt-row', dataset: { agent: id }, style: { '--ac': agentColor(id) }, tabindex: 0, onclick: () => this.select(id, true), onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && this.select(id, true) }, head, lane);
    this.rows.append(row);
    this.lanes[id] = { id, row, lane, el: { status, model, ctxFill, ctxBar, ctxText, limText }, segs: [], ticks: [], lastText: 0, ctx: {}, limits: {}, files: 0, state: 'waiting' };
  }

  select(id, fromUser) {
    this.selected = id;
    for (const l of Object.values(this.lanes)) l.row.classList.toggle('selected', l.id === id);
    if (fromUser && this.onSelect) this.onSelect(id);
  }

  startTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.render(), 500);
  }

  // ---------------------------------------------------------------- events
  event(e) {
    if (e.agent === 'rebgent') return this.harness(e);
    const L = this.lanes[e.agent];
    if (!L) return;
    const ts = e.ts || Date.now();
    switch (e.kind) {
      case 'start': {
        const review = this.kind === 'work' && (e.stage === 'review' || e.stage === 'fix');
        const seg = { start: ts, end: null, ok: null, stage: e.stage, el: h('div', { class: `mt-seg running${review ? ` st-${e.stage}` : ''}`, title: e.stage === 'review' ? 'Reviewing another branch (read-only)' : e.stage === 'fix' ? 'Fixing review findings' : null }) };
        L.lane.append(seg.el);
        L.segs.push(seg);
        if (e.model) L.el.model.textContent = e.model;
        L.stage = review ? e.stage : null;
        this.setState(L, 'working', e.stage === 'review' && review ? 'Reviewing' : e.stage === 'fix' && review ? 'Fixing findings' : 'Starting');
        break;
      }
      case 'text':
        if (!e.delta || ts - L.lastText > 1800) {
          L.lastText = ts;
          this.tick(L, ts, 'text', short(e.text, 160));
        }
        if (L.state === 'working') this.setState(L, 'working', L.stage === 'review' ? 'Reviewing' : L.stage === 'fix' ? 'Fixing findings' : 'Writing');
        break;
      case 'tool':
        this.tick(L, ts, 'tool', `${e.tool}${e.detail ? ': ' + e.detail : ''}`);
        this.setState(L, 'working', short(`${e.tool}${e.detail ? ' ' + String(e.detail).split(/[\\/]/).pop() : ''}`, 38));
        break;
      case 'file':
        L.files += e.files.length;
        this.tick(L, ts, 'file', e.files.map((f) => `${f.path} (${f.change})`).join('\n'));
        this.setState(L, 'working', short(`Edited ${e.files.map((f) => f.path.split(/[\\/]/).pop()).join(', ')}`, 38));
        break;
      case 'context':
        if (e.window) L.ctx.window = e.window;
        if (e.used != null) L.ctx.used = e.used;
        this.paintHead(L);
        break;
      case 'limit':
        L.limits[e.window] = e.used;
        this.paintHead(L);
        break;
      case 'error':
        this.tick(L, ts, 'error', e.text);
        break;
      case 'done': {
        const seg = L.segs.at(-1);
        if (seg && seg.end == null) {
          seg.end = ts;
          seg.ok = !!e.ok;
          seg.el.classList.remove('running');
          seg.el.classList.add(e.ok ? 'ok' : 'failed');
        }
        if (this.kind === 'council') this.setState(L, e.ok ? 'answered' : 'failed', e.ok ? 'Answered, waiting for the others' : 'Could not answer');
        else this.setState(L, e.ok ? 'done' : 'failed', !e.ok ? 'Failed' : L.stage === 'review' ? 'Review sent' : L.stage === 'fix' ? 'Fixes done' : 'Finished');
        break;
      }
      default:
        break;
    }
  }

  harness(e) {
    const ts = e.ts || Date.now();
    let phase = null;
    if (this.kind === 'council' && e.step === 'round') {
      this.roundN++;
      phase = this.roundN === 1 ? 'Round 1, blind' : `Round ${this.roundN}`;
    } else if (this.kind === 'council' && e.step === 'signoff') {
      this.signN++;
      phase = this.signN === 1 ? 'Sign-off' : `Sign-off ${this.signN}`;
    } else if (this.kind === 'council' && e.step === 'revise') {
      this.revN++;
      phase = `Revision ${this.revN}`;
    } else phase = PHASES[this.kind]?.[e.step] || null;
    if (phase) {
      const el = h('div', { class: 'mt-band' });
      const label = h('div', { class: 'mt-phase', title: e.text }, phase);
      this.overlay.prepend(el);
      this.phaseRow.append(label);
      this.bands.push({ start: ts, el, label });
      this.bands.sort((a, b) => a.start - b.start);
    } else if (MARKER_STEPS.has(e.step)) {
      const el = h('div', { class: `mt-marker${e.step === 'error' || e.step === 'conflict' ? ' bad' : ''}`, title: e.text });
      this.overlay.append(el);
      this.markers.push({ ts, el });
    }
    if (this.kind === 'council' && (e.step === 'round' || e.step === 'summary' || e.step === 'signoff' || e.step === 'revise')) {
      for (const L of Object.values(this.lanes)) if (L.state === 'answered') this.setState(L, 'waiting', 'Waiting for its turn');
    }
  }

  tick(L, ts, type, title) {
    if (L.ticks.length > 500) {
      const old = L.ticks.findIndex((t) => t.type === 'text');
      if (old >= 0) L.ticks.splice(old, 1)[0].el.remove();
    }
    const el = h('i', { class: `mt-tick t-${type}`, title });
    L.lane.append(el);
    L.ticks.push({ ts, type, el });
  }

  setState(L, state, text) {
    L.state = state;
    L.row.dataset.state = state;
    L.el.status.textContent = text;
  }

  paintHead(L) {
    const { used, window: win } = L.ctx;
    if (win) {
      const f = (used || 0) / win;
      L.el.ctxFill.style.width = `${Math.min(100, f * 100)}%`;
      L.el.ctxBar.classList.toggle('hot', f >= 0.8);
      L.el.ctxText.textContent = used != null ? `${fmtTok(used)} of ${fmtTok(win)} context` : `${fmtTok(win)} context`;
    }
    const parts = [];
    if (L.limits.five_hour != null) parts.push(`5 h ${pct(L.limits.five_hour)}`);
    if (L.limits.seven_day != null) parts.push(`week ${pct(L.limits.seven_day)}`);
    L.el.limText.textContent = parts.join('   ');
    L.el.limText.classList.toggle('hot', L.limits.five_hour >= 0.85 || L.limits.seven_day >= 0.85);
  }

  setKnown(id, { model, window: win, limits } = {}) {
    const L = this.lanes[id];
    if (!L) return;
    if (model && !L.el.model.textContent) L.el.model.textContent = model;
    if (win && !L.ctx.window) L.ctx.window = win;
    if (limits) for (const [k, v] of Object.entries(limits)) if (L.limits[k] == null) L.limits[k] = v;
    this.paintHead(L);
  }

  finish(ts) {
    this.tEnd = ts || Date.now();
    clearInterval(this.timer);
    this.timer = null;
    for (const L of Object.values(this.lanes)) {
      const seg = L.segs.at(-1);
      if (seg && seg.end == null) {
        seg.end = this.tEnd;
        seg.el.classList.remove('running');
        seg.el.classList.add('stopped');
      }
      if (L.state === 'answered' || L.state === 'waiting' || L.state === 'working') this.setState(L, L.state === 'working' ? 'failed' : 'done', L.state === 'working' ? 'Stopped' : 'Done');
    }
    this.playhead.classList.add('hidden');
    this.render();
  }

  // ---------------------------------------------------------------- layout
  render() {
    if (this.t0 == null) return;
    const now = Date.now();
    const elapsed = (this.tEnd || now) - this.t0;
    const end = this.tEnd ? this.tEnd + Math.max(800, elapsed * 0.015) : now + Math.max(2000, elapsed * 0.05);
    const span = Math.max(8000, end - this.t0);
    const x = (ts) => ((ts - this.t0) / span) * 100;
    const nowX = x(this.tEnd || now);
    this.clock.textContent = mmss(elapsed);

    for (const L of Object.values(this.lanes)) {
      for (const s of L.segs) {
        const a = x(s.start);
        const b = s.end == null ? nowX : x(s.end);
        s.el.style.left = `${a}%`;
        s.el.style.width = `${Math.max(0.25, b - a)}%`;
      }
      for (const t of L.ticks) t.el.style.left = `${x(t.ts)}%`;
    }
    this.bands.forEach((b, i) => {
      const a = x(b.start);
      const next = this.bands[i + 1]?.start ?? (this.tEnd || now);
      const w = Math.max(0, x(next) - a);
      b.el.style.left = b.label.style.left = `${a}%`;
      b.el.style.width = b.label.style.width = `${w}%`;
      b.el.classList.toggle('alt', i % 2 === 1);
    });
    for (const m of this.markers) m.el.style.left = `${x(m.ts)}%`;
    this.playhead.style.left = `${nowX}%`;

    // time ticks: a round step that keeps labels comfortably apart
    const width = this.tickRow.clientWidth || 800;
    const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].map((s) => s * 1000);
    const step = steps.find((s) => (s / span) * width >= 80) || steps.at(-1);
    if (this._tickKey !== `${step}|${Math.floor(span / step)}|${this.t0}`) {
      this._tickKey = `${step}|${Math.floor(span / step)}|${this.t0}`;
      this.tickRow.replaceChildren();
      for (let t = 0; t <= span; t += step) this.tickRow.append(h('span', { class: 'mt-t', dataset: { t } }, mmss(t)));
    }
    for (const el of this.tickRow.children) el.style.left = `${(Number(el.dataset.t) / span) * 100}%`;
  }

  destroy() {
    clearInterval(this.timer);
  }
}
window.Multitrack = Multitrack;
