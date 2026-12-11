'use strict';
/* Small helpers shared by every part of the window. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** h('div', { class: 'x', onclick }, 'text', child, [more]) */
function h(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? n.style.setProperty(sk, sv) : (n.style[sk] = sv);
      } else if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (k === 'html') n.innerHTML = v;
      else if (k in n && !['list', 'form', 'type'].includes(k)) n[k] = v;
      else n.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c instanceof Node ? c : String(c));
  return n;
}

const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`rebgent:${k}`);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    localStorage.setItem(`rebgent:${k}`, JSON.stringify(v));
  },
};

const fmtTok = (n) => {
  if (n == null) return '–';
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 2 : 0)}M`.replace(/\.?0+M$/, 'M');
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
};
const pct = (x) => `${Math.round((x || 0) * 100)}%`;
const short = (s, n = 140) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const mmss = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const ago = (ts) => {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
const homeShort = (p) => String(p || '').replace(/^\/home\/[^/]+/, '~').replace(/^\/Users\/[^/]+/, '~');

const agentColor = (id) => getComputedStyle(document.documentElement).getPropertyValue(`--a-${id}`).trim() || '#9aa0a8';

let toastTimer = null;
function toast(text, kind = '') {
  const t = $('#toast');
  t.textContent = text;
  t.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3800);
}

/* Line icons, 20×20, drawn for this app. */
const ICONS = {
  build: '<path d="M3 5.5h9M6 10h9M4 14.5h11"/><path d="M17 3.5v13"/>',
  council: '<circle cx="6" cy="7" r="2.3"/><circle cx="14" cy="7" r="2.3"/><circle cx="10" cy="13.5" r="2.3"/><path d="M8 8.3l1.2 3M12 8.3l-1.2 3"/>',
  memory: '<path d="M5 3.5h7l3 3v10H5z"/><path d="M12 3.5v3h3"/><path d="M7.5 10h5M7.5 13h3.5"/>',
  agents: '<circle cx="10" cy="10" r="2"/><circle cx="4" cy="5" r="1.6"/><circle cx="16" cy="5" r="1.6"/><circle cx="4" cy="15" r="1.6"/><circle cx="16" cy="15" r="1.6"/><path d="M5.3 6l3.2 2.8M14.7 6l-3.2 2.8M5.3 14l3.2-2.8M14.7 14l-3.2-2.8"/>',
  guide: '<path d="M3.5 5c2.5-1 4.5-1 6.5.5 2-1.5 4-1.5 6.5-.5v10.5c-2.5-1-4.5-1-6.5.5-2-1.5-4-1.5-6.5-.5z"/><path d="M10 5.5V16"/>',
  folder: '<path d="M3 6.5V15h14V7.5H9.5L8 5.5H3z"/>',
  plus: '<path d="M10 4.5v11M4.5 10h11"/>',
  search: '<circle cx="8.5" cy="8.5" r="4.5"/><path d="M12 12l4 4"/>',
  graph: '<circle cx="5" cy="6" r="1.8"/><circle cx="14.5" cy="5" r="1.8"/><circle cx="10" cy="14.5" r="1.8"/><circle cx="16" cy="13" r="1.4"/><path d="M6.6 6.8l2.6 6M13.3 6.3l-2.5 6.6M6.8 5.8l5.9-.6M11.7 14.1l2.9-.9"/>',
  edit: '<path d="M4 16l1-4 8-8 3 3-8 8z"/><path d="M11.5 5.5l3 3"/>',
  eye: '<path d="M2.5 10s3-5 7.5-5 7.5 5 7.5 5-3 5-7.5 5-7.5-5-7.5-5z"/><circle cx="10" cy="10" r="2.2"/>',
  trash: '<path d="M4.5 6h11M8 6V4.5h4V6M6 6l.8 10h6.4L14 6"/>',
  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.5"/>',
  play: '<path d="M6.5 4.5v11l9-5.5z"/>',
  check: '<path d="M4.5 10.5l3.5 3.5 7.5-8"/>',
  cross: '<path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/>',
  branch: '<circle cx="6" cy="4.5" r="1.7"/><circle cx="6" cy="15.5" r="1.7"/><circle cx="14" cy="7.5" r="1.7"/><path d="M6 6.2v7.6M14 9.2c0 3-8 2-8 4.6"/>',
  open: '<path d="M8.5 4.5h-4v11h11v-4"/><path d="M11 4.5h4.5V9M15.5 4.5l-7 7"/>',
  rename: '<path d="M3.5 14.5h13M5.5 11.5l6.5-6.5 2 2-6.5 6.5H5.5z"/>',
  refresh: '<path d="M15.5 9a5.5 5.5 0 1 0-1.6 4.4"/><path d="M15.8 4.5V9h-4.5"/>',
};
function icon(name, size = 16) {
  const s = document.createElement('span');
  s.className = 'icon';
  s.innerHTML = `<svg viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return s;
}
