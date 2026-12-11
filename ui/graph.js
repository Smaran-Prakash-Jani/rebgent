'use strict';
/* Note graph: notes as dots, [[links]] as lines, laid out by a small force simulation.
   Drag a dot to move it, drag the background to pan, scroll to zoom, click a dot to open it. */

class NoteGraph {
  constructor(canvas, { onOpen, compact = false } = {}) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.onOpen = onOpen;
    this.compact = compact;
    this.nodes = [];
    this.edges = [];
    this.view = { x: 0, y: 0, k: 1 };
    this.hover = null;
    this.drag = null;
    this.running = false;
    this.alpha = 1;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    this.bind();
  }

  setData(nodes, edges, focus = null) {
    const old = new Map(this.nodes.map((n) => [n.id, n]));
    const R = Math.sqrt(nodes.length) * 34 + 40;
    this.nodes = nodes.map((n, i) => {
      const o = old.get(n.id);
      const a = (i / Math.max(1, nodes.length)) * Math.PI * 2;
      return { ...n, x: o?.x ?? Math.cos(a) * R * (0.5 + Math.random() * 0.5), y: o?.y ?? Math.sin(a) * R * (0.5 + Math.random() * 0.5), vx: 0, vy: 0, deg: 0 };
    });
    const byId = new Map(this.nodes.map((n) => [n.id, n]));
    this.edges = edges.map(([a, b]) => [byId.get(a), byId.get(b)]).filter(([a, b]) => a && b);
    for (const [a, b] of this.edges) {
      a.deg++;
      b.deg++;
    }
    this.neighbors = new Map(this.nodes.map((n) => [n, new Set()]));
    for (const [a, b] of this.edges) {
      this.neighbors.get(a).add(b);
      this.neighbors.get(b).add(a);
    }
    this.focus = focus ? byId.get(focus) : null;
    if (this.focus) {
      this.focus.x = 0;
      this.focus.y = 0;
    }
    this.alpha = 1;
    if (this.reduced) {
      for (let i = 0; i < 300; i++) this.step();
      this.fit();
      this.draw();
    } else {
      this.fitted = false;
      this.kick();
    }
  }

  resize() {
    const r = this.c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = r.width;
    this.h = r.height;
    this.c.width = Math.max(1, Math.round(r.width * dpr));
    this.c.height = Math.max(1, Math.round(r.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  kick() {
    this.alpha = Math.max(this.alpha, 0.5);
    if (this.running) return;
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      for (let i = 0; i < 2; i++) this.step();
      if (!this.fitted && this.alpha < 0.35) {
        this.fit();
        this.fitted = true;
      }
      this.draw();
      if (this.alpha < 0.02 && !this.drag) {
        this.running = false;
        if (!this.fitted) this.fit();
        this.draw();
        return;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  step() {
    const ns = this.nodes;
    const repel = this.compact ? 900 : 1400;
    for (let i = 0; i < ns.length; i++) {
      const a = ns[i];
      for (let j = i + 1; j < ns.length; j++) {
        const b = ns[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = Math.random() - 0.5;
          dy = Math.random() - 0.5;
          d2 = 1;
        }
        if (d2 > 160000) continue;
        const f = (repel / d2) * this.alpha;
        const d = Math.sqrt(d2);
        a.vx += (dx / d) * f;
        a.vy += (dy / d) * f;
        b.vx -= (dx / d) * f;
        b.vy -= (dy / d) * f;
      }
    }
    const L = this.compact ? 46 : 70;
    for (const [a, b] of this.edges) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = ((d - L) / d) * 0.06 * this.alpha;
      a.vx += dx * f;
      a.vy += dy * f;
      b.vx -= dx * f;
      b.vy -= dy * f;
    }
    for (const n of ns) {
      n.vx -= n.x * 0.004 * this.alpha;
      n.vy -= n.y * 0.004 * this.alpha;
      if (n === this.drag?.node || (n === this.focus && this.compact)) {
        n.vx = n.vy = 0;
        continue;
      }
      n.vx *= 0.82;
      n.vy *= 0.82;
      n.x += n.vx;
      n.y += n.vy;
    }
    this.alpha *= 0.985;
  }

  fit() {
    if (!this.nodes.length || !this.w) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.nodes) {
      x0 = Math.min(x0, n.x);
      y0 = Math.min(y0, n.y);
      x1 = Math.max(x1, n.x);
      y1 = Math.max(y1, n.y);
    }
    const pad = this.compact ? 26 : 70;
    const k = Math.min(2, (this.w - pad * 2) / Math.max(40, x1 - x0), (this.h - pad * 2) / Math.max(40, y1 - y0));
    this.view.k = k;
    this.view.x = this.w / 2 - ((x0 + x1) / 2) * k;
    this.view.y = this.h / 2 - ((y0 + y1) / 2) * k;
  }

  radius(n) {
    return (this.compact ? 3.2 : 4) + Math.min(this.compact ? 4 : 8, Math.sqrt(n.deg) * (this.compact ? 1.2 : 1.8));
  }

  toScreen(n) {
    return [n.x * this.view.k + this.view.x, n.y * this.view.k + this.view.y];
  }

  pick(px, py) {
    let best = null;
    let bd = Infinity;
    for (const n of this.nodes) {
      const [x, y] = this.toScreen(n);
      const d = Math.hypot(px - x, py - y);
      const r = this.radius(n) * Math.max(1, this.view.k) + 5;
      if (d < r && d < bd) {
        best = n;
        bd = d;
      }
    }
    return best;
  }

  draw() {
    const g = this.ctx;
    if (!this.w) return;
    g.clearRect(0, 0, this.w, this.h);
    const css = getComputedStyle(document.documentElement);
    const groove = css.getPropertyValue('--groove-2').trim() || '#454c53';
    const paper = css.getPropertyValue('--paper').trim() || '#e8e4da';
    const dust = css.getPropertyValue('--dust').trim() || '#959ca3';
    const lit = this.hover || this.focus;
    const near = lit ? this.neighbors.get(lit) : null;

    g.lineWidth = 1;
    for (const [a, b] of this.edges) {
      const on = lit && (a === lit || b === lit);
      g.strokeStyle = on ? (lit.color || paper) : groove;
      g.globalAlpha = lit && !on ? 0.35 : on ? 0.9 : 0.8;
      const [ax, ay] = this.toScreen(a);
      const [bx, by] = this.toScreen(b);
      g.beginPath();
      g.moveTo(ax, ay);
      g.lineTo(bx, by);
      g.stroke();
    }
    g.globalAlpha = 1;
    const showAll = !this.compact && this.view.k > 0.75;
    g.font = `${this.compact ? 10.5 : 11.5}px "IBM Plex Sans", sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'top';
    for (const n of this.nodes) {
      const [x, y] = this.toScreen(n);
      const r = this.radius(n);
      const dim = lit && n !== lit && !near.has(n);
      g.globalAlpha = dim ? 0.3 : 1;
      g.fillStyle = n.color || dust;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
      if (n === this.focus) {
        g.strokeStyle = paper;
        g.lineWidth = 1.5;
        g.beginPath();
        g.arc(x, y, r + 3, 0, Math.PI * 2);
        g.stroke();
      }
      const label = n === lit || (near && near.has(n)) || n === this.focus || (showAll && (n.deg >= 2 || this.nodes.length < 40));
      if (label) {
        g.fillStyle = n === lit ? paper : dust;
        const text = n.label.length > 34 ? n.label.slice(0, 33) + '…' : n.label;
        const half = g.measureText(text).width / 2 + 4;
        // keep the label inside the canvas, even when the dot sits at the edge
        g.fillText(text, Math.max(half, Math.min(this.w - half, x)), y + r + 4);
      }
    }
    g.globalAlpha = 1;
  }

  bind() {
    const pos = (e) => {
      const r = this.c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    this.c.addEventListener('pointerdown', (e) => {
      const [px, py] = pos(e);
      const n = this.pick(px, py);
      this.c.setPointerCapture(e.pointerId);
      this.drag = n ? { node: n, moved: false, px, py } : { pan: true, px, py, vx: this.view.x, vy: this.view.y, moved: false };
      if (n) this.kick();
    });
    this.c.addEventListener('pointermove', (e) => {
      const [px, py] = pos(e);
      if (this.drag) {
        if (Math.hypot(px - this.drag.px, py - this.drag.py) > 3) this.drag.moved = true;
        if (this.drag.node) {
          this.drag.node.x = (px - this.view.x) / this.view.k;
          this.drag.node.y = (py - this.view.y) / this.view.k;
          this.alpha = Math.max(this.alpha, 0.3);
          this.kick();
        } else {
          this.view.x = this.drag.vx + px - this.drag.px;
          this.view.y = this.drag.vy + py - this.drag.py;
          this.draw();
        }
        return;
      }
      const n = this.pick(px, py);
      if (n !== this.hover) {
        this.hover = n;
        this.c.style.cursor = n ? 'pointer' : 'grab';
        this.draw();
      }
    });
    const up = () => {
      const d = this.drag;
      this.drag = null;
      if (d && !d.moved && d.node && this.onOpen) this.onOpen(d.node.id);
    };
    this.c.addEventListener('pointerup', up);
    this.c.addEventListener('pointercancel', () => (this.drag = null));
    this.c.addEventListener('pointerleave', () => {
      if (!this.drag && this.hover) {
        this.hover = null;
        this.draw();
      }
    });
    this.c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const [px, py] = pos(e);
        const f = Math.exp(-e.deltaY * 0.0015);
        const k = Math.min(4, Math.max(0.2, this.view.k * f));
        this.view.x = px - ((px - this.view.x) * k) / this.view.k;
        this.view.y = py - ((py - this.view.y) * k) / this.view.k;
        this.view.k = k;
        this.draw();
      },
      { passive: false },
    );
  }

  destroy() {
    this.running = false;
    this.ro.disconnect();
  }
}
window.NoteGraph = NoteGraph;
